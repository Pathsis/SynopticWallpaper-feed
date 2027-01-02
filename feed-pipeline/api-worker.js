// Cloudflare Worker: authenticated, versioned data-plane gateway for SynopticWallpaper.
//
// API versions:
//   /v1/* -> legacy combined feed (includes RainViewer `radar`; used when enhancement ON)
//   /v2/* -> feed without RainViewer `radar` (used when enhancement OFF; keeps radarUs/radarEu)
// Singapore NEA `radarSg` is retired and stripped/blocked in both versions.
//
// The Worker reads the private R2 bucket through the `FEED_BUCKET` binding. Every feed request
// requires the shared testing token in `FEED_API_TOKEN` (Authorization: Bearer <token> or
// X-API-Key: <token>). /health and /app/config stay public so clients can probe availability and
// discover that auth is required. Replace this shared token with Play entitlement device tokens
// when billing ships.
//
// Deploy (from feed-pipeline/):
//   wrangler deploy -c wrangler.toml
//   wrangler secret put FEED_API_TOKEN -c wrangler.toml

import { deleteSpentTokens, handleAuthRequest, networkOf, verifyAccessToken } from "./auth-service.js";
import { handleAfdianRequest, reconcileAfdianOrders } from "./afdian-service.js";
import { handleDownloadRequest } from "./download-service.js";
import { getObject, objectResponse } from "./partial-content.js";
import { handleStatsRequest } from "./stats-service.js";
import { hasLicence, isShortened, needsLicence, shortened } from "./planet-access.js";

const API_VERSIONS = new Set(["v1", "v2"]);

function jsonResponse(body, status = 200, version = "v1", extraHeaders = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      "X-API-Version": version,
      ...extraHeaders,
    },
  });
}

function etagMatches(ifNoneMatch, etagValue) {
  if (!ifNoneMatch || !etagValue) return false;
  if (ifNoneMatch.trim() === "*") return true;
  const raw = ifNoneMatch.split(",").map((part) => part.trim().replace(/^W\//, "").replace(/^"|"$/g, ""));
  const current = String(etagValue).replace(/^"|"$/g, "");
  return raw.includes(current);
}

async function sha1Hex(text) {
  const bytes = new TextEncoder().encode(text);
  const digest = await crypto.subtle.digest("SHA-1", bytes);
  return Array.from(new Uint8Array(digest)).map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function constantTimeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const encoder = new TextEncoder();
  const [leftDigest, rightDigest] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(a)),
    crypto.subtle.digest("SHA-256", encoder.encode(b)),
  ]);
  const left = new Uint8Array(leftDigest);
  const right = new Uint8Array(rightDigest);
  let diff = 0;
  for (let i = 0; i < left.length; i++) {
    diff |= left[i] ^ right[i];
  }
  return diff === 0;
}

function requestToken(request) {
  const authorization = (request.headers.get("Authorization") || "").trim();
  if (/^Bearer\s+/i.test(authorization)) {
    return authorization.replace(/^Bearer\s+/i, "").trim();
  }
  return (request.headers.get("X-API-Key") || "").trim();
}

function authConfigured(env) {
  return Boolean(String(env.FEED_API_TOKEN || "").trim() || String(env.AUTH_JWT_SECRET || "").trim());
}

async function authContext(request, env) {
  const supplied = requestToken(request);
  if (!supplied) return null;
  const jwtSecret = String(env.AUTH_JWT_SECRET || "").trim();
  if (jwtSecret && supplied.split(".").length === 3) {
    const claims = await verifyAccessToken(supplied, jwtSecret);
    if (claims) return { kind: "jwt", plan: claims.plan || "free", claims };
  }
  const expected = String(env.FEED_API_TOKEN || "").trim();
  if (expected && await constantTimeEqual(supplied, expected)) return { kind: "legacy", plan: "legacy" };
  return null;
}

function isRainViewerRadarKey(key) {
  return key.startsWith("radar/") &&
    !key.startsWith("radar/north-america-us/") &&
    !key.startsWith("radar/europe-dwd/");
}

function isRetiredNeaSgRadarKey(key) {
  return key.startsWith("radar/southeast-asia-sg/");
}

function isRegionManifestKey(key) {
  return key === "manifest.json" || /^regions\/[^/]+\/manifest\.json$/.test(key);
}

function filterManifestForVersion(manifest, version) {
  if (!manifest || typeof manifest !== "object") return manifest;
  const copy = { ...manifest };
  if (manifest.layers && typeof manifest.layers === "object") {
    const layers = { ...manifest.layers };
    delete layers.radarSg;
    if (version === "v2") {
      delete layers.radar;
    }
    copy.layers = layers;
  }
  return copy;
}

function contentTypeForKey(key, metadata) {
  if (metadata && metadata.contentType) return metadata.contentType;
  if (key.endsWith(".json")) return "application/json; charset=utf-8";
  if (key.endsWith(".png")) return "image/png";
  if (key.endsWith(".gz")) return "application/gzip";
  return "application/octet-stream";
}

