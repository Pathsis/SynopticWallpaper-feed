// Authorization service for SynopticWallpaper direct-distribution licenses.
//
// Routes (served by the same Worker as /v1 and /v2):
//   GET  /auth/health
//   POST /auth/activate   { code, deviceId, deviceName? } -> access + refresh tokens
//   POST /auth/refresh    { refreshToken, deviceId }       -> rotated access + refresh tokens
//   POST /auth/trial      { deviceId, deviceName?, begin? } -> tokens of the one free Pro trial of a device
//
// License codes are stored hashed in D1 (`auth-schema.sql`), bound to a limited number of
// devices, and exchanged for short-lived HS256 access JWTs. The feed Worker verifies the same
// JWT with AUTH_JWT_SECRET; legacy FEED_API_TOKEN support remains until Play Billing replaces it.

const ACCESS_TTL_SEC = 30 * 60;
const REFRESH_TTL_SEC = 180 * 24 * 60 * 60;
const GUEST_TTL_SEC = 12 * 60 * 60;
const REBIND_COOLDOWN_MS = 24 * 60 * 60 * 1000;
const JWT_ISSUER = "synoptic-auth";
const MAX_BODY_BYTES = 4096;
const CODE_MAX_LEN = 64;
const DEVICE_ID_RE = /^[A-Za-z0-9._:-]{8,128}$/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const hmacKeyCache = new Map();

class HttpError extends Error {
  constructor(status, error, extra = undefined) {
    super(error);
    this.status = status;
    this.error = error;
    this.extra = extra;
  }
}

function jsonResponse(body, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      ...extraHeaders,
    },
  });
}

