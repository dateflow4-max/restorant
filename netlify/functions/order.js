const { createClient } = require("@supabase/supabase-js");

const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY
);

exports.handler = async (event) => {
  // GET /api/order?id=  — order status
  if (event.httpMethod === "GET") {
    const id = event.queryStringParameters?.id;
    if (!id) {
      return { statusCode: 400, body: JSON.stringify({ error: "Missing order id" }) };
    }
    const { data, error } = await supabase
      .from("orders")
      .select("id, status, total, discount, payment_method, table_no")
      .eq("id", id)
      .single();

    if (error || !data) {
      return { statusCode: 404, body: JSON.stringify({ error: "Order not found" }) };
    }
    return {
      statusCode: 200,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ status: data.status, total: data.total }),
    };
  }

  // POST /api/order — place order
  if (event.httpMethod !== "POST") {
    return { statusCode: 405, body: JSON.stringify({ error: "Method not allowed" }) };
  }

  let body;
  try {
    body = JSON.parse(event.body || "{}");
  } catch {
    return { statusCode: 400, body: JSON.stringify({ error: "Invalid JSON" }) };
  }

  const { code, table_no, items } = body;

  if (!items || !items.length) {
    return { statusCode: 400, body: JSON.stringify({ error: "No items in order" }) };
  }

  // Load dishes from DB (prices come from DB, not the client)
  const dishIds = items.map((i) => i.id);
  const { data: dishes, error: dishErr } = await supabase
    .from("dishes")
    .select("id, name, price, tags, active")
    .in("id", dishIds);

  if (dishErr) {
    return { statusCode: 500, body: JSON.stringify({ error: dishErr.message }) };
  }

  // Validate all items exist and are active
  for (const item of items) {
    const dish = dishes.find((d) => d.id === item.id);
    if (!dish) {
      return { statusCode: 400, body: JSON.stringify({ error: `Dish not found: ${item.id}` }) };
    }
    if (!dish.active) {
      return { statusCode: 400, body: JSON.stringify({ error: `${dish.name} is not currently available` }) };
    }
  }

  // Calculate totals
  let subtotal = 0;
  const orderItems = items.map((item) => {
    const dish = dishes.find((d) => d.id === item.id);
    const qty = Math.max(1, Math.floor(item.qty));
    subtotal += dish.price * qty;
    return { dish_id: dish.id, name: dish.name, unit_price: dish.price, qty };
  });

  // Apply appetizer reward if code provided
  let customerId = null;
  let codeId = null;
  let discount = 0;

  if (code) {
    const { data: codeRow } = await supabase
      .from("codes")
      .select("id, customer_id, status, expires_at")
      .eq("code", code.trim().toUpperCase())
      .single();

    if (codeRow && codeRow.status === "active" && new Date(codeRow.expires_at) > new Date()) {
      customerId = codeRow.customer_id;
      codeId = codeRow.id;

      // Find cheapest appetizer in order
      const appetizers = orderItems.filter((oi) => {
        const dish = dishes.find((d) => d.id === oi.dish_id);
        return dish?.tags?.includes("appetizer");
      });
      if (appetizers.length > 0) {
        discount = Math.min(...appetizers.map((a) => a.unit_price));
      }
    }
  }

  const total = Math.max(0, subtotal - discount);

  // Insert order
  const { data: order, error: orderErr } = await supabase
    .from("orders")
    .insert({
      customer_id: customerId,
      code_id: codeId,
      table_no: table_no || "1",
      subtotal,
      discount,
      total,
      payment_method: null,
    })
    .select("id")
    .single();

  if (orderErr) {
    return { statusCode: 500, body: JSON.stringify({ error: orderErr.message }) };
  }

  // Insert order items
  const { error: itemsErr } = await supabase.from("order_items").insert(
    orderItems.map((i) => ({ order_id: order.id, ...i }))
  );

  if (itemsErr) {
    return { statusCode: 500, body: JSON.stringify({ error: itemsErr.message }) };
  }

  return {
    statusCode: 200,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ order_id: order.id, subtotal, discount, total }),
  };
};
