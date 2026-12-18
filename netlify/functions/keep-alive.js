const { schedule } = require("@netlify/functions");

const handler = async () => {
  return {
    statusCode: 200,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ok: true, ts: new Date().toISOString() }),
  };
};

exports.handler = schedule("@daily", handler);