function bytesToBase64Url(bytes) {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function base64UrlToBytes(value) {
  const padded = value.replace(/-/g, "+").replace(/_/g, "/") +
    "=".repeat((4 - (value.length % 4)) % 4);
  const binary = atob(padded);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

function base64UrlEncodeText(value) {
  return bytesToBase64Url(encoder.encode(value));
}

function base64UrlDecodeText(value) {
  return decoder.decode(base64UrlToBytes(value));
}

function randomToken(bytes = 32) {
  const raw = new Uint8Array(bytes);
  crypto.getRandomValues(raw);
  return bytesToBase64Url(raw);
}


export function normalizeEmail(raw) {
  return String(raw || "").trim().toLowerCase();
}

export function isValidEmail(email) {
  return email.length >= 5 && email.length <= 254 && EMAIL_RE.test(email);
}

export async function hmacHex(secret, value) {
  const signature = await crypto.subtle.sign("HMAC", await hmacKey(secret), encoder.encode(value));
  return Array.from(new Uint8Array(signature)).map((b) => b.toString(16).padStart(2, "0")).join("");
}

export async function emailHash(env, email) {
  const secret = String(env.AUTH_EMAIL_SECRET || env.AUTH_JWT_SECRET || "");
  return hmacHex(secret, `synoptic-email:${email}`);
}

export async function sha256Hex(value) {
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(value));
  return Array.from(new Uint8Array(digest)).map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function hmacKey(secret) {
  let key = hmacKeyCache.get(secret);
  if (!key) {
    key = crypto.subtle.importKey(
      "raw",
      encoder.encode(secret),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign", "verify"]
    );
    hmacKeyCache.set(secret, key);
  }
  return key;
}

/** Same canonical form as auth-codes.py: uppercase alphanumerics only. */
export function normalizeActivationCode(raw) {
  return String(raw || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
}

export async function signAccessToken(claims, secret) {
  const header = base64UrlEncodeText(JSON.stringify({ alg: "HS256", typ: "JWT" }));
  const payload = base64UrlEncodeText(JSON.stringify(claims));
  const data = `${header}.${payload}`;
  const signature = await crypto.subtle.sign("HMAC", await hmacKey(secret), encoder.encode(data));
  return `${data}.${bytesToBase64Url(new Uint8Array(signature))}`;
}

/** Returns the verified claims, or null for malformed, wrongly signed or expired tokens. */
export async function verifyAccessToken(token, secret, nowSec = Math.floor(Date.now() / 1000)) {
  if (typeof token !== "string" || !secret) return null;
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  try {
    const header = JSON.parse(base64UrlDecodeText(parts[0]));
    if (header.alg !== "HS256" || header.typ !== "JWT") return null;
    const valid = await crypto.subtle.verify(
      "HMAC",
      await hmacKey(secret),
      base64UrlToBytes(parts[2]),
      encoder.encode(`${parts[0]}.${parts[1]}`)
    );
    if (!valid) return null;
    const payload = JSON.parse(base64UrlDecodeText(parts[1]));
    if (!payload || payload.iss !== JWT_ISSUER) return null;
    if (typeof payload.sub !== "string" || payload.sub.length === 0) return null;
    if (typeof payload.exp !== "number" || !Number.isFinite(payload.exp) || payload.exp <= nowSec) return null;
    if (typeof payload.iat === "number" && payload.iat > nowSec + 300) return null;
    return payload;
  } catch {
    return null;
  }
}

async function readJsonBody(request) {
  const declared = Number(request.headers.get("content-length") || 0);
  if (declared > MAX_BODY_BYTES) throw new HttpError(413, "body_too_large");
  const text = await request.text();
  if (encoder.encode(text).length > MAX_BODY_BYTES) throw new HttpError(413, "body_too_large");
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    throw new HttpError(400, "invalid_json");
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new HttpError(400, "invalid_json");
  return body;
}

function requireJwtSecret(env) {
  const secret = String(env.AUTH_JWT_SECRET || "");
  if (!secret) throw new HttpError(503, "auth_not_configured");
  return secret;
}

function requireConfig(env) {
  requireJwtSecret(env);
  if (!env.AUTH_DB) throw new HttpError(503, "auth_not_configured");
  return env.AUTH_DB;
}

async function issueAccessToken(env, codeRow, deviceId, nowMs) {
  const nowSec = Math.floor(nowMs / 1000);
  return signAccessToken(
    {
      iss: JWT_ISSUER,
      sub: deviceId,
      code: codeRow.id,
      plan: codeRow.plan || "pro",
      iat: nowSec,
      exp: nowSec + ACCESS_TTL_SEC,
    },
    env.AUTH_JWT_SECRET
  );
}

async function issueTokens(env, db, codeRow, deviceId, deviceHash, nowMs) {
  const refreshToken = randomToken(32);
  const refreshHash = await sha256Hex(refreshToken);
  const refreshExpiresAt = codeRow.expires_at != null
    ? Math.min(nowMs + REFRESH_TTL_SEC * 1000, codeRow.expires_at)
    : nowMs + REFRESH_TTL_SEC * 1000;
  // Only the newest refresh token of a device stays live
  await db
    .prepare("UPDATE refresh_tokens SET revoked_at = ? WHERE device_id = ? AND revoked_at IS NULL")
    .bind(nowMs, deviceId)
    .run();
  await db
    .prepare(
      "INSERT INTO refresh_tokens (token_hash, device_id, created_at, expires_at, revoked_at) VALUES (?, ?, ?, ?, NULL)"
    )
    .bind(refreshHash, deviceId, nowMs, refreshExpiresAt)
    .run();
  const accessToken = await issueAccessToken(env, codeRow, deviceId, nowMs);
  return {
    accessToken,
    refreshToken,
    accessExpiresAt: nowMs + ACCESS_TTL_SEC * 1000,
    plan: codeRow.plan || "pro",
    licenseExpiresAt: codeRow.expires_at ?? null,
  };
}


const CREEM_API_DEFAULT = "https://api.creem.io";
/** How long the answer of Creem about a key holds. After that a renewal is refused once, and the app, which has the key (only its hash is here), asks with it again by itself:
 * every version of the app does so after a refused renewal. A key that was refunded and disabled ends there. */
const CREEM_HOLDS_MS = 20 * 60 * 60 * 1000;
/** While Creem does not answer, whoever had a good answer within so long keeps his licence. */
const CREEM_GRACE_MS = 7 * 24 * 60 * 60 * 1000;
const CREEM_KEY_RE = /^[A-Za-z0-9]{25}$/;

function creemProductId(env) {
  return String(env.CREEM_PRODUCT_ID || "").trim();
}
function creemStoreId(env) {
  return String(env.CREEM_STORE_ID || "").trim();
}
function creemConfigured(env) {
  return Boolean(creemProductId(env) && creemStoreId(env));
}
/** Creem keys look like ABCDE-FGHIJ-KLMNO-PQRST-UVWXY; let a pasted key without hyphens through too. */
function creemKey(raw) {
  const key = String(raw || "").trim().toUpperCase();
  return CREEM_KEY_RE.test(key) ? key.replace(/(.{5})(?=.)/g, "$1-") : key;
}
async function creemCall(env, action, payload) {
  const base = String(env.CREEM_API_BASE || CREEM_API_DEFAULT).replace(/\/+$/, "");
  let response;
  try {
    response = await fetch(`${base}/v1/client/licenses/${action}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
  } catch (error) {
    console.error("creem request failed", error?.message || error);
    throw new HttpError(503, "license_unavailable");
  }
  let data = null;
  try {
    data = await response.json();
  } catch {
    data = null;
  }
  // 429 and 5xx say nothing about the license: the app keeps its last good answer.
  if (response.status === 429 || response.status >= 500) throw new HttpError(503, "license_unavailable");
  return { status: response.status, data };
}
function creemMatches(env, license) {
  return Boolean(
    creemConfigured(env) &&
      license &&
      typeof license === "object" &&
      String(license.product_id || "") === creemProductId(env) &&
      String(license.store_id || "") === creemStoreId(env)
  );
}
function creemMessage(result) {
  const message = result?.data?.message;
  return Array.isArray(message) ? message.join(" ") : typeof message === "string" ? message : "";
}

/** A key bought through Creem: the key alone is the licence, Creem remembers the device it is active on. */
async function activateCreem(env, db, { rawCode, code, deviceId, deviceName, allowRebind, nowMs }) {
  if (!creemConfigured(env)) throw new HttpError(400, "invalid_code");
  const key = creemKey(rawCode);
  if (key.length < 8 || key.length > 128) throw new HttpError(400, "invalid_code");
  const codeHash = await sha256Hex(code);
  const deviceHash = await sha256Hex(deviceId);
  const columns =
    "id, plan, max_devices, expires_at, license_days, redeem_by, revoked_at, email_hash, last_rebind_at, note, creem_instance_id, creem_checked_at";
  let row = await db
    .prepare(`SELECT ${columns} FROM activation_codes WHERE code_hash = ?`)
    .bind(codeHash)
    .first();
  if (row && (row.revoked_at != null || (row.expires_at != null && row.expires_at <= nowMs))) {
    throw new HttpError(400, "invalid_code");
  }
  if (row && row.note !== "creem") throw new HttpError(400, "invalid_code");

  let device = row
    ? await db
        .prepare("SELECT id, revoked_at FROM devices WHERE code_id = ? AND device_hash = ?")
        .bind(row.id, deviceHash)
        .first()
    : null;
  const active = row
    ? (await db.prepare("SELECT id FROM devices WHERE code_id = ? AND revoked_at IS NULL").bind(row.id).all())?.results || []
    : [];
  const sameActive = Boolean(device && device.revoked_at == null && active.some((d) => d.id === device.id));

  if (row && sameActive && row.creem_instance_id) {
    let checked;
    try {
      checked = await creemCall(env, "validate", { key, instance_id: row.creem_instance_id });
    } catch (error) {
      if (!(error instanceof HttpError) || error.status !== 503 || nowMs - Number(row.creem_checked_at || 0) > CREEM_GRACE_MS) throw error;
      // Nobody who has paid is to suffer for a service that is down; the next renewal asks again
      return jsonResponse(await issueTokens(env, db, row, device.id, deviceHash, nowMs), 200);
    }
    if (checked.status === 404 || checked.status === 400) throw new HttpError(400, "invalid_code");
    if (checked.status === 200) {
      if (!creemMatches(env, checked.data)) throw new HttpError(400, "invalid_code");
      if (checked.data.status === "active" && checked.data.instance?.status === "active") {
        await db.prepare("UPDATE activation_codes SET creem_checked_at = ? WHERE id = ?").bind(nowMs, row.id).run();
        await db
          .prepare("UPDATE devices SET last_seen_at = ?, device_name = ? WHERE id = ?")
          .bind(nowMs, deviceName, device.id)
          .run();
        return jsonResponse(await issueTokens(env, db, row, device.id, deviceHash, nowMs), 200);
      }
      if (checked.data.status === "disabled" || checked.data.status === "expired") {
        throw new HttpError(400, "invalid_code");
      }
    }
  }

  // Moving the key to another device (or back after a move) needs the explicit rebind sent when a key is typed in.
  const otherActive = active.some((d) => !device || d.id !== device.id);
  if ((otherActive || (device && device.revoked_at != null)) && !allowRebind) {
    throw new HttpError(403, "device_revoked");
  }

  // Check the key belongs to this store and product before touching its activation slot.
  const known = await creemCall(env, "validate", { key });
  if (known.status === 404 || known.status === 400) throw new HttpError(400, "invalid_code");
  if (known.status !== 200 || !creemMatches(env, known.data)) throw new HttpError(400, "invalid_code");
  if (known.data.status === "disabled" || known.data.status === "expired") throw new HttpError(400, "invalid_code");

  if (row?.creem_instance_id) {
    // Free the old device's slot; one that Creem already dropped is fine.
    await creemCall(env, "deactivate", { key, instance_id: row.creem_instance_id });
  }
  const activated = await creemCall(env, "activate", {
    key,
    // Not which device it is: that is nobody's business but the buyer's
    instance_name: "Synoptic Planet",
  });
  if (activated.status !== 200 && activated.status !== 201) {
    if (/limit|already/i.test(creemMessage(activated))) throw new HttpError(403, "device_limit_reached");
    throw new HttpError(400, "invalid_code");
  }
  if (!creemMatches(env, activated.data) || activated.data.status !== "active" || !activated.data.instance?.id) {
    throw new HttpError(400, "invalid_code");
  }
  const instanceId = String(activated.data.instance.id);
  const until = activated.data.expires_at ? Date.parse(activated.data.expires_at) : NaN;
  const expiresAt = Number.isFinite(until) && until > nowMs ? until : null;

  if (!row) {
    const id = `creem_${codeHash.slice(0, 24)}`;
    await db
      .prepare(
        `INSERT INTO activation_codes
           (id, code_hash, plan, max_devices, expires_at, license_days, redeem_by, revoked_at, email_hash, last_rebind_at, rebind_count, note, created_at, order_id, creem_instance_id, creem_checked_at)
         VALUES (?, ?, 'pro', 1, ?, NULL, NULL, NULL, NULL, NULL, 0, 'creem', ?, NULL, ?, ?)`
      )
      .bind(id, codeHash, expiresAt, nowMs, instanceId, nowMs)
      .run();
    row = await db.prepare(`SELECT ${columns} FROM activation_codes WHERE code_hash = ?`).bind(codeHash).first();
  } else {
    await db
      .prepare("UPDATE activation_codes SET expires_at = ?, creem_instance_id = ?, creem_checked_at = ? WHERE id = ?")
      .bind(expiresAt, instanceId, nowMs, row.id)
      .run();
    row = { ...row, expires_at: expiresAt, creem_instance_id: instanceId };
    for (const old of active) {
      if (old.id === device?.id && device?.revoked_at == null) continue;
      await db.prepare("UPDATE devices SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL").bind(nowMs, old.id).run();
      await db
        .prepare("UPDATE refresh_tokens SET revoked_at = ? WHERE device_id = ? AND revoked_at IS NULL")
        .bind(nowMs, old.id)
        .run();
    }
  }

  if (device) {
    await db
      .prepare("UPDATE devices SET revoked_at = NULL, last_seen_at = ?, device_name = ? WHERE id = ?")
      .bind(nowMs, deviceName, device.id)
      .run();
  } else {
    const newId = `dev_${crypto.randomUUID()}`;
    await db
      .prepare(
        `INSERT INTO devices (id, code_id, device_hash, device_name, bound_at, last_seen_at, revoked_at)
         VALUES (?, ?, ?, ?, ?, ?, NULL)`
      )
      .bind(newId, row.id, deviceHash, deviceName, nowMs, nowMs)
      .run();
    device = { id: newId };
  }
  const tokens = await issueTokens(env, db, row, device.id, deviceHash, nowMs);
  return jsonResponse(tokens, 200);
}

async function activate(request, env, nowMs = Date.now()) {
  const db = requireConfig(env);
  const body = await readJsonBody(request);
  const rawCode = String(body.code || "").trim();
  const code = normalizeActivationCode(rawCode);
  const email = normalizeEmail(body.email);
  const deviceId = String(body.deviceId || "").trim();
  const deviceName = String(body.deviceName || "").trim().slice(0, 80);
  const allowRebind = body.allowRebind !== false;
  if (code.length < 8 || code.length > CODE_MAX_LEN) throw new HttpError(400, "invalid_code");
  if (!DEVICE_ID_RE.test(deviceId)) throw new HttpError(400, "invalid_device");

  const codeHash = await sha256Hex(code);
  const codeRow = await db
    .prepare(
      "SELECT id, plan, max_devices, expires_at, license_days, redeem_by, revoked_at, email_hash, last_rebind_at, note, creem_instance_id FROM activation_codes WHERE code_hash = ?"
    )
    .bind(codeHash)
    .first();
  // Keys sold through Creem (or a row already made for one) are handed to its own path; an unknown
  // key may be a Creem key bought a moment ago.
  if ((codeRow && codeRow.note === "creem") || (!codeRow && creemConfigured(env))) {
    return await activateCreem(env, db, { rawCode, code, deviceId, deviceName, allowRebind, nowMs });
  }
  if (!isValidEmail(email)) throw new HttpError(400, "invalid_email");
  const eHash = await emailHash(env, email);
  const deviceHash = await sha256Hex(deviceId);
  if (!codeRow || codeRow.revoked_at != null || (codeRow.expires_at != null && codeRow.expires_at <= nowMs)) {
    throw new HttpError(400, "invalid_code");
  }
  // Permanent Afdian licenses must be first activated before redeem_by; once activated, the
  // same email+code can keep reactivating/rebinding on new devices after the window closes.
  if (codeRow.redeem_by != null && codeRow.redeem_by <= nowMs) {
    const everBound = await db
      .prepare("SELECT 1 AS bound FROM devices WHERE code_id = ? LIMIT 1")
      .bind(codeRow.id)
      .first();
    if (!everBound) throw new HttpError(400, "invalid_code");
  }
  if (codeRow.email_hash != null && codeRow.email_hash !== eHash) {
    throw new HttpError(403, "email_mismatch");
  }
  if (codeRow.email_hash == null) {
    const bound = await db
      .prepare("UPDATE activation_codes SET email_hash = ? WHERE id = ? AND email_hash IS NULL")
      .bind(eHash, codeRow.id)
      .run();
    if (Number(bound?.meta?.changes ?? 0) !== 1) {
      const fresh = await db
        .prepare("SELECT email_hash FROM activation_codes WHERE id = ?")
        .bind(codeRow.id)
        .first();
      if (!fresh || fresh.email_hash !== eHash) throw new HttpError(403, "email_mismatch");
    }
    codeRow.email_hash = eHash;
  }
  // Duration-based licenses (e.g. 14 days) start counting from the first activation, not issuance.
  if (codeRow.expires_at == null && codeRow.license_days != null && Number(codeRow.license_days) > 0) {
    const expiry = nowMs + Number(codeRow.license_days) * 86_400_000;
    await db
      .prepare("UPDATE activation_codes SET expires_at = ? WHERE id = ? AND expires_at IS NULL")
      .bind(expiry, codeRow.id)
      .run();
    codeRow.expires_at = expiry;
  }

  const maxDevices = Number(codeRow.max_devices || 1);
  async function revokeActiveDevices(activeDevices) {
    for (const old of activeDevices) {
      await db.prepare("UPDATE devices SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL").bind(nowMs, old.id).run();
      await db.prepare("UPDATE refresh_tokens SET revoked_at = ? WHERE device_id = ? AND revoked_at IS NULL").bind(nowMs, old.id).run();
    }
  }
  function assertRebindCooldown() {
    if (codeRow.last_rebind_at != null && nowMs - codeRow.last_rebind_at < REBIND_COOLDOWN_MS) {
      throw new HttpError(429, "rebind_cooldown", codeRow.last_rebind_at + REBIND_COOLDOWN_MS);
    }
  }
  // Taken before anything is changed, and by one request only: of two devices that ask at the same moment the other one finds the code just moved.
  async function claimRebind() {
    assertRebindCooldown();
    const claimed = await db
      .prepare(
        `UPDATE activation_codes SET last_rebind_at = ?, rebind_count = COALESCE(rebind_count, 0) + 1
          WHERE id = ? AND (last_rebind_at IS NULL OR last_rebind_at <= ?)`
      )
      .bind(nowMs, codeRow.id, nowMs - REBIND_COOLDOWN_MS)
      .run();
    if (Number(claimed?.meta?.changes ?? 0) !== 1) throw new HttpError(429, "rebind_cooldown", nowMs + REBIND_COOLDOWN_MS);
  }

  let device = await db
    .prepare("SELECT id, revoked_at FROM devices WHERE code_id = ? AND device_hash = ?")
    .bind(codeRow.id, deviceHash)
    .first();
  if (device) {
    if (device.revoked_at != null) {
      // A previously evicted device (e.g. device A after A -> B switch) can only come back by
      // explicit manual rebind on a single-device license, after the 24h cooldown. Silent recovery
      // (allowRebind:false) must never kick the currently active device.
      if (!allowRebind) throw new HttpError(403, "device_revoked");
      if (maxDevices !== 1) throw new HttpError(403, "device_revoked");
      await claimRebind();
      const active = await db
        .prepare("SELECT id FROM devices WHERE code_id = ? AND revoked_at IS NULL")
        .bind(codeRow.id)
        .all();
      await revokeActiveDevices(active?.results || []);
      await db
        .prepare("UPDATE devices SET revoked_at = NULL, last_seen_at = ?, device_name = ? WHERE id = ?")
        .bind(nowMs, deviceName, device.id)
        .run();
    } else {
      await db
        .prepare("UPDATE devices SET last_seen_at = ?, device_name = ? WHERE id = ?")
        .bind(nowMs, deviceName, device.id)
        .run();
    }
  } else {
    const active = await db
      .prepare("SELECT id FROM devices WHERE code_id = ? AND revoked_at IS NULL")
      .bind(codeRow.id)
      .all();
    const activeDevices = active?.results || [];
    if (activeDevices.length >= maxDevices) {
      if (!allowRebind) throw new HttpError(403, "device_revoked");
      if (maxDevices === 1 && activeDevices.length >= 1) {
        await claimRebind();
        await revokeActiveDevices(activeDevices);
      } else {
        throw new HttpError(403, "device_limit_reached");
      }
    }
    const newId = `dev_${crypto.randomUUID()}`;
    // Counted once more in the same statement: another device may have come in since
    const added = await db
      .prepare(
        `INSERT INTO devices (id, code_id, device_hash, device_name, bound_at, last_seen_at, revoked_at)
         SELECT ?, ?, ?, ?, ?, ?, NULL WHERE (SELECT COUNT(*) FROM devices WHERE code_id = ? AND revoked_at IS NULL) < ?`
      )
      .bind(newId, codeRow.id, deviceHash, deviceName, nowMs, nowMs, codeRow.id, maxDevices)
      .run();
    if (Number(added?.meta?.changes ?? 0) !== 1) throw new HttpError(403, "device_limit_reached");
    device = { id: newId };
  }

  const tokens = await issueTokens(env, db, { ...codeRow, plan: codeRow.plan || "pro" }, device.id, deviceHash, nowMs);
  return jsonResponse(tokens, 200);
}

const DAY_MS = 86_400_000;
/** What a trial lasts from the moment it is asked for. */
const TRIAL_DAYS = 3;
/** New trials from one network a day: many phones share the address of a mobile network, a script asks for more. */
const TRIALS_PER_NETWORK = 20;

/** The network a request comes from: an IPv4 address, or the /64 that one IPv6 customer has. */
export function networkOf(address) {
  const ip = String(address || "").trim().toLowerCase();
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(ip);
  if (mapped) return mapped[1];
  if (!ip.includes(":")) return ip;
  const [head, tail] = ip.split("::");
  const left = head ? head.split(":") : [];
  const right = tail ? tail.split(":") : [];
  const groups = tail === undefined ? left : [...left, ...Array(Math.max(0, 8 - left.length - right.length)).fill("0"), ...right];
  return groups.slice(0, 4).map((group) => group.replace(/^0+(?=.)/, "")).join(":");
}

/** Counts a new trial for its network. The address itself is not kept, only a keyed hash that changes every day. */
async function countTrial(request, env, db, nowMs) {
  const day = Math.floor(nowMs / DAY_MS);
  let row;
  try {
    const netHash = await hmacHex(env.AUTH_JWT_SECRET, `trial-net:v1:${day}:${networkOf(request.headers.get("CF-Connecting-IP"))}`);
    row = await db.prepare(
      `INSERT INTO trial_claims (day, net_hash, claims) VALUES (?, ?, 1)
       ON CONFLICT (day, net_hash) DO UPDATE SET claims = claims + 1 RETURNING claims`
    ).bind(day, netHash).first();
  } catch (error) {
    console.error("counting trials failed", error?.message || error);
    throw new HttpError(503, "trial_limit_unavailable");
  }
  if (Number(row?.claims) > TRIALS_PER_NETWORK) throw new HttpError(429, "trial_limit");
}

/**
 * One free Pro trial per device: a license like any other, that no code can redeem. Its three days start
 * when it is first asked for and asking again (also after the app was installed anew) never extends it.
 * Older clients still send `begin`; that field is ignored and `trialBegun` is always true.
 */
async function trial(request, env, nowMs = Date.now()) {
  const db = requireConfig(env);
  const body = await readJsonBody(request);
  const deviceId = String(body.deviceId || "").trim();
  const deviceName = String(body.deviceName || "").trim().slice(0, 80);
  if (!DEVICE_ID_RE.test(deviceId)) throw new HttpError(400, "invalid_device");
  const deviceHash = await sha256Hex(deviceId);
  const codeId = `trial_${deviceHash}`;
  const trialDeviceId = `dev_${codeId}`;
  const known = await db.prepare("SELECT 1 AS known FROM activation_codes WHERE id = ?").bind(codeId).first();
  if (!known) await countTrial(request, env, db, nowMs);
  await db.prepare(
    `INSERT OR IGNORE INTO activation_codes (id, code_hash, plan, max_devices, expires_at, license_days, note, created_at)
     VALUES (?, ?, 'pro', 1, ?, ?, 'trial', ?)`
  ).bind(codeId, `trial:${deviceHash}`, nowMs + TRIAL_DAYS * DAY_MS, TRIAL_DAYS, nowMs).run();
  await db.prepare(
    "INSERT OR IGNORE INTO devices (id, code_id, device_hash, device_name, bound_at, last_seen_at, revoked_at) VALUES (?, ?, ?, ?, ?, ?, NULL)"
  ).bind(trialDeviceId, codeId, deviceHash, deviceName, nowMs, nowMs).run();
  const row = await db.prepare("SELECT id, plan, expires_at, revoked_at, created_at FROM activation_codes WHERE id = ?").bind(codeId).first();
  if (!row || row.revoked_at != null || row.expires_at <= nowMs) throw new HttpError(403, "trial_used");
  const tokens = await issueTokens(env, db, row, trialDeviceId, deviceHash, nowMs);
  return jsonResponse({ ...tokens, trial: true, trialBegun: true }, 200);
}

async function guest(request, env, nowMs = Date.now()) {
  const secret = requireJwtSecret(env);
  const body = await readJsonBody(request);
  const deviceId = String(body.deviceId || "").trim();
  if (!DEVICE_ID_RE.test(deviceId)) throw new HttpError(400, "invalid_device");
  const deviceHash = await sha256Hex(deviceId);
  const nowSec = Math.floor(nowMs / 1000);
  const accessToken = await signAccessToken(
    {
      iss: JWT_ISSUER,
      sub: `guest_${deviceHash.slice(0, 24)}`,
      plan: "free",
      iat: nowSec,
      exp: nowSec + GUEST_TTL_SEC,
    },
    secret
  );
  return jsonResponse({ accessToken, accessExpiresAt: (nowSec + GUEST_TTL_SEC) * 1000, plan: "free" }, 200);
}

async function refresh(request, env, nowMs = Date.now()) {
  const db = requireConfig(env);
  const body = await readJsonBody(request);
  const refreshToken = String(body.refreshToken || "").trim();
  const deviceId = String(body.deviceId || "").trim();
  if (refreshToken.length < 20 || refreshToken.length > 256) throw new HttpError(401, "invalid_refresh");
  if (!DEVICE_ID_RE.test(deviceId)) throw new HttpError(401, "invalid_refresh");

  const tokenHash = await sha256Hex(refreshToken);
  const deviceHash = await sha256Hex(deviceId);
  const row = await db
    .prepare(
      `SELECT rt.token_hash, rt.revoked_at AS rt_revoked_at, rt.expires_at AS rt_expires_at,
              d.id AS device_id, d.device_hash, d.revoked_at AS device_revoked_at,
              c.id AS code_id, c.plan, c.expires_at AS code_expires_at, c.revoked_at AS code_revoked_at,
              c.note AS code_note, c.creem_checked_at
         FROM refresh_tokens rt
         JOIN devices d ON d.id = rt.device_id
         JOIN activation_codes c ON c.id = d.code_id
        WHERE rt.token_hash = ?`
    )
    .bind(tokenHash)
    .first();
  if (
    !row ||
    row.rt_revoked_at != null ||
    row.rt_expires_at <= nowMs ||
    row.device_revoked_at != null ||
    row.code_revoked_at != null ||
    (row.code_expires_at != null && row.code_expires_at <= nowMs) ||
    row.device_hash !== deviceHash
  ) {
    throw new HttpError(401, "invalid_refresh");
  }

  // Time to hear from Creem whether the key still holds: the app comes back at once with the key itself
  if (row.code_note === "creem" && creemConfigured(env) && nowMs - Number(row.creem_checked_at || 0) > CREEM_HOLDS_MS) {
    throw new HttpError(401, "invalid_refresh");
  }

  const codeRow = { id: row.code_id, plan: row.plan || "pro", expires_at: row.code_expires_at };
  const nextRefreshToken = randomToken(32);
  const refreshHash = await sha256Hex(nextRefreshToken);
  const accessToken = await issueAccessToken(env, codeRow, row.device_id, nowMs);
  const refreshExpiresAt = codeRow.expires_at != null
    ? Math.min(nowMs + REFRESH_TTL_SEC * 1000, Number(codeRow.expires_at))
    : nowMs + REFRESH_TTL_SEC * 1000;
  const tokens = {
    accessToken,
    refreshToken: nextRefreshToken,
    accessExpiresAt: nowMs + ACCESS_TTL_SEC * 1000,
    plan: codeRow.plan || "pro",
    licenseExpiresAt: codeRow.expires_at ?? null,
  };
  const statements = [
    db.prepare("UPDATE refresh_tokens SET revoked_at = ? WHERE token_hash = ? AND revoked_at IS NULL")
      .bind(nowMs, tokenHash),
    db.prepare(
      "INSERT INTO refresh_tokens (token_hash, device_id, created_at, expires_at, revoked_at) VALUES (?, ?, ?, ?, NULL)"
    ).bind(refreshHash, row.device_id, nowMs, refreshExpiresAt),
    db.prepare("UPDATE devices SET last_seen_at = ? WHERE id = ?").bind(nowMs, row.device_id),
  ];
  if (typeof db.batch === "function") {
    // Atomic rotation: either the old token is revoked and the new one stored, or neither changes.
    const done = await db.batch(statements);
    // Somebody else has just used the same token: only one of the two may live on
    if (Number(done?.[0]?.meta?.changes ?? 0) !== 1) {
      await db.prepare("UPDATE refresh_tokens SET revoked_at = ? WHERE token_hash = ?").bind(nowMs, refreshHash).run();
      throw new HttpError(401, "invalid_refresh");
    }
  } else {
    for (const statement of statements) await statement.run();
  }
  return jsonResponse(tokens, 200);
}

/** How long a used refresh token is kept: long enough to look into a complaint. */
const SPENT_TOKEN_KEEP_MS = 7 * 24 * 60 * 60 * 1000;

/** Every half hour of use leaves a spent refresh token behind; those and the expired ones are of no use to anyone. */
export async function deleteSpentTokens(env, nowMs = Date.now()) {
  if (!env.AUTH_DB) return { skipped: "auth_not_configured" };
  const result = await env.AUTH_DB
    .prepare("DELETE FROM refresh_tokens WHERE (revoked_at IS NOT NULL AND revoked_at < ?) OR expires_at < ?")
    .bind(nowMs - SPENT_TOKEN_KEEP_MS, nowMs - SPENT_TOKEN_KEEP_MS)
    .run();
  await env.AUTH_DB.prepare("DELETE FROM trial_claims WHERE day < ?").bind(Math.floor(nowMs / DAY_MS) - 1).run();
  return { deleted: Number(result?.meta?.changes ?? 0) };
}

export async function handleAuthRequest(request, env) {
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, "") || "/";

  if (path === "/auth/health") {
    if (request.method !== "GET" && request.method !== "HEAD") {
      return jsonResponse({ error: "method_not_allowed" }, 405, { Allow: "GET, HEAD" });
    }
    return jsonResponse({ ok: true, service: "synoptic-auth" });
  }

  if (path === "/auth/activate" || path === "/auth/refresh" || path === "/auth/guest" || path === "/auth/trial") {
    if (request.method !== "POST") {
      return jsonResponse({ error: "method_not_allowed" }, 405, { Allow: "POST" });
    }
    try {
      if (path === "/auth/guest") return await guest(request, env);
      if (path === "/auth/trial") return await trial(request, env);
      return path === "/auth/activate"
        ? await activate(request, env)
        : await refresh(request, env);
    } catch (error) {
      if (error instanceof HttpError) {
        const body = { error: error.error };
        if (error.extra !== undefined) body.nextRebindAt = error.extra;
        return jsonResponse(body, error.status);
      }
      console.error("auth service error", error);
      return jsonResponse({ error: "server_error" }, 500);
    }
  }

  return jsonResponse({ error: "not_found" }, 404);
}
