// Signed direct-APK download endpoint for SynopticWallpaper Afdian orders.
//
// GET/HEAD /download/direct?o=<out_trade_no>&t=<token>
// - token = first 32 hex chars of HMAC-SHA256(DOWNLOAD_SECRET || AUTH_CODE_SECRET || AUTH_JWT_SECRET,
//   "download:v1:" + out_trade_no)
// - the order must exist in activation_codes (issued by Afdian fulfillment) and not be revoked
// - serves DOWNLOAD_BUCKET object `synopticwallpaper-direct.apk`; overwrite that object when a new
//   direct APK is released so all existing buyer links keep working.

import { hmacHex, verifyAccessToken } from "./auth-service.js";

export const DIRECT_APK_KEY = "synopticwallpaper-direct.apk";
export const DIRECT_APK_FILENAME = "SynopticWallpaper-direct.apk";
export const DIRECT_UPDATE_MANIFEST_KEY = "latest.json";
const TOKEN_CONTEXT = "download:v1:";
const TOKEN_HEX_LEN = 32;

class DownloadError extends Error {
  constructor(status, code) {
    super(code);
    this.status = status;
    this.code = code;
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

function downloadSecret(env) {
  return String(env.DOWNLOAD_SECRET || env.AUTH_CODE_SECRET || env.AUTH_JWT_SECRET || "").trim();
}

async function downloadToken(env, orderId) {
  const secret = downloadSecret(env);
  if (!secret) throw new DownloadError(503, "download_not_configured");
  return (await hmacHex(secret, `${TOKEN_CONTEXT}${orderId}`)).slice(0, TOKEN_HEX_LEN);
}

export async function signedDownloadUrl(env, orderId) {
  const order = String(orderId || "").trim();
  const token = await downloadToken(env, order);
  const base = String(env.DOWNLOAD_BASE_URL || "https://api.synoptic.pathos.page").replace(/\/+$/, "");
  return `${base}/download/direct?o=${encodeURIComponent(order)}&t=${token}`;
}

function constantTimeStringEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export async function verifyDownloadToken(env, orderId, token) {
  if (!orderId || typeof token !== "string") return false;
  let expected;
  try {
    expected = await downloadToken(env, orderId);
  } catch {
    return false;
  }
  return constantTimeStringEqual(String(token).toLowerCase(), expected);
}

async function hasValidAppJwt(request, env) {
  const authorization = (request.headers.get("Authorization") || "").trim();
  if (!/^Bearer\s+/i.test(authorization)) return false;
  const token = authorization.replace(/^Bearer\s+/i, "").trim();
  const secret = String(env.AUTH_JWT_SECRET || "").trim();
  if (!secret) return false;
  return Boolean(await verifyAccessToken(token, secret));
}

function apkHeaders(obj, size) {
  const headers = new Headers();
  headers.set("Content-Type", "application/vnd.android.package-archive");
  headers.set("Content-Disposition", `attachment; filename="${DIRECT_APK_FILENAME}"`);
  headers.set("Cache-Control", "private, no-store");
  headers.set("X-Content-Type-Options", "nosniff");
  if (size != null) headers.set("Content-Length", String(size));
  return headers;
}

async function serveCurrentApk(request, env) {
  const bucket = env.DOWNLOAD_BUCKET;
  if (!bucket) return jsonResponse({ error: "download_not_configured" }, 503);
  let obj;
  try {
    obj = request.method === "HEAD" ? await bucket.head(DIRECT_APK_KEY) : await bucket.get(DIRECT_APK_KEY);
  } catch {
    return jsonResponse({ error: "download_unavailable" }, 503);
  }
  if (!obj) return jsonResponse({ error: "apk_not_available" }, 404);
  const headers = apkHeaders(obj, obj.size);
  if (request.method === "HEAD") return new Response(null, { status: 200, headers });
  return new Response(obj.body, { status: 200, headers });
}

export async function handleDownloadRequest(request, env) {
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, "") || "/";

  if (path === "/download/direct/latest.json") {
    if (request.method !== "GET" && request.method !== "HEAD") {
      return jsonResponse({ error: "method_not_allowed" }, 405);
    }
    if (!(await hasValidAppJwt(request, env))) {
      return new Response(JSON.stringify({ error: "unauthorized" }), {
        status: 401,
        headers: {
          "Content-Type": "application/json; charset=utf-8",
          "Cache-Control": "no-store",
          "WWW-Authenticate": 'Bearer realm="synoptic-update"',
        },
      });
    }
    if (!env.DOWNLOAD_BUCKET) return jsonResponse({ error: "download_not_configured" }, 503);
    let obj;
    try {
      obj = await env.DOWNLOAD_BUCKET.get(DIRECT_UPDATE_MANIFEST_KEY);
    } catch {
      return jsonResponse({ error: "download_unavailable" }, 503);
    }
    if (!obj) return jsonResponse({ error: "update_manifest_not_published" }, 404);
    let manifest;
    try {
      manifest = JSON.parse(await obj.text());
    } catch {
      return jsonResponse({ error: "invalid_update_manifest" }, 502);
    }
    if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) {
      return jsonResponse({ error: "invalid_update_manifest" }, 502);
    }
    if (!manifest.apkUrl) manifest.apkUrl = `${url.origin}/download/direct/latest`;
    return new Response(JSON.stringify(manifest), {
      status: 200,
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
      },
    });
  }

  if (path === "/download/direct/latest") {
    if (request.method !== "GET" && request.method !== "HEAD") {
      return jsonResponse({ error: "method_not_allowed" }, 405);
    }
    if (!(await hasValidAppJwt(request, env))) {
      return new Response(JSON.stringify({ error: "unauthorized" }), {
        status: 401,
        headers: {
          "Content-Type": "application/json; charset=utf-8",
          "Cache-Control": "no-store",
          "WWW-Authenticate": 'Bearer realm="synoptic-update"',
        },
      });
    }
    return serveCurrentApk(request, env);
  }

  if (path !== "/download/direct") return jsonResponse({ error: "not_found" }, 404);
  if (request.method !== "GET" && request.method !== "HEAD") {
    return jsonResponse({ error: "method_not_allowed" }, 405);
  }
  const orderId = (url.searchParams.get("o") || "").trim();
  const token = (url.searchParams.get("t") || "").trim();
  if (!orderId || orderId.length > 128 || !token) {
    return jsonResponse({ error: "invalid_download" }, 400);
  }
  if (!downloadSecret(env)) return jsonResponse({ error: "download_not_configured" }, 503);
  if (!(await verifyDownloadToken(env, orderId, token))) {
    return jsonResponse({ error: "invalid_download" }, 403);
  }
  if (!env.AUTH_DB) return jsonResponse({ error: "download_not_configured" }, 503);
  let codeRow;
  try {
    codeRow = await env.AUTH_DB
      .prepare("SELECT id, revoked_at FROM activation_codes WHERE order_id = ?")
      .bind(orderId)
      .first();
  } catch {
    return jsonResponse({ error: "download_unavailable" }, 503);
  }
  if (!codeRow) return jsonResponse({ error: "order_not_found" }, 404);
  if (codeRow.revoked_at != null) return jsonResponse({ error: "order_revoked" }, 403);

  const bucket = env.DOWNLOAD_BUCKET;
  if (!bucket) return jsonResponse({ error: "download_not_configured" }, 503);
  let obj;
  try {
    obj = request.method === "HEAD" ? await bucket.head(DIRECT_APK_KEY) : await bucket.get(DIRECT_APK_KEY);
  } catch {
    return jsonResponse({ error: "download_unavailable" }, 503);
  }
  if (!obj) return jsonResponse({ error: "apk_not_available" }, 404);

  const headers = new Headers();
  headers.set("Content-Type", "application/vnd.android.package-archive");
  headers.set("Content-Disposition", `attachment; filename="${DIRECT_APK_FILENAME}"`);
  headers.set("Cache-Control", "private, no-store");
  headers.set("X-Content-Type-Options", "nosniff");
  if (obj.size != null) headers.set("Content-Length", String(obj.size));
  if (request.method === "HEAD") return new Response(null, { status: 200, headers });
  return new Response(obj.body, { status: 200, headers });
}
