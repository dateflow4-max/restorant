const crypto = require("crypto");
const { createClient } = require("@supabase/supabase-js");
const { json, waPhone } = require("./_lib");
const { sendText } = require("./_openwa");

const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY
);

const OPT_OUT = /^\s*(stop|unsubscribe|unsub|quit|end|stopall)\s*$/i;

exports.handler = async (event) => {
  if (event.httpMethod !== "POST") {
    return json(405, { error: "Use POST" });
  }
  if (!process.env.OPENWA_WEBHOOK_SECRET) {
    return json(500, { error: "OpenWA webhook secret not configured" });
  }

  // 1. HMAC signature verification over the raw request body bytes
  const rawBody = event.body == null ? Buffer.alloc(0) : Buffer.from(event.body, "utf8");
  const signature = (event.headers["x-openwa-signature"] || event.headers["X-OpenWA-Signature"] || "").replace(/^sha256=/i, "");
  const expected = crypto.createHmac("sha256", process.env.OPENWA_WEBHOOK_SECRET).update(rawBody).digest("hex");

  if (!signature || signature.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(signature, "hex"), Buffer.from(expected, "hex"))) {
    console.error("[openwa-webhook] invalid signature");
    return json(401, { error: "Invalid signature" });
  }

  // 2. Parse payload
  let payload;
  try { payload = JSON.parse(event.body || "{}"); } catch { return json(400, { error: "Invalid JSON" }); }

  // 3. Idempotency dedup (return 200 quickly for duplicates)
  const key = payload?.idempotencyKey || payload?.data?.idempotencyKey || payload?.id
    || crypto.createHash("sha256").update(rawBody).digest("hex").slice(0, 32);
  const { data: seen } = await supabase
    .from("webhook_events")
    .select("id")
    .eq("idempotency_key", key)
    .maybeSingle();
  if (seen) {
    return json(200, { received: true, duplicate: true });
  }

  // Keep the dedup table small
  await supabase.from("webhook_events").delete().lt("received_at", new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString());
  await supabase.from("webhook_events").insert({ idempotency_key: key }).catch(() => {
    // Race on unique key: another instance handled it already
  });

  // 4. Extract the incoming message
  const data = payload?.data || payload || {};
  const fromRaw = data?.from || data?.sender || data?.phone || data?.wa_number;
  const bodyText = String(data?.body || data?.message || data?.text || "");
  const from = waPhone(fromRaw);

  console.log("[openwa-webhook] message", { from, body: bodyText, event: payload.event });

  if (!from || !bodyText) {
    return json(200, { received: true });
  }

  // 5. Opt-out handling: STOP / UNSUBSCRIBE etc. -> stop all automated messages immediately
  if (OPT_OUT.test(bodyText)) {
    const { data: customers } = await supabase
      .from("customers")
      .select("id, name, phone")
      .eq("whatsapp_opt_in", true)
      .is("opted_out_at", null);

    const match = (customers || []).find((c) => waPhone(c.phone) === from);
    if (match) {
      await supabase
        .from("customers")
        .update({ whatsapp_opt_in: false, opted_out_at: new Date().toISOString() })
        .eq("id", match.id);
      console.log(`[openwa-webhook] opted out customer ${match.id}`);
      try {
        await sendText(from, `You've been opted out of WhatsApp messages from ${process.env.SITE_URL || "us"}. Reply START to re-subscribe.`);
      } catch (e) {
        console.error("[openwa-webhook] opt-out confirmation send failed:", e.message);
      }
    }
    return json(200, { received: true, opted_out: !!match });
  }

  // 6. Other replies are logged only (no auto-replies that could spam customers)
  return json(200, { received: true });
};
