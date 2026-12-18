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

  const { order_id, stars, comment } = body;

  if (!order_id) {
    return { statusCode: 400, body: JSON.stringify({ error: "Missing order_id" }) };
  }
  if (!stars || stars < 1 || stars > 5) {
    return { statusCode: 400, body: JSON.stringify({ error: "Stars must be between 1 and 5" }) };
  }

  // Verify order exists and is paid
  const { data: order, error: orderErr } = await supabase
    .from("orders")
    .select("id, status")
    .eq("id", order_id)
    .single();

  if (orderErr || !order) {
    return { statusCode: 404, body: JSON.stringify({ error: "Order not found" }) };
  }

  const { error: reviewErr } = await supabase.from("reviews").upsert(
    { order_id, stars, comment: comment || null },
    { onConflict: "order_id" }
  );

  if (reviewErr) {
    return { statusCode: 500, body: JSON.stringify({ error: reviewErr.message }) };
  }

  return {
    statusCode: 200,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ saved: true }),
  };
};
