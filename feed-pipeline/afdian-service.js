// Afdian (爱发电) order fulfillment for SynopticWallpaper direct-distribution Pro licenses.
//
// Routes (served by the same Worker as /v1, /v2 and /auth):
//   GET  /afdian/health
//   POST /afdian/webhook   <- configured in https://afdian.com/dashboard/dev
//
// Flow: paid order webhook (RSA-SHA256 signed) -> verify + extract buyer email from order
// custom info / remark -> derive a deterministic per-order activation code from
// HMAC-SHA256(AUTH_CODE_SECRET, "synoptic-code:v1:" + email + ":" + order_id) -> pre-bind the
// email hash in activation_codes (an order without an email gets a code that the first activation binds) -> send the code to the buyer via Afdian private message
// (send-msg API). A scheduled reconciliation pass polls query-order for dropped webhooks and
// retries failed private-message delivery. No plaintext email or activation code is stored in D1.

import {
  emailHash,
  isValidEmail,
  normalizeActivationCode,
  normalizeEmail,
  sha256Hex,
} from "./auth-service.js";
import { signedDownloadUrl } from "./download-service.js";

const AFDIAN_API_BASE = "https://afdian.com/api/open";
const MAX_WEBHOOK_BYTES = 64 * 1024;
const AFDIAN_TIMEOUT_MS = 15_000;
const CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const EMAIL_PATTERN = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i;

// Published Afdian webhook verification key (2025-07). Override with AFDIAN_WEBHOOK_PUBLIC_KEY
// if Afdian rotates it.
const DEFAULT_WEBHOOK_PUBLIC_KEY = `-----BEGIN PUBLIC KEY-----
MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAwwdaCg1Bt+UKZKs0R54y
lYnuANma49IpgoOwNmk3a0rhg/PQuhUJ0EOZSowIC44l0K3+fqGns3Ygi4AfmEfS
4EKbdk1ahSxu7Zkp2rHMt+R9GarQFQkwSS/5x1dYiHNVMiR8oIXDgjmvxuNes2Cr
8fw9dEF0xNBKdkKgG2qAawcN1nZrdyaKWtPVT9m2Hl0ddOO9thZmVLFOb9NVzgYf
jEgI+KWX6aY19Ka/ghv/L4t1IXmz9pctablN5S0CRWpJW3Cn0k6zSXgjVdKm4uN7
jRlgSRaf/Ind46vMCm3N2sgwxu/g3bnooW+db0iLo13zzuvyn727Q3UDQ0MmZcEW
MQIDAQAB
-----END PUBLIC KEY-----`;

const encoder = new TextEncoder();

class AfdianError extends Error {
  constructor(code, status = 500) {
    super(code);
    this.code = code;
    this.status = status;
  }
}

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

function bytesToHex(bytes) {
  return Array.from(bytes).map((b) => b.toString(16).padStart(2, "0")).join("");
}

