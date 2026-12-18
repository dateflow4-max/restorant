// Admin dashboard API (PIN-protected, same PIN as staff.js).
// POST /api/admin with { action, ...payload } and header x-staff-pin.
const { createClient } = require("@supabase/supabase-js");
const crypto = require("crypto");
const { json, db, queueWA } = require("./_lib");
const { baseUrl, sessionId } = require("./_openwa");

const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY
);

function checkPin(event) {
  const pin = event.headers["x-staff-pin"] || event.headers["X-Staff-Pin"];
  if (!process.env.STAFF_PIN) return false;
  return pin === process.env.STAFF_PIN;
}

function parseDataUrl(dataUrl) {
  const m = /^data:([a-z\/+]+);base64,(.*)$/is.exec(String(dataUrl || ""));
  if (!m) return null;
  const contentType = m[1].toLowerCase();
  const buffer = Buffer.from(m[2], "base64");
  return { contentType, buffer };
}

const handler = async (event) => {
  if (event.httpMethod !== "POST") return json(405, { error: "Use POST" });
  if (!checkPin(event)) return json(401, { error: "Wrong PIN" });

  let body;
  try { body = JSON.parse(event.body || "{}"); } catch {
    return json(400, { error: "Invalid JSON" });
  }
  const { action } = body;

  try {
    switch (action) {
      // ----- Overview counts -----
      case "summary": {
        const now = new Date().toISOString();
        const startOfDay = new Date(); startOfDay.setHours(0, 0, 0, 0);
        const count = (async (qb) => {
          const { count: c, error } = await qb;
          if (error) throw error;
          return c || 0;
        })();

        const [
          customers, activeOrders, unredeemedCodes, queued, sent, failed, reach,
        ] = await Promise.all([
          count(supabase.from("customers").select("id", { count: "exact", head: true })),
          count(supabase.from("orders").select("id", { count: "exact", head: true })
            .in("status", ["placed", "paid"]).gte("created_at", startOfDay.toISOString())),
          count(supabase.from("codes").select("id", { count: "exact", head: true })
            .eq("status", "active").gt("expires_at", now)),
          count(supabase.from("messages").select("id", { count: "exact", head: true }).eq("status", "queued")),
          count(supabase.from("messages").select("id", { count: "exact", head: true }).eq("status", "sent")),
          count(supabase.from("messages").select("id", { count: "exact", head: true }).eq("status", "failed")),
          count(supabase.from("customers").select("id", { count: "exact", head: true })
            .eq("whatsapp_opt_in", true).is("opted_out_at", null)),
        ]);

        return json(200, {
          customers, activeOrders, unredeemedCodes,
          messages: { queued, sent, failed },
          waReach: reach,
        });
      }

      // ----- Menu: list all dishes -----
      case "dishes": {
        const { data, error } = await supabase
          .from("dishes")
          .select("id, name, price, note, emoji, tags, gluten_free, active, sort, category, dietary_tags, image_url")
          .order("sort");
        if (error) return json(500, { error: error.message });
        return json(200, { dishes: data || [] });
      }

      // ----- Menu: create or update a dish -----
      case "dish-save": {
        const {
          id, name, price, note, emoji, tags, gluten_free, category,
          dietary_tags, image_url, active, sort,
        } = body;

        if (!name || String(name).trim().length < 2) return json(400, { error: "Name is required" });
        const parsedPrice = parseInt(price, 10);
        if (!Number.isFinite(parsedPrice) || parsedPrice < 0) return json(400, { error: "Price must be a positive number" });

        const row = {
          name: String(name).trim(),
          price: parsedPrice,
          note: note || null,
          emoji: emoji || null,
          tags: Array.isArray(tags) ? tags : [],
          gluten_free: !!gluten_free,
          category: category || null,
          dietary_tags: Array.isArray(dietary_tags) ? dietary_tags : [],
          image_url: image_url || null,
          active: active === undefined ? true : !!active,
          sort: sort === undefined ? 0 : parseInt(sort, 10) || 0,
        };

        let data, error;
        if (id) {
          ({ data, error } = await supabase.from("dishes").update(row).eq("id", id).select().single());
        } else {
          row.id = "d_" + crypto.randomUUID();
          ({ data, error } = await supabase.from("dishes").insert(row).select().single());
        }
        if (error) return json(500, { error: error.message });
        return json(200, { dish: data });
      }

      // ----- Menu: delete (or deactivate if referenced by order items) -----
      case "dish-delete": {
        const { id } = body;
        if (!id) return json(400, { error: "Missing dish id" });

        const { data: used } = await supabase
          .from("order_items").select("id").eq("dish_id", id).limit(1).maybeSingle();

        if (used) {
          const { error } = await supabase.from("dishes").update({ active: false }).eq("id", id);
          if (error) return json(500, { error: error.message });
          return json(200, { deactivated: true, message: "Dish is on past orders, so it was hidden instead of deleted." });
        }

        const { error } = await supabase.from("dishes").delete().eq("id", id);
        if (error) return json(500, { error: error.message });
        return json(200, { deleted: true });
      }

      // ----- Upload an image to the menu-images bucket, return public URL -----
      case "upload-image": {
        const parsed = parseDataUrl(body.data);
        if (!parsed) return json(400, { error: "Expected a base64 data URL (image/...)" });
        if (!/^image\//.test(parsed.contentType)) return json(400, { error: "File must be an image" });
        if (parsed.buffer.length > 5 * 1024 * 1024) return json(400, { error: "Image too large (max 5 MB)" });

        const ext = parsed.contentType.split("/")[1] || "png";
        const path = `dish/${Date.now()}-${crypto.randomUUID()}.${ext}`;

        const { error } = await supabase.storage
          .from("menu-images")
          .upload(path, parsed.buffer, { contentType: parsed.contentType, upsert: false });
        if (error) return json(500, { error: `Upload failed: ${error.message}` });

        const { data: pub } = supabase.storage.from("menu-images").getPublicUrl(path);
        return json(200, { url: pub.publicUrl });
      }

      // ----- Customers CRM -----
      case "customers": {
        const q = (body.q || "").trim();
        let query = supabase
          .from("customers")
          .select("id, name, phone, email, birthday, points, whatsapp_opt_in, opted_out_at, referral_code, created_at");
        if (q) {
          query = query.or(`name.ilike.%${q}%,phone.ilike.%${q}%,email.ilike.%${q}%`);
        }
        const { data, error } = await query.order("created_at", { ascending: false }).limit(100);
        if (error) return json(500, { error: error.message });

        const customers = data || [];
        // Attach active code for each customer
        const withCodes = await Promise.all(customers.map(async (c) => {
          const { data: codes } = await supabase
            .from("codes")
            .select("code, status, expires_at, redeemed_at")
            .eq("customer_id", c.id)
            .order("created_at", { ascending: false })
            .limit(5);
          return { ...c, codes: codes || [] };
        }));
        return json(200, { customers: withCodes });
      }

      // ----- Customer message history -----
      case "customer-messages": {
        const { customer_id } = body;
        if (!customer_id) return json(400, { error: "Missing customer_id" });
        const { data, error } = await supabase
          .from("messages")
          .select("id, kind, channel, body, status, scheduled_for, sent_at, created_at")
          .eq("customer_id", customer_id)
          .order("created_at", { ascending: false })
          .limit(50);
        if (error) return json(500, { error: error.message });
        return json(200, { messages: data || [] });
      }

      // ----- Toggle WhatsApp opt-in -----
      case "customer-toggle-optin": {
        const { customer_id, opt_in } = body;
        if (!customer_id) return json(400, { error: "Missing customer_id" });
        const update = opt_in
          ? { whatsapp_opt_in: true, opted_out_at: null }
          : { whatsapp_opt_in: false, opted_out_at: new Date().toISOString() };
        const { error } = await supabase.from("customers").update(update).eq("id", customer_id);
        if (error) return json(500, { error: error.message });
        return json(200, { ok: true });
      }

      // ----- Recent orders (with items) -----
      case "orders": {
        const { data, error } = await supabase
          .from("orders")
          .select("id, table_no, status, total, discount, payment_method, created_at, customers(name, phone), order_items(qty, name, unit_price)")
          .order("created_at", { ascending: false })
          .limit(50);
        if (error) return json(500, { error: error.message });
        return json(200, { orders: data || [] });
      }

      // ----- Verify/redeem a reward code -----
      case "redeem-code": {
        const { code } = body;
        if (!code) return json(400, { error: "Missing code" });
        const { data: codeRow, error } = await supabase
          .from("codes")
          .select("id, code, status, expires_at, customer_id, customers(name, phone)")
          .eq("code", String(code).trim().toUpperCase())
          .single();
        if (error || !codeRow) return json(404, { error: "Code not found" });

        if (codeRow.status === "used") return json(200, { status: "used", code: codeRow.code, customer: codeRow.customers?.name || null });
        if (codeRow.status !== "active") return json(400, { error: `Code is ${codeRow.status}` });
        if (new Date(codeRow.expires_at) < new Date()) {
          await supabase.from("codes").update({ status: "expired" }).eq("id", codeRow.id);
          return json(400, { error: "Code has expired" });
        }

        // Redeem: mark used, add a point, queue a thank-you WhatsApp if opted in
        const now = new Date().toISOString();
        await supabase.from("codes").update({ status: "used", redeemed_at: now }).eq("id", codeRow.id);

        let points = 0;
        if (codeRow.customer_id) {
          const { data: cust } = await supabase.from("customers").select("points").eq("id", codeRow.customer_id).single();
          points = (cust?.points || 0) + 1;
          await supabase.from("customers").update({ points }).eq("id", codeRow.customer_id);
          await queueWA(codeRow.customer_id, "welcome",
            `Thanks for redeeming ${codeRow.code}! You now have ${points} loyalty point${points === 1 ? "" : "s"}.`,
            null, `redeem-${codeRow.id}`);
        }

        return json(200, { status: "redeemed", code: codeRow.code, points, customer: codeRow.customers?.name || null });
      }

      // ----- Message log -----
      case "messages": {
        const status = body.status;
        let query = supabase
          .from("messages")
          .select("id, kind, channel, body, status, scheduled_for, sent_at, created_at, customers(phone, name)");
        if (status) query = query.eq("status", status);
        const { data, error } = await query.order("created_at", { ascending: false }).limit(100);
        if (error) return json(500, { error: error.message });
        return json(200, { messages: data || [] });
      }

      // ----- Retry a failed message (back to queued for the sender) -----
      case "retry-message": {
        const { id } = body;
        if (!id) return json(400, { error: "Missing message id" });
        const { data: msg, error } = await supabase
          .from("messages").select("id, status").eq("id", id).single();
        if (error || !msg) return json(404, { error: "Message not found" });
        if (msg.status !== "failed") return json(400, { error: "Only failed messages can be retried" });

        const { error: updErr } = await supabase
          .from("messages")
          .update({ status: "queued", scheduled_for: new Date().toISOString(), sent_at: null })
          .eq("id", id);
        if (updErr) return json(500, { error: updErr.message });
        return json(200, { ok: true });
      }

      // ----- OpenWA session status -----
      case "openwa-status": {
        if (!process.env.OPENWA_BASE_URL || !process.env.OPENWA_API_KEY) {
          return json(200, { configured: false, status: "not-configured" });
        }
        try {
          const res = await fetch(`${baseUrl()}/api/sessions/${sessionId()}`, {
            method: "GET",
            headers: { "X-API-Key": process.env.OPENWA_API_KEY || "", Accept: "application/json" },
          });
          const data = await res.json().catch(() => ({}));
          if (!res.ok) throw new Error(data?.message || `OpenWA ${res.status}`);
          const s = data?.data || data || {};
          return json(200, {
            configured: true,
            status: s.status || s.state || "unknown",
            connected: !!s.status && s.status !== "disconnected",
            phone: s.phone || s.wa_number || null,
          });
        } catch (e) {
          return json(200, { configured: true, status: "error", connected: false, error: e.message });
        }
      }

      default:
        return json(400, { error: "Unknown action" });
    }
  } catch (e) {
    console.error("admin error:", e);
    return json(500, { error: e.message || "Internal error" });
  }
};

exports.handler = handler;
