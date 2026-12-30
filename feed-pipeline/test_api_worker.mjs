import test from "node:test";
import assert from "node:assert/strict";
import worker from "./api-worker.js";
import { signAccessToken } from "./auth-service.js";

const TOKEN = "test-token-123";

function objectFor(key, value) {
  const bytes = typeof value === "string" ? new TextEncoder().encode(value) : value;
  const isJson = key.endsWith(".json");
  return {
    key,
    size: bytes.length,
    httpEtag: '"obj-etag"',
    httpMetadata: {
      contentType: isJson ? "application/json" : key.endsWith(".gz") ? "application/gzip" : "image/png",
      cacheControl: isJson ? "public, max-age=60" : "public, max-age=604800, immutable",
    },
    body: new ReadableStream({
      start(controller) {
        controller.enqueue(bytes);
        controller.close();
      },
    }),
    async text() {
      return new TextDecoder().decode(bytes);
    },
  };
}

function makeEnv(records = {}) {
  const calls = { get: 0, head: 0 };
  return {
    calls,
    FEED_API_TOKEN: TOKEN,
    FEED_BUCKET: {
      async get(key) {
        calls.get++;
        const value = records[key];
        return value === undefined ? null : objectFor(key, value);
      },
      async head(key) {
        calls.head++;
        const value = records[key];
        return value === undefined ? null : objectFor(key, value);
      },
    },
  };
}

const manifest = JSON.stringify({
  schemaVersion: 2,
  layers: {
    gfs: { version: "gfs-1" },
    radar: { version: "radar-1" },
    radarSg: { version: "sg-1" },
  },
});

const records = {
  "manifest.json": manifest,
  "regions/east-asia/manifest.json": manifest,
  "radar/east-asia/1.png": "rv-radar",
  "radar/north-america-us/1.png": "mrms",
  "radar/southeast-asia-sg/1.png": "sg",
  "gfs/east-asia/f000.png": "gfs-png",
  "ecmwf/east-asia/20261219_00Z/step_000.bin.gz": "ecmwf-gz",
  "retention.json": "{\"gfs/east-asia/f000.png\":9999999999}",
};

test("health and app config are public and advertise auth", async () => {
  const env = makeEnv(records);
  const health = await worker.fetch(new Request("https://api.example/v1/health"), env);
  assert.equal(health.status, 200);
  const healthBody = await health.json();
  assert.equal(healthBody.ok, true);
  assert.equal(healthBody.authRequired, true);

  const config = await worker.fetch(new Request("https://api.example/v2/app/config"), env);
  assert.equal(config.status, 200);
  const configBody = await config.json();
  assert.equal(configBody.authRequired, true);
  assert.equal(configBody.apiVersion, "v2");
});

test("feed routes require the shared bearer token or X-API-Key", async () => {
  const env = makeEnv(records);
  assert.equal((await worker.fetch(new Request("https://api.example/v1/manifest.json"), env)).status, 401);
  assert.equal(
    (await worker.fetch(new Request("https://api.example/v1/manifest.json", {
      headers: { Authorization: "Bearer wrong" },
    }), env)).status,
    401
  );
  assert.equal(
    (await worker.fetch(new Request("https://api.example/v1/manifest.json", {
      headers: { "X-API-Key": "wrong" },
    }), env)).status,
    401
  );
  assert.equal(
    (await worker.fetch(new Request("https://api.example/v1/manifest.json", {
      headers: { Authorization: `Bearer ${TOKEN}` },
    }), env)).status,
    200
  );
  assert.equal(
    (await worker.fetch(new Request("https://api.example/v1/manifest.json", {
      headers: { "X-API-Key": TOKEN },
    }), env)).status,
    200
  );
});

test("missing server secret fails closed instead of serving the bucket", async () => {
  const env = { FEED_BUCKET: makeEnv(records).FEED_BUCKET };
  const response = await worker.fetch(
    new Request("https://api.example/v1/manifest.json", { headers: { Authorization: "Bearer anything" } }),
    env
  );
  assert.equal(response.status, 503);
  assert.equal((await response.json()).error, "auth_not_configured");
});

