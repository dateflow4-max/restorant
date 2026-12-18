const { createClient } = require("@supabase/supabase-js");
const crypto = require("crypto");
const { queueWA, outboundChannel } = require("./_lib");

const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY
);

exports.handler = async (event) => {
  if (event.httpMethod !== "POST") {
    return { statusCode: 405, body: JSON.stringify({ error: "Method not allowed" }) };
  }

  // Verify webhook signature
  const hash = event.headers["verif-hash"] || event.headers["Verif-Hash"];
  if (!hash || hash !== process.env.FLW_WEBHOOK_HASH) {
    return { statusCode: 401, body: JSON.stringify({ error: "Unauthorized" }) };
  }

  let payload;
  try {
    payload = JSON.parse(event.body || "{}");
  } catch {
    return { statusCode: 400, body: JSON.stringify({ error: "Invalid JSON" }) };
  }

  if (payload.event !== "charge.completed") {
    return { statusCode: 200, body: JSON.stringify({ received: true }) };
  }

  const { tx_ref, status, id: provider_tx_id } = payload.data || {};

  if (!tx_ref) {
    return { statusCode: 400, body: JSON.stringify({ error: "Missing tx_ref" }) };
  }

  // Find the payment record
  const { data: payment, error: payErr } = await supabase
    .from("payments")
    .select("id, order_id, amount")
    .eq("tx_ref", tx_ref)
    .single();

  if (payErr || !payment) {
    return { statusCode: 404, body: JSON.stringify({ error: "Payment not found" }) };
  }

  const flwStatus = status === "successful" ? "successful" : "failed";

  // Update payment record
  await supabase
    .from("payments")
    .update({ status: flwStatus, provider_tx_id, raw: payload.data })
    .eq("id", payment.id);

  if (flwStatus === "successful") {
    // Mark order as paid
    await supabase
      .from("orders")
      .update({ status: "paid", payment_method: "card", paid_at: new Date().toISOString() })
      .eq("id", payment.order_id);

    // Mark code as used if order had one
    const { data: order } = await supabase
      .from("orders")
      .select("code_id, customer_id")
      .eq("id", payment.order_id)
      .single();

    if (order?.code_id) {
      await supabase
        .from("codes")
        .update({ status: "used", redeemed_at: new Date().toISOString() })
        .eq("id", order.code_id);
    }

    // Add a point
    if (order?.customer_id) {
      await supabase.rpc("increment_points", { cust_id: order.customer_id }).catch(() => {
        // rpc may not exist; fall back to read-then-write
        return supabase
          .from("customers")
          .select("points")
          .eq("id", order.customer_id)
          .single()
          .then(({ data }) => {
            if (data) {
              return supabase
                .from("customers")
                .update({ points: (data.points || 0) + 1 })
                .eq("id", order.customer_id);
            }
          });
      });

      // Queue review (WhatsApp when OpenWA is configured, otherwise SMS)
      await supabase.from("messages").insert({
        customer_id: order.customer_id,
        kind: "review",
        channel: outboundChannel(),
        body: "Thank you for dining with us! Please leave us a review: " +
          (process.env.SITE_URL || "") + "/?order=" + payment.order_id,
        scheduled_for: new Date().toISOString(),
      });

      // Loyalty + referral: queue "bring a friend" WhatsApp message on redemption
      if (order.customer_id) {
        const { data: cust } = await supabase
          .from("customers")
          .select("name, referral_code, phone")
          .eq("id", order.customer_id)
          .single();
        if (cust && cust.referral_code) {
          await queueWA(order.customer_id, "referral",
            `Thanks for dining with us, ${cust.name || ""}! Bring a friend: share your code ${cust.referral_code} and you both get a free appetizer on their first visit.`,
            null, `referral-${order.customer_id}-${payment.order_id}`);
        }
      }
    }
  }

  return { statusCode: 200, body: JSON.stringify({ received: true }) };
};