function base64ToBytes(value) {
  const binary = atob(String(value || "").replace(/\s+/g, ""));
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

function pemToBytes(pem) {
  const body = String(pem || "")
    .replace(/-----BEGIN [^-]+-----/g, "")
    .replace(/-----END [^-]+-----/g, "")
    .replace(/\s+/g, "");
  if (!body) throw new Error("empty_pem");
  return base64ToBytes(body);
}

// --- MD5 (only needed for Afdian's OpenAPI signature; WebCrypto has no MD5) ----------------

const MD5_SHIFTS = [
  7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22,
  5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20,
  4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23,
  6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21,
];
const MD5_K = (() => {
  const table = new Uint32Array(64);
  for (let i = 0; i < 64; i++) {
    table[i] = Math.floor(Math.abs(Math.sin(i + 1)) * 0x100000000) >>> 0;
  }
  return table;
})();

export function md5Hex(input) {
  const bytes = encoder.encode(String(input ?? ""));
  const bitLength = bytes.length * 8;
  const paddedLength = (((bytes.length + 8) >> 6) + 1) << 6;
  const msg = new Uint8Array(paddedLength);
  msg.set(bytes);
  msg[bytes.length] = 0x80;
  const lengthLow = bitLength >>> 0;
  const lengthHigh = Math.floor(bitLength / 0x100000000) >>> 0;
  msg[paddedLength - 8] = lengthLow & 0xff;
  msg[paddedLength - 7] = (lengthLow >>> 8) & 0xff;
  msg[paddedLength - 6] = (lengthLow >>> 16) & 0xff;
  msg[paddedLength - 5] = (lengthLow >>> 24) & 0xff;
  msg[paddedLength - 4] = lengthHigh & 0xff;
  msg[paddedLength - 3] = (lengthHigh >>> 8) & 0xff;
  msg[paddedLength - 2] = (lengthHigh >>> 16) & 0xff;
  msg[paddedLength - 1] = (lengthHigh >>> 24) & 0xff;

  let a0 = 0x67452301;
  let b0 = 0xefcdab89;
  let c0 = 0x98badcfe;
  let d0 = 0x10325476;
  const words = new Uint32Array(16);
  for (let offset = 0; offset < paddedLength; offset += 64) {
    for (let i = 0; i < 16; i++) {
      const p = offset + i * 4;
      words[i] = (msg[p] | (msg[p + 1] << 8) | (msg[p + 2] << 16) | (msg[p + 3] << 24)) >>> 0;
    }
    let A = a0;
    let B = b0;
    let C = c0;
    let D = d0;
    for (let i = 0; i < 64; i++) {
      let F;
      let g;
      if (i < 16) {
        F = (B & C) | (~B & D);
        g = i;
      } else if (i < 32) {
        F = (D & B) | (~D & C);
        g = (5 * i + 1) % 16;
      } else if (i < 48) {
        F = B ^ C ^ D;
        g = (3 * i + 5) % 16;
      } else {
        F = C ^ (B | ~D);
        g = (7 * i) % 16;
      }
      const sum = (A + F + MD5_K[i] + words[g]) >>> 0;
      const shift = MD5_SHIFTS[i];
      const mixed = ((sum << shift) | (sum >>> (32 - shift))) >>> 0;
      const nextB = (B + mixed) >>> 0;
      A = D;
      D = C;
      C = B;
      B = nextB;
    }
    a0 = (a0 + A) >>> 0;
    b0 = (b0 + B) >>> 0;
    c0 = (c0 + C) >>> 0;
    d0 = (d0 + D) >>> 0;
  }
  const out = new Uint8Array(16);
  const view = new DataView(out.buffer);
  view.setUint32(0, a0, true);
  view.setUint32(4, b0, true);
  view.setUint32(8, c0, true);
  view.setUint32(12, d0, true);
  return bytesToHex(out);
}

// --- Activation code derivation ------------------------------------------------------------

function base32Encode(bytes, chars) {
  let out = "";
  let bits = 0;
  let value = 0;
  for (let i = 0; i < bytes.length && out.length < chars; i++) {
    value = (value << 8) | bytes[i];
    bits += 8;
    while (bits >= 5 && out.length < chars) {
      bits -= 5;
      out += CODE_ALPHABET[(value >>> bits) & 31];
    }
  }
  return out;
}

function requireCodeSecret(env) {
  const secret = String(env.AUTH_CODE_SECRET || env.AUTH_JWT_SECRET || "").trim();
  if (!secret) throw new AfdianError("code_secret_not_configured", 503);
  return secret;
}

/**
 * Deterministic activation code for one (email, order) pair: 80 bits of HMAC-SHA256 output,
 * Base32-encoded as SW-XXXX-XXXX-XXXX-XXXX (same alphabet/format as auth-codes.py).
 * Without an [email] (null) it is the code of an order that did not come with one.
 */
export async function deriveActivationCode(env, email, orderId) {
  const secret = requireCodeSecret(env);
  const normalizedEmail = normalizeEmail(email);
  const order = String(orderId || "").trim();
  if ((email != null && !isValidEmail(normalizedEmail)) || !order) throw new AfdianError("invalid_code_input", 400);
  const holder = email == null ? "no-email" : normalizedEmail;
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const digest = new Uint8Array(
    await crypto.subtle.sign("HMAC", key, encoder.encode(`synoptic-code:v1:${holder}:${order}`))
  );
  const raw = base32Encode(digest, 16);
  return `SW-${raw.slice(0, 4)}-${raw.slice(4, 8)}-${raw.slice(8, 12)}-${raw.slice(12, 16)}`;
}

// --- Afdian OpenAPI client ----------------------------------------------------------------

export function afdianSign(token, userId, paramsJson, ts) {
  return md5Hex(`${token}params${paramsJson}ts${ts}user_id${userId}`);
}

export async function afdianApi(env, endpoint, params = {}, opts = {}) {
  const userId = String(env.AFDIAN_USER_ID || "").trim();
  const token = String(env.AFDIAN_TOKEN || "").trim();
  if (!userId || !token) throw new AfdianError("afdian_not_configured", 503);
  const fetchImpl = opts.fetchImpl || fetch;
  const nowSec = opts.nowSec ?? Math.floor(Date.now() / 1000);
  const paramsJson = JSON.stringify(params ?? {});
  const sign = afdianSign(token, userId, paramsJson, nowSec);
  let response;
  try {
    response = await fetchImpl(`${AFDIAN_API_BASE}/${endpoint}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ user_id: userId, params: paramsJson, ts: nowSec, sign }),
      signal: AbortSignal.timeout(AFDIAN_TIMEOUT_MS),
    });
  } catch (error) {
    throw new AfdianError(`afdian_network_error:${error?.message || error}`, 502);
  }
  let payload;
  try {
    payload = await response.json();
  } catch {
    throw new AfdianError(`afdian_invalid_response:${response.status}`, 502);
  }
  if (!response.ok || Number(payload?.ec) !== 200) {
    const message = String(payload?.em || `http_${response.status}`).slice(0, 160);
    throw new AfdianError(`afdian_api_error:${payload?.ec ?? response.status}:${message}`, 502);
  }
  return payload.data ?? {};
}

export async function sendAfdianMessage(env, recipient, content, opts = {}) {
  return afdianApi(env, "send-msg", { recipient: String(recipient || ""), content: String(content || "") }, opts);
}

// --- Buyer email extraction & webhook signature --------------------------------------------

function collectEmailCandidate(value, depth = 0) {
  if (value == null || depth > 4) return null;
  if (typeof value === "string") {
    const match = value.match(EMAIL_PATTERN);
    if (!match) return null;
    const email = normalizeEmail(match[0]);
    return isValidEmail(email) ? email : null;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = collectEmailCandidate(item, depth + 1);
      if (found) return found;
    }
    return null;
  }
  if (typeof value === "object") {
    for (const key of Object.keys(value)) {
      const found = collectEmailCandidate(value[key], depth + 1);
      if (found) return found;
    }
  }
  return null;
}

/** Extract the buyer-provided activation email from an Afdian order object. */
export function extractBuyerEmail(order) {
  if (!order || typeof order !== "object") return null;
  const priorityKeys = [
    "email",
    "buyer_email",
    "custom_info",
    "custom_order_info",
    "order_custom_info",
    "remark",
    "custom_order_id",
    "note",
    "message",
  ];
  for (const key of priorityKeys) {
    if (order[key] != null) {
      const found = collectEmailCandidate(order[key]);
      if (found) return found;
    }
  }
  // Afdian sometimes exposes custom collection fields under new keys; scan remaining fields
  // except the ones known to be buyer/order identifiers or product names.
  const excluded = new Set([
    "out_trade_no", "user_id", "user_private_id", "plan_id", "sku_id", "title",
    "address_person", "address_phone", "address_address", "redeem_id", ...priorityKeys,
  ]);
  for (const key of Object.keys(order)) {
    if (excluded.has(key)) continue;
    const value = key === "sku_detail" && Array.isArray(order[key])
      ? order[key].map((item) => (item && typeof item === "object" ? { ...item, name: undefined, pic: undefined, sku_id: undefined } : item))
      : order[key];
    const found = collectEmailCandidate(value);
    if (found) return found;
  }
  return null;
}

export async function verifyAfdianWebhookSignature(env, payload) {
  const data = payload?.data;
  const order = data?.order;
  const sign = typeof data?.sign === "string" ? data.sign.trim() : "";
  if (!order || !sign) return false;
  const signString = `${order.out_trade_no || ""}${order.user_id || ""}${order.plan_id || ""}${order.total_amount || ""}`;
  const publicKeyPem = String(env.AFDIAN_WEBHOOK_PUBLIC_KEY || DEFAULT_WEBHOOK_PUBLIC_KEY);
  try {
    const key = await crypto.subtle.importKey(
      "spki",
      pemToBytes(publicKeyPem),
      { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
      false,
      ["verify"]
    );
    return await crypto.subtle.verify(
      "RSASSA-PKCS1-v1_5",
      key,
      base64ToBytes(sign),
      encoder.encode(signString)
    );
  } catch {
    return false;
  }
}

// --- Order fulfillment ---------------------------------------------------------------------

function redeemWindowDays(env) {
  const raw = env.AFDIAN_REDEEM_DAYS;
  if (raw === undefined || raw === null || raw === "") return 14;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0) return 14;
  return Math.floor(parsed);
}

function firstSkuId(order) {
  const first = Array.isArray(order?.sku_detail) ? order.sku_detail[0] : null;
  return first && first.sku_id ? String(first.sku_id) : null;
}

/** Whether the order is for a product that comes with a code: known by the product or by its variant, as not every order names both. */
function matchesAllowlist(env, order) {
  const ids = (list) => String(list || "").split(",").map((v) => v.trim()).filter(Boolean);
  const plans = ids(env.AFDIAN_ALLOWED_PLAN_IDS);
  const skus = ids(env.AFDIAN_ALLOWED_SKU_IDS);
  if (!plans.length && !skus.length) return true;
  if (plans.includes(String(order.plan_id || ""))) return true;
  return (Array.isArray(order.sku_detail) ? order.sku_detail : []).some((item) => skus.includes(String(item?.sku_id || "")));
}

function formatAfdianMessage(code, order, redeemDays, links, hasEmail = true) {
  const lines = [
    "【天气星球 · 完整版】",
    `激活码：${code}`,
    "授权有效期：激活后长期有效",
  ];
  if (redeemDays > 0) lines.push(`请于发码起 ${redeemDays} 天内完成首次激活`);
  lines.push(
    "激活方式：手机在 App 的“通用”页点“完整版”，Mac 在菜单栏图标里点“完整版”，选“我有激活码”，"
      + (hasEmail ? "填写下单时填写的邮箱和此激活码。" : "填写你常用的邮箱和此激活码。订单里没有找到邮箱，首次激活时填写的邮箱会与激活码绑定，请记住它。"),
    "一码用于一台设备；换设备时，在新设备上用同一邮箱和激活码再激活一次。",
    `订单号：${order.out_trade_no}`
  );
  if (links?.phone) lines.push(`安卓版下载：${links.phone}`);
  if (links?.mac) lines.push(`Mac 版下载（苹果芯片）：${links.mac}`);
  return lines.join("\n");
}

async function upsertOrderRecord(db, record) {
  await db
    .prepare(
      `INSERT INTO afdian_orders
         (out_trade_no, user_id, plan_id, product_type, sku_id, status, code_id, email_hash, error, attempts, created_at, updated_at, message_sent_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)
       ON CONFLICT(out_trade_no) DO UPDATE SET
         user_id = excluded.user_id,
         plan_id = excluded.plan_id,
         product_type = excluded.product_type,
         sku_id = excluded.sku_id,
         status = excluded.status,
         code_id = COALESCE(excluded.code_id, afdian_orders.code_id),
         email_hash = COALESCE(excluded.email_hash, afdian_orders.email_hash),
         error = excluded.error,
         attempts = afdian_orders.attempts + 1,
         updated_at = excluded.updated_at,
         message_sent_at = COALESCE(excluded.message_sent_at, afdian_orders.message_sent_at)`
    )
    .bind(
      record.out_trade_no,
      record.user_id ?? null,
      record.plan_id ?? null,
      record.product_type ?? null,
      record.sku_id ?? null,
      record.status,
      record.code_id ?? null,
      record.email_hash ?? null,
      record.error ?? null,
      record.created_at,
      record.updated_at,
      record.message_sent_at ?? null
    )
    .run();
}

export async function lookupAfdianOrder(env, outTradeNo, opts = {}) {
  const data = await afdianApi(env, "query-order", { out_trade_no: String(outTradeNo) }, opts);
  const list = Array.isArray(data?.list) ? data.list : [];
  return list.find((item) => String(item?.out_trade_no || "") === String(outTradeNo)) || null;
}

const AFDIAN_SAMPLE_TEST_ORDER = {
  out_trade_no: "202106232138371083454010626",
  user_id: "adf397fe8374811eaacee52540025c377",
};

/**
 * Fulfill one paid Afdian order. Returns a small status object (including the code for tests;
 * HTTP routes never return it). Idempotent by out_trade_no.
 */
export async function processAfdianOrder(order, env, opts = {}) {
  const db = env.AUTH_DB;
  if (!db) throw new AfdianError("auth_not_configured", 503);
  const nowMs = opts.nowMs ?? Date.now();
  const outTradeNo = String(order?.out_trade_no || "").trim();
  const userId = String(order?.user_id || "").trim();
  if (!outTradeNo || !userId) throw new AfdianError("invalid_order", 400);

  const baseRecord = {
    out_trade_no: outTradeNo,
    user_id: userId,
    plan_id: order.plan_id ? String(order.plan_id) : null,
    product_type: order.product_type != null ? Number(order.product_type) : null,
    sku_id: firstSkuId(order),
    created_at: nowMs,
    updated_at: nowMs,
  };

  if (Number(order.status) !== 2) {
    return { status: "ignored", reason: "not_paid" };
  }
  if (order.product_type != null && Number(order.product_type) !== 1) {
    return { status: "ignored", reason: "not_product" };
  }
  if (!matchesAllowlist(env, order)) {
    // Another product of the shop, or a list that is out of date: record it so reconciliation does not keep retrying,
    // and leave the log to tell which product it was.
    console.log("afdian order for another product", outTradeNo, baseRecord.plan_id || "", baseRecord.sku_id || "");
    await upsertOrderRecord(db, { ...baseRecord, status: "ignored", error: "not_allowed" });
    return { status: "ignored", reason: "not_allowed" };
  }

  if (!String(env.AUTH_JWT_SECRET || "").trim()) throw new AfdianError("auth_not_configured", 503);

  const priorOrder = await db
    .prepare("SELECT status, message_sent_at FROM afdian_orders WHERE out_trade_no = ?")
    .bind(outTradeNo)
    .first();
  if (priorOrder?.status === "fulfilled" || priorOrder?.message_sent_at != null) {
    return { status: "fulfilled", duplicate: true };
  }

  // An order without a usable email is paid for all the same: its code is bound to the email that is
  // entered at the first activation. The code of such an order may have been stored before the email came to light.
  const email = extractBuyerEmail(order);
  const candidates = [];
  for (const holder of email ? [email, null] : [null]) {
    const text = await deriveActivationCode(env, holder, outTradeNo);
    candidates.push({
      email: holder,
      code: text,
      codeHash: await sha256Hex(normalizeActivationCode(text)),
      eHash: holder ? await emailHash(env, holder) : null,
    });
  }
  const redeemDays = redeemWindowDays(env);
  // Afdian licenses are permanent after activation; the code must be first activated within
  // redeemDays of issuance (payment), matching the product rule.
  const redeemBy = redeemDays > 0 ? nowMs + redeemDays * 86_400_000 : null;
  const codeId = `code_afdian_${outTradeNo.replace(/[^A-Za-z0-9_]/g, "_").slice(0, 80)}`;

  // Idempotency: activation_codes.order_id has a partial unique index.
  const existing = await db
    .prepare("SELECT id, code_hash, email_hash, expires_at, license_days, redeem_by, revoked_at FROM activation_codes WHERE order_id = ?")
    .bind(outTradeNo)
    .first();
  let codeRow = existing;
  if (!codeRow) {
    await db
      .prepare(
        `INSERT INTO activation_codes
           (id, code_hash, plan, max_devices, expires_at, license_days, redeem_by, revoked_at, email_hash, last_rebind_at, rebind_count, note, created_at, order_id)
         VALUES (?, ?, 'pro', 1, NULL, NULL, ?, NULL, ?, NULL, 0, ?, ?, ?)
         ON CONFLICT DO NOTHING`
      )
      .bind(codeId, candidates[0].codeHash, redeemBy, candidates[0].eHash, `afdian:${outTradeNo}`, nowMs, outTradeNo)
      .run();
    codeRow = await db
      .prepare("SELECT id, code_hash, email_hash, expires_at, license_days, redeem_by, revoked_at FROM activation_codes WHERE order_id = ?")
      .bind(outTradeNo)
      .first();
  }
  if (!codeRow) throw new AfdianError("code_insert_failed", 500);
  const issued = candidates.find((c) => c.codeHash === codeRow.code_hash);
  if (!issued || (issued.eHash && codeRow.email_hash !== issued.eHash)) {
    console.error("afdian order needs review: code conflict", outTradeNo);
    await upsertOrderRecord(db, {
      ...baseRecord, status: "needs_review", code_id: codeRow.id, email_hash: candidates[0].eHash, error: "order_code_conflict",
    });
    return { status: "needs_review", reason: "order_code_conflict" };
  }
  const { code, eHash } = issued;
  if (codeRow.revoked_at != null) {
    await upsertOrderRecord(db, {
      ...baseRecord, status: "revoked", code_id: codeRow.id, email_hash: eHash, error: "code_revoked",
    });
    return { status: "revoked", code_id: codeRow.id };
  }

  if (opts.sendMessage === false) {
    await upsertOrderRecord(db, {
      ...baseRecord, status: "issued", code_id: codeRow.id, email_hash: eHash, error: null,
    });
    return { status: "issued", code_id: codeRow.id, code };
  }

  const fetchImpl = opts.fetchImpl || fetch;
  const nowSec = Math.floor(nowMs / 1000);
  const links = { phone: await signedDownloadUrl(env, outTradeNo), mac: await signedDownloadUrl(env, outTradeNo, "mac") };
  try {
    await sendAfdianMessage(env, userId, formatAfdianMessage(code, order, redeemDays, links, Boolean(eHash)), { fetchImpl, nowSec });
  } catch (error) {
    const message = String(error?.message || error).slice(0, 200);
    await upsertOrderRecord(db, {
      ...baseRecord,
      status: "send_failed",
      code_id: codeRow.id,
      email_hash: eHash,
      error: message,
      updated_at: Math.max(nowMs, (opts.nowMs ?? nowMs)),
    });
    return { status: "send_failed", code_id: codeRow.id, retryable: true, error: message };
  }

  await upsertOrderRecord(db, {
    ...baseRecord,
    status: "fulfilled",
    code_id: codeRow.id,
    email_hash: eHash,
    error: eHash ? null : "email_missing_bound_on_activation",
    updated_at: nowMs,
    message_sent_at: nowMs,
  });
  return { status: "fulfilled", code_id: codeRow.id, code };
}

export async function reconcileAfdianOrders(env, opts = {}) {
  if (!env.AUTH_DB || !String(env.AFDIAN_USER_ID || "").trim() || !String(env.AFDIAN_TOKEN || "").trim()) {
    return { skipped: "afdian_not_configured", processed: 0, failed: 0 };
  }
  const fetchImpl = opts.fetchImpl || fetch;
  const nowMs = opts.nowMs ?? Date.now();
  const nowSec = Math.floor(nowMs / 1000);
  const maxPages = Math.max(1, Math.min(10, Number(env.AFDIAN_RECONCILE_PAGES || 2)));
  const maxPerRun = Math.max(1, Math.min(100, Number(env.AFDIAN_RECONCILE_LIMIT || 20)));
  let processed = 0;
  let failed = 0;
  for (let page = 1; page <= maxPages; page++) {
    const data = await afdianApi(env, "query-order", { page, per_page: 100 }, { fetchImpl, nowSec });
    const list = Array.isArray(data?.list) ? data.list : [];
    for (const order of list) {
      if (processed >= maxPerRun) break;
      if (Number(order?.status) !== 2) continue;
      if (order.product_type != null && Number(order.product_type) !== 1) continue;
      const outTradeNo = String(order.out_trade_no || "").trim();
      if (!outTradeNo) continue;
      const existing = await env.AUTH_DB
        .prepare("SELECT status, error, message_sent_at FROM afdian_orders WHERE out_trade_no = ?")
        .bind(outTradeNo)
        .first();
      if (existing?.status === "fulfilled" || existing?.message_sent_at != null) continue;
      if (!matchesAllowlist(env, order)) {
        // Keep a trace without spending the per-run allowance on other products
        if (!existing) {
          await upsertOrderRecord(env.AUTH_DB, {
            out_trade_no: outTradeNo,
            user_id: String(order.user_id || "").trim() || null,
            plan_id: order.plan_id ? String(order.plan_id) : null,
            product_type: order.product_type != null ? Number(order.product_type) : null,
            sku_id: firstSkuId(order),
            status: "ignored",
            error: "not_allowed",
            created_at: nowMs,
            updated_at: nowMs,
          });
        }
        continue;
      }
      // Orders set aside for want of an email by earlier versions are delivered now
      if ((existing?.status === "needs_review" && existing.error !== "email_missing") || existing?.status === "ignored" || existing?.status === "revoked") continue;
      processed++;
      try {
        const result = await processAfdianOrder(order, env, { nowMs, fetchImpl });
        if (result.status === "send_failed") failed++;
        else if (result.status === "needs_review") failed++;
      } catch (error) {
        failed++;
        console.error("afdian reconcile order failed", outTradeNo, error?.message || error);
      }
    }
    if (page >= Number(data?.total_page || 1)) break;
  }
  return { processed, failed };
}

async function readRequestBody(request) {
  const declared = Number(request.headers.get("content-length") || 0);
  if (declared > MAX_WEBHOOK_BYTES) throw new AfdianError("body_too_large", 413);
  const text = await request.text();
  if (encoder.encode(text).length > MAX_WEBHOOK_BYTES) throw new AfdianError("body_too_large", 413);
  return text;
}

export async function handleAfdianRequest(request, env) {
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, "") || "/";

  if (path === "/afdian/health") {
    if (request.method !== "GET" && request.method !== "HEAD") {
      return jsonResponse({ error: "method_not_allowed" }, 405);
    }
    return jsonResponse({
      ok: true,
      service: "synoptic-afdian",
      configured: Boolean(
        env.AUTH_DB && String(env.AUTH_JWT_SECRET || "").trim() &&
        String(env.AFDIAN_USER_ID || "").trim() && String(env.AFDIAN_TOKEN || "").trim()
      ),
    });
  }

  if (path !== "/afdian/webhook") return jsonResponse({ error: "not_found" }, 404);
  if (request.method !== "POST") {
    return jsonResponse({ error: "method_not_allowed" }, 405);
  }
  let payload;
  try {
    payload = JSON.parse(await readRequestBody(request));
  } catch (error) {
    if (error instanceof AfdianError) return jsonResponse({ ec: error.status, em: error.code }, error.status);
    return jsonResponse({ ec: 400, em: "invalid_json" }, 400);
  }
  const type = payload?.data?.type;
  const payloadOrder = payload?.data?.order;
  if (type !== "order" || !payloadOrder) {
    // Afdian's dashboard "发送测试" button may post the documented sample order; acknowledge
    // without issuing anything so the connection test succeeds.
    return jsonResponse({ ec: 200, em: "" }, 200);
  }
  if (
    String(payloadOrder.out_trade_no || "") === AFDIAN_SAMPLE_TEST_ORDER.out_trade_no &&
    String(payloadOrder.user_id || "") === AFDIAN_SAMPLE_TEST_ORDER.user_id
  ) {
    return jsonResponse({ ec: 200, em: "" }, 200);
  }

  // Nothing is asked of the shop that cannot be a number of its orders
  if (!/^[0-9A-Za-z_-]{6,64}$/.test(String(payloadOrder.out_trade_no || ""))) return jsonResponse({ ec: 400, em: "invalid_order" }, 400);

  const signatureValid = await verifyAfdianWebhookSignature(env, payload);
  let order = payloadOrder;
  // The webhook signature only covers out_trade_no/user_id/plan_id/total_amount; re-fetch the
  // authoritative order via the signed OpenAPI when credentials are available. When Afdian
  // omits the webhook signature (older payloads / dashboard tests), the API lookup is required
  // so an unsigned forged POST can never mint a code.
  if (String(env.AFDIAN_USER_ID || "").trim() && String(env.AFDIAN_TOKEN || "").trim()) {
    try {
      const authoritative = await lookupAfdianOrder(env, payloadOrder.out_trade_no || "");
      if (authoritative) {
        order = authoritative;
      } else if (!signatureValid) {
        return jsonResponse({ ec: 401, em: "invalid_signature" }, 401);
      }
    } catch (error) {
      if (!signatureValid) {
        const status = error instanceof AfdianError ? error.status : 502;
        return jsonResponse({ ec: status, em: "order_verification_failed" }, status);
      }
      // Signed webhook + temporary API outage: fall back to the signed payload.
    }
  } else if (!signatureValid) {
    return jsonResponse({ ec: 401, em: "invalid_signature" }, 401);
  }

  try {
    const result = await processAfdianOrder(order, env);
    if (result.status === "send_failed") {
      // Afdian retries non-200 responses; the order is stored as send_failed so the
      // scheduled reconciliation pass also retries private-message delivery.
      return jsonResponse({ ec: 500, em: "delivery_pending" }, 500);
    }
    return jsonResponse({ ec: 200, em: "" }, 200);
  } catch (error) {
    console.error("afdian webhook failed", order?.out_trade_no || "", error?.message || error);
    const status = error instanceof AfdianError ? error.status : 500;
    return jsonResponse({ ec: status, em: error instanceof AfdianError ? error.code : "server_error" }, status);
  }
}