test("v1 strips retired radarSg, v2 also strips RainViewer radar; ETag/304 works", async () => {
  const env = makeEnv(records);
  const auth = { Authorization: `Bearer ${TOKEN}` };
  const v1 = await worker.fetch(new Request("https://api.example/v1/manifest.json", { headers: auth }), env);
  assert.equal(v1.status, 200);
  assert.equal(v1.headers.get("Cache-Control"), "private, max-age=60");
  assert.match(v1.headers.get("Vary") || "", /Authorization/);
  const v1Body = await v1.json();
  assert.ok(v1Body.layers.radar);
  assert.equal(v1Body.layers.radarSg, undefined);
  const v1Etag = v1.headers.get("ETag");

  const notModified = await worker.fetch(new Request("https://api.example/v1/manifest.json", {
    headers: { ...auth, "If-None-Match": v1Etag },
  }), env);
  assert.equal(notModified.status, 304);

  const v2 = await worker.fetch(new Request("https://api.example/v2/regions/east-asia/manifest.json", { headers: auth }), env);
  assert.equal(v2.status, 200);
  const v2Body = await v2.json();
  assert.equal(v2Body.layers.radar, undefined);
  assert.equal(v2Body.layers.radarSg, undefined);
  assert.ok(v2Body.layers.gfs);
});

test("asset access is authenticated and enforces version blocking", async () => {
  const env = makeEnv(records);
  const auth = { Authorization: `Bearer ${TOKEN}` };
  const gfs = await worker.fetch(new Request("https://api.example/v1/gfs/east-asia/f000.png", { headers: auth }), env);
  assert.equal(gfs.status, 200);
  assert.equal(gfs.headers.get("Content-Type"), "image/png");
  assert.equal(gfs.headers.get("Cache-Control"), "private, max-age=3600, must-revalidate");
  assert.equal(gfs.headers.get("X-Content-Type-Options"), "nosniff");
  assert.match(gfs.headers.get("Vary") || "", /Authorization/);

  const ecmwf = await worker.fetch(new Request("https://api.example/v1/ecmwf/east-asia/20261219_00Z/step_000.bin.gz", { headers: auth }), env);
  assert.equal(ecmwf.status, 200);
  assert.equal(ecmwf.headers.get("Content-Type"), "application/gzip");
  assert.equal(ecmwf.headers.get("Cache-Control"), "private, max-age=3600, must-revalidate");

  const radar = await worker.fetch(new Request("https://api.example/v1/radar/east-asia/1.png", { headers: auth }), env);
  assert.equal(radar.status, 200);
  assert.equal(radar.headers.get("Cache-Control"), "private, max-age=604800, immutable");

  assert.equal(
    (await worker.fetch(new Request("https://api.example/v1/radar/east-asia/1.png"), env)).status,
    401
  );
  assert.equal(
    (await worker.fetch(new Request("https://api.example/v1/radar/east-asia/1.png", { headers: auth }), env)).status,
    200
  );
  assert.equal(
    (await worker.fetch(new Request("https://api.example/v2/radar/east-asia/1.png", { headers: auth }), env)).status,
    404
  );
  assert.equal(
    (await worker.fetch(new Request("https://api.example/v2/radar/north-america-us/1.png", { headers: auth }), env)).status,
    200
  );
  assert.equal(
    (await worker.fetch(new Request("https://api.example/v1/radar/southeast-asia-sg/1.png", { headers: auth }), env)).status,
    404
  );
  assert.equal(
    (await worker.fetch(new Request("https://api.example/v1/does-not-exist.png", { headers: auth }), env)).status,
    404
  );
});

test("HEAD non-manifest assets use bucket.head without fetching a body", async () => {
  const env = makeEnv(records);
  const auth = { Authorization: `Bearer ${TOKEN}` };
  const head = await worker.fetch(new Request("https://api.example/v1/gfs/east-asia/f000.png", {
    method: "HEAD",
    headers: auth,
  }), env);
  assert.equal(head.status, 200);
  assert.equal(env.calls.head, 1);
  assert.equal(env.calls.get, 0);
  assert.equal(head.headers.get("Content-Type"), "image/png");
  assert.equal(head.headers.get("Cache-Control"), "private, max-age=3600, must-revalidate");
  assert.equal(head.headers.get("Content-Length"), "7");
  assert.equal(head.headers.get("X-Content-Type-Options"), "nosniff");

  const missing = await worker.fetch(new Request("https://api.example/v1/gfs/east-asia/missing.png", {
    method: "HEAD",
    headers: auth,
  }), env);
  assert.equal(missing.status, 404);
  assert.equal(env.calls.head, 2);
  assert.equal(env.calls.get, 0);
});

