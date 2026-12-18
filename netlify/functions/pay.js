const { createClient } = require("@supabase/supabase-js");

const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY
);

exports.handler = async (event) => {
  if (event.httpMethod !== "POST") {
    return { statusCode: 405, body: JSON.stringify({ error: "Method not allowed" }) };
  }

  let body;
  try {
    body = JSON.parse(event.body || "{}");
  } catch {
    return { statusCode: 400, body: JSON.stringify({ error: "Invalid JSON" }) };
  }

  const { order_id } = body;
  if (!order_id) {
    return { statusCode: 400, body: JSON.stringify({ error: "Missing order_id" }) };
  }

  // Load order and customer
  const { data: order, error: orderErr } = await supabase
    .from("orders")
    .select("id, total, customer_id, customers(name, phone)")
    .eq("id", order_id)
    .single();

  if (orderErr || !order) {
    return { statusCode: 404, body: JSON.stringify({ error: "Order not found" }) };
  }

  const tx_ref = "TR-" + order_id.slice(0, 8).toUpperCase() + "-" + Date.now();
  const siteUrl = process.env.SITE_URL || "https://localhost:8888";
  const customerName = order.customers?.name || "Guest";
  const customerPhone = order.customers?.phone || "0700000000";

  const payload = {
    tx_ref,
    amount: order.total,
    currency: "UGX",
    redirect_url: `${siteUrl}/?order=${order_id}`,
    customer: {
      email: `${tx_ref}@placeholder.tablerewards.app`,
      phonenumber: customerPhone,
      name: customerName,
    },
    customizations: {
      title: "Table Rewards",
      description: "Restaurant order payment",
    },
  };

  const flwRes = await fetch("https://api.flutterwave.com/v3/payments", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${process.env.FLW_SECRET_KEY}`,
    },
    body: JSON.stringify(payload),
  });

  const flwData = await flwRes.json();

  if (!flwRes.ok || flwData.status !== "success") {
    return {
      statusCode: 502,
      body: JSON.stringify({ error: flwData.message || "Payment initiation failed" }),
    };
  }

  // Record the pending payment
  await supabase.from("payments").insert({
    order_id,
    tx_ref,
    amount: order.total,
    currency: "UGX",
    status: "pending",
    raw: flwData,
  });

  return {
    statusCode: 200,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ link: flwData.data.link }),
  };
};
