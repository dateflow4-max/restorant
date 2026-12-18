const { createClient } = require("@supabase/supabase-js");
const { queueWA } = require("./_lib");

const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY
);

exports.handler = async (event) => {
  if (event.httpMethod !== "POST") {
    return { statusCode: 405, body: JSON.stringify({ error: "Method not allowed" }) };
  }

  // PIN check
  const pin = event.headers["x-staff-pin"] || event.headers["X-Staff-Pin"];
  if (!pin || pin !== process.env.STAFF_PIN) {
    return { statusCode: 401, body: JSON.stringify({ error: "Wrong PIN" }) };
  }

  let body;
  try {
    body = JSON.parse(event.body || "{}");
  } catch {
    return { statusCode: 400, body: JSON.stringify({ error: "Invalid JSON" }) };
  }

  const { action } = body;

  // ----- check: look up a customer code -----
  if (action === "check") {
    const { code } = body;
    if (!code) {
      return { statusCode: 400, body: JSON.stringify({ error: "Missing code" }) };
    }

    const { data: codeRow, error } = await supabase
      .from("codes")
      .select("id, code, status, expires_at, customers(name)")
      .eq("code", code.trim().toUpperCase())
      .single();

    if (error || !codeRow) {
      return { statusCode: 404, body: JSON.stringify({ error: "Code not found" }) };
    }

    const isExpired = new Date(codeRow.expires_at) < new Date();
    const resolvedStatus =
      codeRow.status === "active" && isExpired ? "expired" :
      codeRow.status === "active" ? "valid" :
      codeRow.status;

    return {
      statusCode: 200,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        status: resolvedStatus,
        code: codeRow.code,
        name: codeRow.customers?.name || null,
        expires_at: codeRow.expires_at,
      }),
    };
  }

  // ----- orders: today's orders -----
  if (action === "orders") {
    const startOfDay = new Date();
    startOfDay.setHours(0, 0, 0, 0);

    const { data: orders, error } = await supabase
      .from("orders")
      .select("id, table_no, status, total, discount, payment_method, created_at, customers(name), order_items(qty, name)")
      .gte("created_at", startOfDay.toISOString())
      .in("status", ["placed", "paid"])
      .order("created_at", { ascending: false });

    if (error) {
      return { statusCode: 500, body: JSON.stringify({ error: error.message }) };
    }

    return {
      statusCode: 200,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ orders }),
    };
  }

  // ----- mark_paid: mark a cash order as paid -----
  if (action === "mark_paid") {
    const { order_id } = body;
    if (!order_id) {
      return { statusCode: 400, body: JSON.stringify({ error: "Missing order_id" }) };
    }

    const { data: order, error: fetchErr } = await supabase
      .from("orders")
      .select("id, status, code_id, customer_id")
      .eq("id", order_id)
      .single();

    if (fetchErr || !order) {
      return { statusCode: 404, body: JSON.stringify({ error: "Order not found" }) };
    }

    if (order.status === "paid") {
      return { statusCode: 200, body: JSON.stringify({ already_paid: true }) };
    }

    const { error: updateErr } = await supabase
      .from("orders")
      .update({ status: "paid", payment_method: "cash", paid_at: new Date().toISOString() })
      .eq("id", order_id);

    if (updateErr) {
      return { statusCode: 500, body: JSON.stringify({ error: updateErr.message }) };
    }

    // Mark code as used
    if (order.code_id) {
      await supabase
        .from("codes")
        .update({ status: "used", redeemed_at: new Date().toISOString() })
        .eq("id", order.code_id);
    }

    // Add a point
    if (order.customer_id) {
      const { data: cust } = await supabase
        .from("customers")
        .select("points, name, referral_code")
        .eq("id", order.customer_id)
        .single();

      if (cust) {
        await supabase
          .from("customers")
          .update({ points: (cust.points || 0) + 1 })
          .eq("id", order.customer_id);
      }

      // Loyalty + referral: queue "bring a friend" WhatsApp message on redemption
      const { data: cust2 } = await supabase
        .from("customers")
        .select("name, referral_code")
        .eq("id", order.customer_id)
        .single();
      if (cust2 && cust2.referral_code) {
        await queueWA(order.customer_id, "referral",
          `Thanks for dining with us, ${cust2.name || ""}! Bring a friend: share your code ${cust2.referral_code} and you both get a free appetizer on their first visit.`,
          null, `referral-${order.customer_id}-${order_id}`);
      }
    }

    return {
      statusCode: 200,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ marked: true }),
    };
  }

  return { statusCode: 400, body: JSON.stringify({ error: "Unknown action" }) };
};
