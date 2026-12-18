const fetch = globalThis.fetch;

// OpenWA WhatsApp transport. OpenWA docs: https://www.open-wa.org/
// REST endpoints live under /api, e.g. OPENWA_BASE_URL/api/sessions/{session}/messages/send-text
// Auth: X-API-Key header. A 201 response means accepted/sent (not final delivery).

function sessionId() {
  return process.env.OPENWA_SESSION || "session1";
}

function baseUrl() {
  const url = process.env.OPENWA_BASE_URL || "";
  return url.replace(/\/+$/, "");
}

function apiHeaders() {
  return {
    "X-API-Key": process.env.OPENWA_API_KEY || "",
    "Content-Type": "application/json",
    Accept: "application/json",
  };
}

function sessionPath(suffix) {
  return `${baseUrl()}/api/sessions/${sessionId()}${suffix}`;
}

class OpenWAError extends Error {
  constructor(message, status, body) {
    super(message);
    this.name = "OpenWAError";
    this.status = status;
    this.body = body;
  }
}

async function openwaFetch(path, body) {
  const res = await fetch(path, {
    method: "POST",
    headers: apiHeaders(),
    body: JSON.stringify(body || {}),
  });
  let data = {};
  try {
    data = await res.json().catch(() => ({}));
  } catch {
    data = {};
  }
  if (!res.ok) {
    throw new OpenWAError(
      data?.message || data?.error || `OpenWA error ${res.status}`,
      res.status,
      data,
    );
  }
  return data;
}

/**
 * Normalise a phone number for OpenWA: digits only, country code included, no leading +.
 * Accepts +256700000000, 0700000000, 256700000000, "0700 000 000".
 * Returns null when the number doesn't look valid.
 */
function waPhone(raw) {
  if (!raw) return null;
  const digits = String(raw).replace(/\D/g, "");
  if (/^256\d{9}$/.test(digits)) return digits;
  if (/^0\d{9}$/.test(digits)) return "256" + digits.slice(1);
  if (/^\d{10,15}$/.test(digits)) return digits;
  return null;
}

/** Send a text message. Returns the OpenWA response body on success. */
async function sendText(phone, message) {
  const to = waPhone(phone);
  if (!to) throw new OpenWAError("Invalid phone number", 400, { phone });
  const data = await openwaFetch(sessionPath("/messages/send-text"), { phone: to, message });
  console.log(`[openwa] send-text to ${to}: accepted (201)`);
  return data;
}

/** Send an image (media URL or base64 string). */
async function sendImage(phone, media, caption) {
  const to = waPhone(phone);
  if (!to) throw new OpenWAError("Invalid phone number", 400, { phone });
  const data = await openwaFetch(sessionPath("/messages/send-media"), {
    phone: to,
    media,
    caption,
  });
  console.log(`[openwa] send-media to ${to}: accepted (201)`);
  return data;
}

module.exports = { sendText, sendImage, waPhone, OpenWAError, sessionPath, baseUrl, sessionId };