function cacheControlForKey(key, _metadata) {
  // Responses past the auth gate are only for the authenticated client; shared caches must not
  // store and replay them to requests without a token.
  if (key.endsWith(".json")) return "private, max-age=60";
  // GFS/ECMWF asset paths stay compatible with the app (including ReplayHistory's path layout),
  // and may be rewritten when a region's bounds change, so they are not 7-day immutable.
  if (key.startsWith("gfs/") || key.startsWith("ecmwf/")) {
    return "private, max-age=3600, must-revalidate";
  }
  return "private, max-age=604800, immutable";
}

function baseObjectHeaders(obj, key, request, version) {
  const metadata = obj.httpMetadata || {};
  const headers = new Headers();
  headers.set("Content-Type", contentTypeForKey(key, metadata));
  headers.set("Cache-Control", cacheControlForKey(key, metadata));
  headers.set("X-API-Version", version);
  headers.set("Vary", "Authorization, X-API-Key");
  if (obj.httpEtag) headers.set("ETag", obj.httpEtag);
  if (metadata.contentDisposition) headers.set("Content-Disposition", metadata.contentDisposition);
  if (metadata.contentLanguage) headers.set("Content-Language", metadata.contentLanguage);
  headers.set("X-Content-Type-Options", "nosniff");
  return headers;
}

/** Counts every /admin request, including unauthorized ones (20 a minute per network by default). */
async function withinAdminLimit(request, env) {
  if (!env.ADMIN_LIMIT) return true;
  try {
    return (await env.ADMIN_LIMIT.limit({ key: networkOf(request.headers.get("CF-Connecting-IP")) || "unknown" })).success !== false;
  } catch (error) {
    console.error("the admin limit does not answer", error?.message || error);
    return true;
  }
}

