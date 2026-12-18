// POST /api/blast — PIN-gated slow-day blast.
// Body: { body, audience: "all" | "unredeemed" | "loyal", scheduled_at? }
// Enqueues one WhatsApp message per opted-in customer only; never an instant unpaced blast.
const { createClient } = require("@supabase/supabase-js");
const { json } = require("./_lib");

const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY
);

const ALLOWED_AUDIENCES = ["all", "unredeemed", "loyal"];

exports.handler = async (event) => {
  if (event.httpMethod !== "POST") {
    return { statusCode: 405, body: JSON.stringify({ error: "Use POST" }) };
  }

  const pin = event.headers["x-staff-pin"] || event.headers["X-Staff-Pin"];
  if (!pin || pin !== process.env.STAFF_PIN) {
    return { statusCode: 401, body: JSON.stringify({ error: "Wrong PIN" }) };
  }

  let body;
  try { body = JSON.parse(event.body || "{}"); } catch {
    return { statusCode: 400, body: JSON.stringify({ error: "Invalid JSON" }) };
  }

  const { body: messageBody, audience = "all", scheduled_at } = body;
  if (!messageBody || !messageBody.trim()) {
    return { statusCode: 400, body: JSON.stringify({ error: "Missing message body" }) };
  }
  if (!ALLOWED_AUDIENCES.includes(audience)) {
    return { statusCode: 400, body: JSON.stringify({ error: "Invalid audience" }) };
  }
  if (!process.env.OPENWA_BASE_URL || !process.env.OPENWA_API_KEY) {
    return { statusCode: 500, body: JSON.stringify({ error: "OpenWA not configured" }) };
  }

  const now = new Date().toISOString();
  const runAt = scheduled_at && new Date(scheduled_at) > new Date() ? scheduled_at : now;

  // Record the campaign
  const { data: campaign, error: campaignErr } = await supabase
    .from("campaigns")
    .insert({ body: messageBody.trim(), audience, scheduled_at: runAt, created_by: "staff" })
    .select("id")
    .single();
  if (campaignErr) {
    return { statusCode: 500, body: JSON.stringify({ error: campaignErr.message }) };
  }

  // Resolve the opted-in audience
  let customerIds = [];
  if (audience === "all") {
    const { data: customers } = await supabase
      .from("customers")
      .select("id")
      .eq("whatsapp_opt_in", true)
      .is("opted_out_at", null);
    customerIds = (customers || []).map((c) => c.id);
  } else if (audience === "unredeemed") {
    const { data: codes } = await supabase
      .from("codes")
      .select("customer_id")
      .eq("status", "active")
      .gt("expires_at", now);
    const ids = [...new Set((codes || []).map((c) => c.customer_id).filter(Boolean))];
    const { data: customers } = await supabase
      .from("customers")
      .select("id")
      .in("id", ids)
      .eq("whatsapp_opt_in", true)
      .is("opted_out_at", null);
    customerIds = (customers || []).map((c) => c.id);
  } else {
    // loyal: customers with at least one paid order
    const { data: orders } = await supabase
      .from("orders")
      .select("customer_id")
      .eq("status", "paid");
    const ids = [...new Set((orders || []).map((o) => o.customer_id).filter(Boolean))];
    const { data: customers } = await supabase
      .from("customers")
      .select("id")
      .in("id", ids)
      .eq("whatsapp_opt_in", true)
      .is("opted_out_at", null);
    customerIds = (customers || []).map((c) => c.id);
  }

  // Queue one message per customer (idempotent per campaign + customer)
  const rows = customerIds.map((customerId) => ({
    customer_id: customerId,
    kind: "blast",
    channel: "whatsapp",
    body: messageBody.trim(),
    status: "queued",
    scheduled_for: runAt,
    idempotency_key: `blast-${campaign.id}-${customerId}`,
  }));

  let queued = 0;
  if (rows.length) {
    const { error: insertErr } = await supabase.from("messages").insert(rows);
    if (insertErr) {
      return { statusCode: 500, body: JSON.stringify({ error: insertErr.message }) };
    }
    queued = rows.length;
  }

  return {
    statusCode: 200,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ok: true, campaign_id: campaign.id, audience, queued, scheduled_at: runAt }),
  };
};
