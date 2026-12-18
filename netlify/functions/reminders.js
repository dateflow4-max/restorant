// Runs at 07:00 UTC daily (10:00 EAT): day-7 visit reminders + birthday offers (7 days ahead).
// Also callable directly for testing: GET/POST /.netlify/functions/reminders
const { schedule } = require("@netlify/functions");
const { db, json, queueWA } = require("./_lib");

const BATCH = 50;

const handler = async () => {
  const sb = db();
  const now = new Date();
  const nowISO = now.toISOString();

  // ----- Day-7 visit / appetizer reminder -----
  // Codes that are active, whose reminder time has passed, not yet expired,
  // and for which no reminder has been queued for this code cycle.
  const { data: codes, error: codeErr } = await sb
    .from("codes")
    .select("id, customer_id, code, expires_at, created_at, customers(name, phone, whatsapp_opt_in, opted_out_at)")
    .eq("status", "active")
    .lte("reminder_at", nowISO)
    .gt("expires_at", nowISO)
    .order("reminder_at", { ascending: true })
    .limit(BATCH);
  if (codeErr) return json(500, { ok: false, error: codeErr.message });

  let queued = 0, skipped = 0;
  for (const code of codes || []) {
    const cust = code.customers;
    if (!cust || !cust.whatsapp_opt_in || cust.opted_out_at) { skipped++; continue; }

    const { data: reminded } = await sb
      .from("messages")
      .select("id")
      .eq("customer_id", code.customer_id)
      .eq("kind", "reminder_day7")
      .gte("created_at", code.created_at)
      .maybeSingle();
    if (reminded) { skipped++; continue; }

    const expiresLabel = new Date(code.expires_at).toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric" });
    await queueWA(code.customer_id, "reminder_day7",
      `Hi ${cust.name || ""}! Your free appetizer code ${code.code} is still valid — use it before it expires on ${expiresLabel}. See you soon!`,
      nowISO, `reminder_day7-${code.customer_id}-${code.id}`);
    queued++;
  }

  // ----- Birthday offer: customers whose birthday is 7 days away -----
  const target = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
  const targetLabel = target.toISOString().slice(0, 10); // YYYY-MM-DD (matches date column regardless of birth year)
  const targetYear = target.getFullYear();

  const { data: birthdays, error: bdayErr } = await sb
    .from("customers")
    .select("id, name, phone, birthday")
    .eq("birthday", targetLabel)
    .eq("whatsapp_opt_in", true)
    .is("opted_out_at", null);
  if (bdayErr) return json(500, { ok: false, error: bdayErr.message });

  for (const cust of birthdays || []) {
    await queueWA(cust.id, "birthday",
      `Happy early birthday, ${cust.name || ""}! Free appetizer on us during your birthday week — show this message to our staff.`,
      nowISO, `birthday-${cust.id}-${targetYear}`);
    queued++;
  }

  return json(200, { ok: true, queued, skipped, checked: (codes || []).length + (birthdays || []).length });
};

exports.handler = schedule("0 7 * * *", handler);
