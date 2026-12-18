// Runs every 5 minutes on Netlify. Sends queued SMS messages through Twilio.
// Can also be opened in the browser to test: /.netlify/functions/send-messages
const { schedule } = require("@netlify/functions");
const { db, json } = require("./_lib");

const BATCH = 20;

async function sendSms(to, body) {
  const sid = process.env.TWILIO_ACCOUNT_SID;
  const token = process.env.TWILIO_AUTH_TOKEN;
  const from = process.env.TWILIO_FROM; // a Twilio number, or an approved sender name
  const form = new URLSearchParams({ To: to, From: from, Body: body });

  const res = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${sid}/Messages.json`, {
    method: "POST",
    headers: {
      Authorization: "Basic " + Buffer.from(`${sid}:${token}`).toString("base64"),
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: form.toString(),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.message || `Twilio error ${res.status}`);
  return data.sid;
}

const handler = async () => {
  if (!process.env.TWILIO_ACCOUNT_SID || !process.env.TWILIO_AUTH_TOKEN || !process.env.TWILIO_FROM) {
    return json(200, { ok: false, reason: "Twilio keys are not set yet" });
  }

  const sb = db();
  const { data: queue, error } = await sb
    .from("messages")
    .select("id, body, channel, customer_id, customers(phone)")
    .eq("status", "queued")
    .eq("channel", "sms")
    .lte("scheduled_for", new Date().toISOString())
    .order("scheduled_for", { ascending: true })
    .limit(BATCH);
  if (error) return json(500, { ok: false, error: error.message });

  let sent = 0, failed = 0;
  for (const m of queue || []) {
    const to = m.customers?.phone;
    if (!to) {
      await sb.from("messages").update({ status: "failed" }).eq("id", m.id);
      failed++; continue;
    }
    try {
      await sendSms(to, m.body);
      await sb.from("messages").update({ status: "sent", sent_at: new Date().toISOString() }).eq("id", m.id);
      sent++;
    } catch (e) {
      console.error("SMS failed for message", m.id, e.message);
      await sb.from("messages").update({ status: "failed" }).eq("id", m.id);
      failed++;
    }
  }
  return json(200, { ok: true, sent, failed, checked: (queue || []).length });
};

exports.handler = schedule("*/5 * * * *", handler);