/** Where the limit itself does not answer, nobody is kept out. */
async function withinLimit(request, env) {
  if (!env.DOOR_LIMIT) return true;
  try {
    return (await env.DOOR_LIMIT.limit({ key: networkOf(request.headers.get("CF-Connecting-IP")) || "unknown" })).success !== false;
  } catch (error) {
    console.error("the limit does not answer", error?.message || error);
    return true;
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    // The whole Earth in one piece, for the new app: /planet/... is the object of that name, without versions or regions in the address
    const path = url.pathname.startsWith("/planet/") ? `/v2${url.pathname}` : url.pathname;

    if (path === "/admin" || path.startsWith("/admin/")) {
      if (!(await withinAdminLimit(request, env))) {
        return jsonResponse({ error: "too_many_requests" }, 429, "v1", { "Retry-After": "60" });
      }
      return handleStatsRequest(request, env);
    }

    // What anybody may ask without a token writes to the books or asks others in turn: not without end
    if (request.method === "POST" && /^\/(auth|afdian)\//.test(path) && !(await withinLimit(request, env))) {
      return jsonResponse({ error: "too_many_requests" }, 429, "v1", { "Retry-After": "60" });
    }

    if (path === "/auth" || path.startsWith("/auth/")) {
      return handleAuthRequest(request, env);
    }

    if (path === "/afdian" || path.startsWith("/afdian/")) {
      return handleAfdianRequest(request, env);
    }

    if (path === "/download" || path.startsWith("/download/")) {
      return handleDownloadRequest(request, env);
    }

    if (request.method !== "GET" && request.method !== "HEAD") {
      return jsonResponse({ error: "method_not_allowed" }, 405);
    }

    const match = path.match(/^(?:\/(pro|free))?\/(v1|v2)(?:\/|$)/);
    if (!match) {
      return jsonResponse({ error: "not_found" }, 404);
    }
    const profile = match[1] || "";
    const version = match[2];
    if (!API_VERSIONS.has(version)) {
      return jsonResponse({ error: "not_found" }, 404, version);
    }
    const basePath = (profile ? `/${profile}` : "") + `/${version}/`;

    if (path === `${basePath}health` || path === `${basePath}health/`) {
      return jsonResponse(
        { ok: true, apiVersion: version, authRequired: true, profile: profile || "legacy", time: new Date().toISOString() },
        200,
        version
      );
    }

    if (path === `${basePath}app/config` || path === `${basePath}app/config/`) {
      return jsonResponse(
        {
          apiVersion: version,
          profile: profile || "legacy",
          minSupportedVersionCode: 0,
          authRequired: true,
          maintenance: false,
          message: "",
        },
        200,
        version
      );
    }

    if (!authConfigured(env)) {
      return jsonResponse({ error: "auth_not_configured" }, 503, version);
    }
    const auth = await authContext(request, env);
    if (!auth) {
      return jsonResponse(
        { error: "unauthorized" },
        401,
        version,
        { "WWW-Authenticate": 'Bearer realm="synoptic-feed"' }
      );
    }
    if (profile === "pro" && !(auth.kind === "jwt" && auth.plan === "pro")) {
      return jsonResponse(
        { error: "pro_required" },
        403,
        version,
        { "WWW-Authenticate": 'Bearer realm="synoptic-pro"' }
      );
    }

    if (/%2f|%5c/i.test(path)) {
      return jsonResponse({ error: "bad_path" }, 400, version);
    }
    let key;
    try {
      key = decodeURIComponent(path.slice(basePath.length));
    } catch {
      return jsonResponse({ error: "bad_path" }, 400, version);
    }
    if (!key || key.includes("..") || key.startsWith("/") || key.includes("\\")) {
      return jsonResponse({ error: "not_found" }, 404, version);
    }
    // What is paid for is asked for by its key: the profile is only a part of the address, and any other
    // address of the same object (/v1/pro-assets/...) used to serve it to a free guest token.
    if (needsLicence(key) && !hasLicence(auth)) {
      return jsonResponse({ error: "pro_required" }, 403, version, { "WWW-Authenticate": 'Bearer realm="synoptic-pro"' });
    }
    // The feed's own books and programs are nobody's
    if (key === "retention.json" || key.startsWith("tools/")) {
      return jsonResponse({ error: "not_found", key }, 404, version);
    }

    // Retired NEA Singapore radar is blocked in both versions; V2 also blocks RainViewer assets.
    if (isRetiredNeaSgRadarKey(key) || (version === "v2" && isRainViewerRadarKey(key))) {
      return jsonResponse({ error: "not_found", key }, 404, version);
    }

    const bucket = env.FEED_BUCKET;
    if (!bucket) {
      return jsonResponse({ error: "storage_not_configured" }, 503, version);
    }

    // The new app's lists, without what the token would be refused anyway
    const forFree = isShortened(key) && !hasLicence(auth);
    let storageKey = key;
    if (!key.startsWith("planet/") && (profile === "free" || (auth.kind === "jwt" && auth.plan === "free"))) {
      // Free 2D dataset lives under free2d/ when published; fall back to the current object
      // set until the legacy-2D feed has been populated.
      storageKey = `free2d/${key}`;
    }
    async function fetchObject(candidateKey) {
      // A manifest is put together below: always whole
      if (isRegionManifestKey(candidateKey) || forFree) return { obj: await bucket.get(candidateKey) };
      if (request.method === "HEAD") return { obj: await bucket.head(candidateKey) };
      return getObject(bucket, candidateKey, request);
    }
    let found;
    try {
      found = await fetchObject(storageKey);
      if (!found.obj && storageKey !== key) {
        storageKey = key;
        found = await fetchObject(storageKey);
      }
    } catch {
      return jsonResponse({ error: "storage_unavailable", key }, 502, version);
    }
    const { obj } = found;
    if (!obj) {
      return jsonResponse({ error: "not_found", key }, 404, version);
    }

    if (isRegionManifestKey(key) || forFree) {
      let parsed;
      try {
        parsed = JSON.parse(await obj.text());
      } catch {
        return jsonResponse({ error: "invalid_manifest", key }, 502, version);
      }
      const cleaned = forFree ? shortened(key, parsed) : filterManifestForVersion(parsed, version);
      const bodyText = JSON.stringify(cleaned);
      const etag = `"${await sha1Hex(bodyText)}"`;
      const headers = baseObjectHeaders(obj, key, request, version);
      headers.set("Content-Type", "application/json; charset=utf-8");
      headers.set("Cache-Control", "private, max-age=60");
      headers.set("Vary", "Authorization, X-API-Key");
      headers.set("ETag", etag);
      headers.delete("Content-Length");
      if (etagMatches(request.headers.get("If-None-Match"), etag)) {
        return new Response(null, { status: 304, headers });
      }
      if (request.method === "HEAD") {
        headers.set("Content-Length", String(new TextEncoder().encode(bodyText).length));
        return new Response(null, { status: 200, headers });
      }
      return new Response(bodyText, { status: 200, headers });
    }

    const headers = baseObjectHeaders(obj, key, request, version);
    if (etagMatches(request.headers.get("If-None-Match"), obj.httpEtag)) {
      return new Response(null, { status: 304, headers });
    }
    if (request.method === "HEAD") {
      headers.set("Content-Length", String(obj.size));
      headers.set("Accept-Ranges", "bytes");
      return new Response(null, { status: 200, headers });
    }
    return objectResponse(found, headers);
  },

  // Cron reconciliation for Afdian orders (wrangler.toml [triggers] crons). No-op until
  // AFDIAN_USER_ID / AFDIAN_TOKEN secrets are configured.
  async scheduled(event, env, _ctx) {
    // Once a day, in the ten minutes after 03:00 UTC; before the orders, whose service may be down
    const at = new Date(event?.scheduledTime || Date.now());
    if (at.getUTCHours() === 3 && at.getUTCMinutes() < 10) {
      try {
        console.log("spent refresh tokens", JSON.stringify(await deleteSpentTokens(env, at.getTime())));
      } catch (error) {
        console.error("deleting spent refresh tokens failed", error?.message || error);
      }
    }
    const result = await reconcileAfdianOrders(env);
    console.log("afdian reconcile", JSON.stringify(result));
  },
};
