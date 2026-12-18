// Keeps the Supabase free-tier project from being paused by inactivity.
// Pings the database every 6 hours with a tiny query (no writes), and is also
// callable directly for testing: GET /.netlify/functions/keep-alive
const { schedule } = require("@netlify/functions");
const { db, json } = require("./_lib");

const handler = async () => {
  try {
    if (!process.env.SUPABASE_URL || !process.env.SUPABASE_SERVICE_ROLE_KEY) {
      return json(200, { ok: false, reason: "Supabase env vars not set" });
    }
    const sb = db();
    // Lightweight read to touch the DB (cheap, no writes)
    const { data, error } = await sb.from("dishes").select("id").limit(1);
    if (error) {
      console.error("[keep-alive] Supabase ping failed:", error.message);
      return json(200, { ok: false, error: error.message });
    }
    console.log("[keep-alive] Supabase ping OK, dishes rows:", data?.length ?? 0);
    return json(200, { ok: true, dishes: data?.length ?? 0, ts: new Date().toISOString() });
  } catch (e) {
    console.error("[keep-alive] crashed:", e.message);
    return json(200, { ok: false, error: e.message });
  }
};

// Every 6 hours keeps an idle free-tier project warm without burning many invocations.
exports.handler = schedule("0 */6 * * *", handler);
