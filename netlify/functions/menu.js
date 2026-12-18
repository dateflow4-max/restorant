const { createClient } = require("@supabase/supabase-js");

const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY
);

exports.handler = async () => {
    const { data, error } = await supabase
      .from("dishes")
      .select("id, name, price, note, emoji, tags, gluten_free, image_url, category, dietary_tags, sort")
      .eq("active", true)
      .order("sort");

  if (error) {
    return { statusCode: 500, body: JSON.stringify({ error: error.message }) };
  }

  return {
    statusCode: 200,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ dishes: data }),
  };
};
