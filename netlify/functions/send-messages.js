// Runs every 5 minutes on Netlify. Sends queued SMS messages through Africa's Talking.
// Can also be opened in the browser to test: /.netlify/functions/send-messages
const { schedule } = require("@netlify/functions");
const { db, json } = require("./_lib");

const BATCH = 20;

// Sandbox: messages are accepted but are NOT delivered to real phones.
// Live: real SMS. Set AT_ENV=live in Netlify once the live account is funded.
function baseUrl() {
  return process.env.AT_ENV === "live"
    ? "https://api.africastalking.com"
    : "https://api.sandbox.africastalking.com";
}

async function sendSms(to, message) {
  const username = process.env.AT_USERNAME; // "sandbox" for testing, your app name when live
  const params = new URLSearchParams({ username, to, message });
  if (process.env.AT_SENDER_ID) params.set("from", process.env.AT_SENDER_ID); // approved Uganda sender name

  const res = await fetch(`${baseUrl()}/version1/messaging`, {
    method: "POST",
    headers: {
      apiKey: process.env.AT_API_KEY,
      Accept: "application/json",
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: params.toString(),
  });
  const data = await res.json().catch(() => ({}));
  const r = data?.SMSMessageData?.Recipients?.[0];
  if (!res.ok || !r || r.status !== "Success") {
    throw new Error(r?.status || data?.SMSMessageData?.Message || `Africa's Talking error ${res.status}`);
  }
  return r.messageId;
}

const handler = async () => {
  if (!process.env.AT_USERNAME || !process.env.AT_API_KEY) {
    return json(200, { ok: false, reason: "Africa's Talking keys are not set yet" });
  }

  // Uganda daytime rule: send 08:00-19:59 local time (UTC+3)
  const ugandaHour = new Date(Date.now() + 3 * 60 * 60 * 1000).getUTCHours();
  if (ugandaHour < 8 || ugandaHour >= 20) {
    return json(200, { ok: true, skipped: "outside daytime hours in Uganda (08:00-20:00)" });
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