test("method, version, path and retention restrictions fail closed", async () => {
  const env = makeEnv(records);
  const auth = { Authorization: `Bearer ${TOKEN}` };

  const post = await worker.fetch(new Request("https://api.example/v1/manifest.json", {
    method: "POST",
    headers: auth,
  }), env);
  assert.equal(post.status, 405);
  assert.equal(post.headers.get("X-Content-Type-Options"), "nosniff");
  assert.equal((await post.json()).error, "method_not_allowed");

  const v3 = await worker.fetch(new Request("https://api.example/v3/manifest.json", { headers: auth }), env);
  assert.equal(v3.status, 404);

  const dotdot = await worker.fetch(new Request("https://api.example/v1/gfs/a..b.png", { headers: auth }), env);
  assert.equal(dotdot.status, 404);

  const encodedSlash = await worker.fetch(new Request("https://api.example/v1/gfs%2Feast-asia%2Ff000.png", { headers: auth }), env);
  assert.equal(encodedSlash.status, 400);
  assert.equal((await encodedSlash.json()).error, "bad_path");

  const encodedBackslash = await worker.fetch(new Request("https://api.example/v1/gfs%5Ceast.png", { headers: auth }), env);
  assert.equal(encodedBackslash.status, 400);

  const badEscape = await worker.fetch(new Request("https://api.example/v1/%ZZ", { headers: auth }), env);
  assert.equal(badEscape.status, 400);

  const retentionGet = await worker.fetch(new Request("https://api.example/v1/retention.json", { headers: auth }), env);
  assert.equal(retentionGet.status, 404);
  const retentionV2 = await worker.fetch(new Request("https://api.example/v2/retention.json", { headers: auth }), env);
  assert.equal(retentionV2.status, 404);
  assert.equal(env.calls.get, 0);
  assert.equal(env.calls.head, 0);
});

test("Pro assets are served to Pro licenses only, whatever address asks for them", async () => {
  const env = {
    ...makeEnv({ "pro-assets/3d/east_asia_hillshade.jpg": "PAID", "pro-assets/3d/catalog.json": "{}", "gfs/a.png": "free" }),
    AUTH_JWT_SECRET: "jwt-secret",
  };
  const now = Math.floor(Date.now() / 1000);
  const jwt = (plan) => signAccessToken({ iss: "synoptic-auth", sub: "device-1", plan, iat: now, exp: now + 600 }, "jwt-secret");
  const ask = async (path, token, method = "GET") =>
    (await worker.fetch(new Request(`https://api.example${path}`, { method, headers: { Authorization: `Bearer ${token}` } }), env)).status;
  const pro = await jwt("pro");
  const free = await jwt("free");
  assert.equal(await ask("/pro/v1/pro-assets/3d/east_asia_hillshade.jpg", pro), 200);
  for (const prefix of ["/v1", "/v2", "/free/v1", "/pro/v1"]) {
    for (const file of ["pro-assets/3d/east_asia_hillshade.jpg", "pro-assets/3d/catalog.json", "%70ro-assets/3d/catalog.json", "./pro-assets/3d/catalog.json"]) {
      for (const token of [free, TOKEN]) {
        for (const method of ["GET", "HEAD"]) assert.equal(await ask(`${prefix}/${file}`, token, method), 403, `${method} ${prefix}/${file}`);
      }
    }
  }
  assert.equal(await ask("/v1/gfs/a.png", free), 200);
});

test("the whole Earth has an address of its own, and what is paid for a gate", async () => {
  const env = { ...makeEnv({ ...records, "planet/manifest.json": "{\"version\":1}", "planet/1/airports-5.gz": "frame", "planet/pro/relief.map": "fine", "tools/planet-pack": "program" }), AUTH_JWT_SECRET: "jwt-secret" };
  const now = Math.floor(Date.now() / 1000);
  const ask = async (path, plan) => {
    const headers = plan ? { Authorization: `Bearer ${await signAccessToken({ iss: "synoptic-auth", sub: "device-1", plan, iat: now, exp: now + 600 }, "jwt-secret")}` } : {};
    return worker.fetch(new Request(`https://api.example${path}`, { headers }), env);
  };
  assert.equal((await ask("/planet/manifest.json")).status, 401);
  assert.equal(await (await ask("/planet/manifest.json", "pro")).text(), "{\"version\":1}");
  assert.equal(await (await ask("/planet/1/airports-5.gz", "free")).text(), "frame");
  assert.match((await ask("/planet/1/airports-5.gz", "free")).headers.get("Cache-Control"), /immutable/);
  assert.equal((await ask("/planet/pro/relief.map", "free")).status, 403);
  assert.equal((await ask("/v1/planet/pro/relief.map", "free")).status, 403);
  assert.equal(await (await ask("/planet/pro/relief.map", "pro")).text(), "fine");
  assert.equal((await ask("/v1/tools/planet-pack", "pro")).status, 404);
  assert.equal((await ask("/planet/..%2ftools/planet-pack", "pro")).status, 400);
});
