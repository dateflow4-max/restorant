// Runs every 5 minutes on Netlify: sends queued WhatsApp messages via OpenWA.
// Also callable directly: GET/POST /.netlify/functions/send-whatsapp
const { schedule } = require("@netlify/functions");
const { db, json, sleep, waPhone } = require("./_lib");
const { sendText } = require("./_openwa");

const BATCH = 5;
// Pace sends: ~2s base + up to 600ms jitter between messages (never an instant blast).
const PACING_MS = 2000;
const JITTER_MS = 600;

const handler = async (event) => {
  if (!process.env.OPENWA_BASE_URL || !process.env.OPENWA_API_KEY) {
    return json(200, { ok: false, reason: "OpenWA not configured (set OPENWA_BASE_URL and OPENWA_API_KEY)" });
  }

  const sb = db();
  const now = new Date().toISOString();

  const { data: queue, error } = await sb
    .from("messages")
    .select("id, body, scheduled_for, customers(phone)")
    .eq("status", "queued")
    .eq("channel", "whatsapp")
    .lte("scheduled_for", now)
    .order("scheduled_for", { ascending: true })
    .limit(BATCH);
  if (error) return json(500, { ok: false, error: error.message });

  if (!queue || queue.length === 0) {
    return json(200, { ok: true, sent: 0, failed: 0, checked: 0 });
  }

  let sent = 0, failed = 0;
  for (let i = 0; i < queue.length; i++) {
    const m = queue[i];
    const to = m.customers?.phone;
    const phone = waPhone(to);

    if (!phone) {
      console.error(`[send-whatsapp] message ${m.id}: no valid phone for customer`);
      await sb.from("messages").update({ status: "failed" }).eq("id", m.id);
      failed++;
      continue;
    }

    try {
      await sendText(phone, m.body);
      await sb.from("messages").update({ status: "sent", sent_at: new Date().toISOString() }).eq("id", m.id);
      console.log(`[send-whatsapp] message ${m.id} to ${phone}: sent`);
      sent++;
    } catch (e) {
      // 400 / 409 / 500 and network errors: mark failed, never retry automatically
      const status = e.status || (e.cause && e.cause.status) || 0;
      console.error(`[send-whatsapp] message ${m.id} to ${phone}: failed (${status}) ${e.message}`);
      await sb.from("messages").update({ status: "failed" }).eq("id", m.id);
      failed++;
    }

    // Paced delay between sends (not after the last one)
    if (i < queue.length - 1) {
      await sleep(PACING_MS + Math.floor(Math.random() * JITTER_MS));
    }
  }

  return json(200, { ok: true, sent, failed, checked: queue.length });
};

exports.handler = schedule("*/5 * * * *", handler);
