const { db, json, normPhone, daysFromNow, newCode, queueWA } = require("./_lib");

exports.handler = async (event) => {
  try {
    if (event.httpMethod !== "POST") return json(405, { error: "Use POST" });

    if (!process.env.SUPABASE_URL || !process.env.SUPABASE_SERVICE_ROLE_KEY) {
      console.error("Missing SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY in Netlify environment variables");
      return json(500, { error: "The site is not fully set up yet. Ask the admin to check the Supabase keys in Netlify." });
    }

    let body;
    try { body = JSON.parse(event.body || "{}"); } catch { return json(400, { error: "Bad request" }); }

    const name = String(body.name || "").trim();
    const phone = normPhone(body.phone);
    const birthday = String(body.birthday || "");
    const email = String(body.email || "").trim();
    const referredBy = body.referred_by ? String(body.referred_by) : null;

    if (name.length < 2) return json(400, { error: "Please enter your name.", field: "name" });
    if (!phone) return json(400, { error: "Enter a valid number, like 0700 000 000.", field: "phone" });
    if (!/^\d{4}-\d{2}-\d{2}$/.test(birthday)) return json(400, { error: "Add your birthday so we can send your gift.", field: "birthday" });
    if (birthday > new Date().toISOString().slice(0, 10)) return json(400, { error: "Birthday can't be in the future.", field: "birthday" });
    if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return json(400, { error: "Enter a valid email, or leave it blank.", field: "email" });

    const sb = db();

    // 1. Existing customer with an active code: return that code
    const { data: existing, error: exErr } = await sb
      .from("customers").select("id, name").eq("phone", phone).maybeSingle();
    if (exErr) { console.error("Lookup failed:", exErr.message); return json(500, { error: "Could not check your number. Please try again." }); }

    if (existing) {
      // If they gave an email, save it
      if (email) {
        await sb.from("customers").update({ email }).eq("id", existing.id);
      }
      const { data: active } = await sb
        .from("codes")
        .select("code, expires_at, reminder_at")
        .eq("customer_id", existing.id)
        .eq("status", "active")
        .gt("expires_at", new Date().toISOString())
        .order("created_at", { ascending: false })
        .limit(1)
        .maybeSingle();

      if (active) {
        return json(200, {
          returning: true,
          name: existing.name,
          code: active.code,
          expires_at: active.expires_at,
          reminder_at: active.reminder_at,
        });
      }
    }

    // Optional referral: referred_by must point to an existing customer
    let referrerId = null;
    if (referredBy) {
      const { data: referrer } = await sb
        .from("customers")
        .select("id")
        .eq("id", referredBy)
        .maybeSingle();
      if (referrer) referrerId = referrer.id;
    }

    // 2. New customer, or no active code left: create customer (if needed) and a new code
    let customerId = existing?.id;
    if (!customerId) {
      const { data: created, error: cErr } = await sb
        .from("customers")
        .insert({ name, phone, birthday, email: email || null, whatsapp_opt_in: true, referred_by: referrerId || null })
        .select("id, name")
        .single();
      if (cErr) { console.error("Customer insert failed:", cErr.message); return json(500, { error: "Could not save your details. Please try again." }); }
      customerId = created.id;
    }

    // Code is valid 14 days; reminder on day 7
    const code = newCode(name);
    const reminderAt = daysFromNow(7);
    const expiresAt = daysFromNow(14);

    const { error: codeErr } = await sb.from("codes").insert({
      customer_id: customerId,
      code,
      status: "active",
      reminder_at: reminderAt,
      expires_at: expiresAt,
    });
    if (codeErr) { console.error("Code insert failed:", codeErr.message); return json(500, { error: "Could not create your code. Please try again." }); }

    // Unique referral code for this customer ("bring a friend")
    let referralCode;
    for (let i = 0; i < 5; i++) {
      const candidate = newCode(name);
      const { data: hit } = await sb.from("customers").select("id").eq("referral_code", candidate).maybeSingle();
      if (!hit) { referralCode = candidate; break; }
    }
    if (!referralCode) referralCode = newCode(name) + String(Date.now()).slice(-4);
    await sb.from("customers").update({ referral_code: referralCode }).eq("id", customerId);

    // Queue the welcome + coupon WhatsApp message (falls back to SMS when OpenWA is not configured)
    const firstName = name.split(" ")[0];
    const expiresLabel = new Date(expiresAt).toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric" });
    const welcomeBody = `Hey ${firstName}! Welcome. Your free appetizer code is ${code}. Valid for 14 days (expires ${expiresLabel}). Show this to our staff. Refer a friend and you both get a bonus.`;
    await queueWA(customerId, "welcome", welcomeBody, null, `welcome-${customerId}-${code}`);

    return json(200, {
      returning: false,
      name: existing?.name || name,
      code,
      expires_at: expiresAt,
      reminder_at: reminderAt,
    });
  } catch (e) {
    console.error("Signup crashed:", e);
    return json(500, { error: "Something went wrong on our side. Please try again in a moment." });
  }
};
