import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import {
  deleteSpentTokens,
  emailHash,
  handleAuthRequest,
  networkOf,
  normalizeActivationCode,
  signAccessToken,
  verifyAccessToken,
} from "./auth-service.js";
import worker from "./api-worker.js";

const schema = readFileSync(new URL("./auth-schema.sql", import.meta.url), "utf8");
const JWT_SECRET = "test-auth-jwt-secret";
const LEGACY_TOKEN = "legacy-feed-token";
const CODE = "SW-TEST-2345-6789";
const EMAIL = "buyer@example.com";

function sha256Hex(value) {
  return createHash("sha256").update(value).digest("hex");
}

class D1Mock {
  constructor() {
    this.db = new DatabaseSync(":memory:");
    this.db.exec(schema);
  }

  prepare(sql) {
    const statement = this.db.prepare(sql);
    const adapter = {
      dbStatement: statement,
      values: [],
      bind(...values) {
        this.values = values;
        return this;
      },
      async first() {
        return statement.get(...this.values) ?? null;
      },
      async run() {
        const info = statement.run(...this.values);
        return { success: true, meta: { changes: Number(info.changes) } };
      },
      async all() {
        return { results: statement.all(...this.values) };
      },
    };
    return adapter;
  }

  async batch(statements) {
    return statements.map((adapter) => ({ success: true, meta: { changes: Number(adapter.dbStatement.run(...adapter.values).changes) } }));
  }

  exec(sql, ...params) {
    return this.db.prepare(sql).run(...params);
  }
}

function addCode(db, options = {}) {
  const code = options.code ?? CODE;
  const id = options.id ?? "code_test_1";
  db.exec(
    `INSERT INTO activation_codes (id, code_hash, plan, max_devices, expires_at, revoked_at, note, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    id,
    sha256Hex(normalizeActivationCode(code)),
    options.plan ?? "direct",
    options.maxDevices ?? 2,
    options.expiresAt ?? null,
    options.revokedAt ?? null,
    "test",
    Date.now()
  );
  return { id, code };
}

function authEnv() {
  return { AUTH_DB: new D1Mock(), AUTH_JWT_SECRET: JWT_SECRET, FEED_API_TOKEN: LEGACY_TOKEN };
}

function post(path, body, env) {
  return handleAuthRequest(
    new Request(`https://api.example${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }),
    env
  );
}

test("auth health is public and auth endpoints validate method", async () => {
  const env = authEnv();
  const health = await handleAuthRequest(new Request("https://api.example/auth/health"), env);
  assert.equal(health.status, 200);
  assert.deepEqual(await health.json(), { ok: true, service: "synoptic-auth" });

  const wrongMethod = await handleAuthRequest(new Request("https://api.example/auth/activate"), env);
  assert.equal(wrongMethod.status, 405);
  const notFound = await handleAuthRequest(new Request("https://api.example/auth/nope"), env);
  assert.equal(notFound.status, 404);
});

test("auth endpoints fail closed when unconfigured", async () => {
  const env = { AUTH_DB: new D1Mock() };
  const response = await post("/auth/activate", { code: CODE, email: EMAIL, deviceId: "device-12345678" }, env);
  assert.equal(response.status, 503);
  assert.equal((await response.json()).error, "auth_not_configured");
});

test("activation binds email, enforces one device and auto-rebinds with cooldown", async () => {
  const env = authEnv();
  addCode(env.AUTH_DB, { maxDevices: 1, plan: "pro" });

  const invalid = await post("/auth/activate", { code: "SW-NOPE-NOPE-NOPE", email: EMAIL, deviceId: "device-aaaaaaaa" }, env);
  assert.equal(invalid.status, 400);
  assert.equal((await invalid.json()).error, "invalid_code");

  const badEmail = await post("/auth/activate", { code: CODE, email: "not-an-email", deviceId: "device-aaaaaaaa" }, env);
  assert.equal(badEmail.status, 400);
  assert.equal((await badEmail.json()).error, "invalid_email");

  const first = await post("/auth/activate", { code: CODE, email: " Buyer@Example.com ", deviceId: "device-aaaaaaaa", deviceName: "Fold5" }, env);
  assert.equal(first.status, 200);
  const firstBody = await first.json();
  assert.equal(firstBody.plan, "pro");
  assert.ok(firstBody.accessToken.split(".").length === 3);
  assert.ok(firstBody.refreshToken.length >= 32);
  const claims = await verifyAccessToken(firstBody.accessToken, JWT_SECRET);
  assert.equal(claims.plan, "pro");
  assert.equal(claims.code, "code_test_1");

  const wrongEmail = await post("/auth/activate", { code: CODE, email: "other@example.com", deviceId: "device-bbbbbbbb" }, env);
  assert.equal(wrongEmail.status, 403);
  assert.equal((await wrongEmail.json()).error, "email_mismatch");

  // Same email on a new device immediately rebinds (first rebind) and revokes the old device.
  const second = await post("/auth/activate", { code: "sw test 2345 6789", email: EMAIL, deviceId: "device-bbbbbbbb" }, env);
  assert.equal(second.status, 200);
  const secondBody = await second.json();
  const oldRefresh = await post("/auth/refresh", { refreshToken: firstBody.refreshToken, deviceId: "device-aaaaaaaa" }, env);
  assert.equal(oldRefresh.status, 401);

  // A further rebind inside 24 h is blocked with cooldown metadata.
  const third = await post("/auth/activate", { code: CODE, email: EMAIL, deviceId: "device-cccccccc" }, env);
  assert.equal(third.status, 429);
  const thirdBody = await third.json();
  assert.equal(thirdBody.error, "rebind_cooldown");
  assert.ok(thirdBody.nextRebindAt > Date.now());

  const again = await post("/auth/activate", { code: CODE, email: EMAIL, deviceId: "device-bbbbbbbb" }, env);
  assert.equal(again.status, 200);

  const expiredDb = new D1Mock();
  addCode(expiredDb, { code: "SW-EXPD-2345-6789", id: "code_expired", expiresAt: Date.now() - 1000 });
  const expired = await post(
    "/auth/activate",
    { code: "SW-EXPD-2345-6789", email: EMAIL, deviceId: "device-dddddddd" },
    { AUTH_DB: expiredDb, AUTH_JWT_SECRET: JWT_SECRET }
  );
  assert.equal(expired.status, 400);
  assert.equal((await expired.json()).error, "invalid_code");
});

test("guest tokens are stateless free JWTs", async () => {
  const env = authEnv();
  const response = await post("/auth/guest", { deviceId: "guest-device-0001" }, env);
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.plan, "free");
  const claims = await verifyAccessToken(body.accessToken, JWT_SECRET);
  assert.equal(claims.plan, "free");
  assert.ok(claims.sub.startsWith("guest_"));
  assert.equal(env.AUTH_DB.db.prepare("SELECT COUNT(*) AS n FROM devices").get().n, 0);

  const basic = await worker.fetch(
    new Request("https://api.example/v1/manifest.json", { headers: { Authorization: `Bearer ${body.accessToken}` } }),
    { ...feedEnv(), AUTH_DB: env.AUTH_DB, AUTH_JWT_SECRET: JWT_SECRET }
  );
  assert.equal(basic.status, 200);
  const pro = await worker.fetch(
    new Request("https://api.example/pro/v1/pro-assets/3d/catalog.json", { headers: { Authorization: `Bearer ${body.accessToken}` } }),
    { ...feedEnv(), AUTH_DB: env.AUTH_DB, AUTH_JWT_SECRET: JWT_SECRET }
  );
  assert.equal(pro.status, 403);
});

test("refresh rotates tokens and honours revocation and expiry", async () => {
  const env = authEnv();
  addCode(env.AUTH_DB);
  const activation = await (await post("/auth/activate", { code: CODE, email: EMAIL, deviceId: "device-aaaaaaaa" }, env)).json();

  const refreshed = await post(
    "/auth/refresh",
    { refreshToken: activation.refreshToken, deviceId: "device-aaaaaaaa" },
    env
  );
  assert.equal(refreshed.status, 200);
  const next = await refreshed.json();
  assert.notEqual(next.refreshToken, activation.refreshToken);
  assert.ok((await verifyAccessToken(next.accessToken, JWT_SECRET))?.sub);

  // Replaying a rotated token fails.
  const replay = await post(
    "/auth/refresh",
    { refreshToken: activation.refreshToken, deviceId: "device-aaaaaaaa" },
    env
  );
  assert.equal(replay.status, 401);

  // Wrong device cannot use the token.
  const wrongDevice = await post(
    "/auth/refresh",
    { refreshToken: next.refreshToken, deviceId: "device-bbbbbbbb" },
    env
  );
  assert.equal(wrongDevice.status, 401);

  // Revoking the license rejects the next refresh.
  env.AUTH_DB.exec("UPDATE activation_codes SET revoked_at = ? WHERE id = ?", Date.now(), "code_test_1");
  const revoked = await post(
    "/auth/refresh",
    { refreshToken: next.refreshToken, deviceId: "device-aaaaaaaa" },
    env
  );
  assert.equal(revoked.status, 401);
});

test("duration-based licenses start counting at first activation", async () => {
  const env = authEnv();
  const code = "SW-DUR1-2345-6789";
  env.AUTH_DB.exec(
    `INSERT INTO activation_codes (id, code_hash, plan, max_devices, expires_at, license_days, revoked_at, note, created_at)
     VALUES (?, ?, 'pro', 1, NULL, 14, NULL, 'afdian:order-1', ?)`,
    "code_duration_1",
    createHash("sha256").update(normalizeActivationCode(code)).digest("hex"),
    Date.now() - 30 * 86_400_000
  );
  const before = Date.now();
  const res = await post("/auth/activate", { code, email: EMAIL, deviceId: "device-duration-1" }, env);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.ok(body.licenseExpiresAt >= before + 14 * 86_400_000 - 5_000);
  assert.ok(body.licenseExpiresAt <= Date.now() + 14 * 86_400_000 + 5_000);
  const row = env.AUTH_DB.db.prepare("SELECT expires_at FROM activation_codes WHERE id = ?").get("code_duration_1");
  assert.equal(row.expires_at, body.licenseExpiresAt);
  // Another activation keeps the original end date rather than extending it.
  const second = await post("/auth/activate", { code, email: EMAIL, deviceId: "device-duration-2" }, env);
  assert.equal(second.status, 200);
  assert.equal((await second.json()).licenseExpiresAt, body.licenseExpiresAt);
});

test("access JWTs verify with HMAC, expiry and tamper checks", async () => {
  const now = 1_800_000_000;
  const token = await signAccessToken(
    { iss: "synoptic-auth", sub: "dev_1", plan: "direct", iat: now, exp: now + 1800 },
    JWT_SECRET
  );
  assert.equal((await verifyAccessToken(token, JWT_SECRET, now + 10)).sub, "dev_1");
  assert.equal(await verifyAccessToken(token, JWT_SECRET, now + 1801), null);
  assert.equal(await verifyAccessToken(token, "wrong-secret", now + 10), null);
  assert.equal(await verifyAccessToken(`${token.slice(0, -1)}x`, JWT_SECRET, now + 10), null);
  assert.equal(await verifyAccessToken("not-a-jwt", JWT_SECRET, now + 10), null);
});

function feedEnv() {
  const manifest = JSON.stringify({ schemaVersion: 1, layers: { gfs: { version: "v" } } });
  const bytes = new TextEncoder().encode(manifest);
  const bucket = {
    async get() {
      return {
        size: bytes.length,
        httpEtag: '"etag"',
        httpMetadata: { contentType: "application/json" },
        body: new ReadableStream({ start(c) { c.enqueue(bytes); c.close(); } }),
        async text() { return manifest; },
      };
    },
    async head() { return null; },
  };
  return { FEED_BUCKET: bucket, FEED_API_TOKEN: LEGACY_TOKEN, AUTH_JWT_SECRET: JWT_SECRET };
}

test("feed gateway accepts valid activation JWTs while keeping the legacy token", async () => {
  const env = feedEnv();
  const now = Math.floor(Date.now() / 1000);
  const validJwt = await signAccessToken(
    { iss: "synoptic-auth", sub: "dev_1", plan: "pro", iat: now, exp: now + 1800 },
    JWT_SECRET
  );
  const expiredJwt = await signAccessToken(
    { iss: "synoptic-auth", sub: "dev_1", plan: "pro", iat: now - 3600, exp: now - 10 },
    JWT_SECRET
  );

  const ok = await worker.fetch(
    new Request("https://api.example/v1/manifest.json", { headers: { Authorization: `Bearer ${validJwt}` } }),
    env
  );
  assert.equal(ok.status, 200);

  const expired = await worker.fetch(
    new Request("https://api.example/v1/manifest.json", { headers: { Authorization: `Bearer ${expiredJwt}` } }),
    env
  );
  assert.equal(expired.status, 401);

  const tampered = await worker.fetch(
    new Request("https://api.example/v1/manifest.json", { headers: { Authorization: `Bearer ${validJwt}x` } }),
    env
  );
  assert.equal(tampered.status, 401);

  const legacy = await worker.fetch(
    new Request("https://api.example/v1/manifest.json", { headers: { Authorization: `Bearer ${LEGACY_TOKEN}` } }),
    env
  );
  assert.equal(legacy.status, 200);

  const jwtOnlyEnv = { ...env, FEED_API_TOKEN: "" };
  assert.equal(
    (await worker.fetch(
      new Request("https://api.example/v1/manifest.json", { headers: { Authorization: `Bearer ${validJwt}` } }),
      jwtOnlyEnv
    )).status,
    200
  );
  assert.equal(
    (await worker.fetch(new Request("https://api.example/v1/manifest.json"), jwtOnlyEnv)).status,
    401
  );

  const authRoute = await worker.fetch(new Request("https://api.example/auth/health"), authEnv());
  assert.equal(authRoute.status, 200);

  const proRoute = await worker.fetch(
    new Request("https://api.example/pro/v1/manifest.json", { headers: { Authorization: `Bearer ${validJwt}` } }),
    env
  );
  assert.equal(proRoute.status, 200);
  const legacyPro = await worker.fetch(
    new Request("https://api.example/pro/v1/manifest.json", { headers: { Authorization: `Bearer ${LEGACY_TOKEN}` } }),
    env
  );
  assert.equal(legacyPro.status, 403);
});

test("allowRebind:false rejects a previously evicted device without kicking the current one", async () => {
  const env = authEnv();
  addCode(env.AUTH_DB, { maxDevices: 1, plan: "pro" });
  const first = await post("/auth/activate", { code: CODE, email: EMAIL, deviceId: "device-aaaaaaaa", deviceName: "Fold5" }, env);
  assert.equal(first.status, 200);
  const second = await post("/auth/activate", { code: CODE, email: EMAIL, deviceId: "device-bbbbbbbb", deviceName: "NewPhone" }, env);
  assert.equal(second.status, 200);
  const secondBody = await second.json();

  // Old device A silently recovers after being evicted by B: must fail and never revoke B.
  const oldRecover = await post(
    "/auth/activate",
    { code: CODE, email: EMAIL, deviceId: "device-aaaaaaaa", allowRebind: false },
    env
  );
  assert.equal(oldRecover.status, 403);
  assert.equal((await oldRecover.json()).error, "device_revoked");
  const bRefresh = await post("/auth/refresh", { refreshToken: secondBody.refreshToken, deviceId: "device-bbbbbbbb" }, env);
  assert.equal(bRefresh.status, 200);
  const activeRows = env.AUTH_DB.db.prepare("SELECT COUNT(*) AS n FROM devices WHERE revoked_at IS NULL").get().n;
  assert.equal(activeRows, 1);
});

test("allowRebind:false blocks a fresh device at the one-device limit without evicting the active one", async () => {
  const env = authEnv();
  addCode(env.AUTH_DB, { maxDevices: 1, plan: "pro" });
  const first = await post("/auth/activate", { code: CODE, email: EMAIL, deviceId: "device-aaaaaaaa" }, env);
  assert.equal(first.status, 200);
  const firstBody = await first.json();

  const fresh = await post(
    "/auth/activate",
    { code: CODE, email: EMAIL, deviceId: "device-cccccccc", allowRebind: false },
    env
  );
  assert.equal(fresh.status, 403);
  assert.equal((await fresh.json()).error, "device_revoked");
  const currentRefresh = await post("/auth/refresh", { refreshToken: firstBody.refreshToken, deviceId: "device-aaaaaaaa" }, env);
  assert.equal(currentRefresh.status, 200);
  const activeRows = env.AUTH_DB.db.prepare("SELECT COUNT(*) AS n FROM devices WHERE revoked_at IS NULL").get().n;
  assert.equal(activeRows, 1);
});

test("allowRebind:true lets an evicted old device return after the 24h cooldown and revokes the current one", async () => {
  const env = authEnv();
  addCode(env.AUTH_DB, { maxDevices: 1, plan: "pro" });
  const a = await post("/auth/activate", { code: CODE, email: EMAIL, deviceId: "device-aaaaaaaa" }, env);
  assert.equal(a.status, 200);
  const b = await post("/auth/activate", { code: CODE, email: EMAIL, deviceId: "device-bbbbbbbb" }, env);
  assert.equal(b.status, 200);
  const bBody = await b.json();

  // Returning immediately to old device A is blocked by the 24h cooldown.
  const early = await post(
    "/auth/activate",
    { code: CODE, email: EMAIL, deviceId: "device-aaaaaaaa", allowRebind: true },
    env
  );
  assert.equal(early.status, 429);
  const earlyBody = await early.json();
  assert.equal(earlyBody.error, "rebind_cooldown");
  assert.ok(earlyBody.nextRebindAt > Date.now());

  // Simulate >24h elapsed since the last rebind.
  env.AUTH_DB.exec(
    "UPDATE activation_codes SET last_rebind_at = ? WHERE id = ?",
    Date.now() - 24 * 60 * 60 * 1000 - 5000,
    "code_test_1"
  );
  const back = await post(
    "/auth/activate",
    { code: CODE, email: EMAIL, deviceId: "device-aaaaaaaa", allowRebind: true },
    env
  );
  assert.equal(back.status, 200);
  const bRefresh = await post("/auth/refresh", { refreshToken: bBody.refreshToken, deviceId: "device-bbbbbbbb" }, env);
  assert.equal(bRefresh.status, 401);
  const row = env.AUTH_DB.db.prepare("SELECT rebind_count FROM activation_codes WHERE id = ?").get("code_test_1");
  assert.equal(row.rebind_count, 2);
});

/** Holds back every answer to a SELECT until as many requests have asked, so that all go on from what was true before. */
function together(db, count, matches) {
  const prepare = db.prepare.bind(db);
  let waiting = [];
  db.prepare = (sql) => {
    const s = prepare(sql);
    if (!matches.test(sql)) return s;
    for (const how of ["first", "all"]) {
      const plain = s[how].bind(s);
      s[how] = async () => {
        const answer = await plain();
        await new Promise((go) => { waiting.push(go); if (waiting.length === count) { waiting.forEach((f) => f()); waiting = []; } });
        return answer;
      };
    }
    return s;
  };
  return () => { db.prepare = prepare; };
}

test("of two requests with one refresh token at the same moment only one gets a new one", async () => {
  const env = authEnv();
  addCode(env.AUTH_DB);
  const first = await (await post("/auth/activate", { code: CODE, email: EMAIL, deviceId: "device-aaaaaaaa" }, env)).json();
  const again = together(env.AUTH_DB, 2, /FROM refresh_tokens rt/);
  const both = await Promise.all([1, 2].map(() => post("/auth/refresh", { refreshToken: first.refreshToken, deviceId: "device-aaaaaaaa" }, env)));
  again();
  assert.deepEqual(both.map((r) => r.status).sort(), [200, 401]);
  assert.equal(env.AUTH_DB.db.prepare("SELECT COUNT(*) AS n FROM refresh_tokens WHERE revoked_at IS NULL").get().n, 1);
});

test("a code for one device takes one of two that come at the same moment, new or in place of another", async () => {
  for (const before of [false, true]) {
    const env = authEnv();
    addCode(env.AUTH_DB, { maxDevices: 1 });
    if (before) assert.equal((await post("/auth/activate", { code: CODE, email: EMAIL, deviceId: "device-00000000" }, env)).status, 200);
    env.AUTH_DB.exec("UPDATE activation_codes SET email_hash = ?", await emailHash(env, EMAIL));
    const again = together(env.AUTH_DB, 2, /SELECT id FROM devices WHERE code_id = \? AND revoked_at IS NULL/);
    const both = await Promise.all(["device-bbbbbbbb", "device-cccccccc"].map((deviceId) => post("/auth/activate", { code: CODE, email: EMAIL, deviceId }, env)));
    again();
    assert.equal(both.filter((r) => r.status === 200).length, 1);
    assert.equal(env.AUTH_DB.db.prepare("SELECT COUNT(*) AS n FROM devices WHERE revoked_at IS NULL").get().n, 1);
  }
});

test("used refresh tokens are deleted after a week, once a day; live ones stay", async () => {
  const db = new D1Mock();
  const env = { AUTH_DB: db, AUTH_JWT_SECRET: JWT_SECRET };
  addCode(db);
  db.exec("INSERT INTO devices (id, code_id, device_hash, bound_at) VALUES ('d1', 'code_test_1', 'h', 0)");
  const now = Date.UTC(2026, 11, 28, 3, 0);
  const day = 86_400_000;
  const add = (hash, expires, revoked) => db.exec(
    "INSERT INTO refresh_tokens (token_hash, device_id, created_at, expires_at, revoked_at) VALUES (?, 'd1', 0, ?, ?)", hash, expires, revoked
  );
  const left = () => db.db.prepare("SELECT token_hash FROM refresh_tokens ORDER BY token_hash").all().map((r) => r.token_hash);
  add("live", now + 100 * day, null);
  add("spent-long-ago", now + 100 * day, now - 8 * day);
  add("spent-lately", now + 100 * day, now - 6 * day);
  add("expired-long-ago", now - 8 * day, null);
  await worker.scheduled({ scheduledTime: now + 12 * 3_600_000 }, env, {});
  assert.equal(left().length, 4);
  await worker.scheduled({ scheduledTime: now }, env, {});
  assert.deepEqual(left(), ["live", "spent-lately"]);
  assert.deepEqual(await deleteSpentTokens({}, now), { skipped: "auth_not_configured" });
});

test("a device gets one trial: three days from the first request, no matter how often it asks", async (t) => {
  const db = new D1Mock();
  const env = { AUTH_DB: db, AUTH_JWT_SECRET: JWT_SECRET };
  const day = 86_400_000;
  const start = Date.UTC(2026, 11, 29);
  t.mock.timers.enable({ apis: ["Date"], now: start });
  const post = async (path, body) => {
    const res = await handleAuthRequest(new Request(`https://api.example/auth/${path}`, { method: "POST", body: JSON.stringify(body) }), env);
    return { status: res.status, ...(await res.json()) };
  };
  const deviceId = "aid_0123456789abcdef";
  const first = await post("trial", { deviceId, deviceName: "Phone" });
  assert.equal(first.status, 200);
  assert.deepEqual([first.trial, first.trialBegun, first.plan, first.licenseExpiresAt], [true, true, "pro", start + 3 * day]);
  assert.equal(db.db.prepare("SELECT expires_at FROM activation_codes WHERE id LIKE 'trial_%'").get().expires_at, start + 3 * day);
  assert.equal((await verifyAccessToken(first.accessToken, JWT_SECRET)).plan, "pro");

  // Old clients send begin:true; it is harmless and never moves the end
  const oldClient = await post("trial", { deviceId, begin: true });
  assert.deepEqual([oldClient.status, oldClient.trialBegun, oldClient.licenseExpiresAt], [200, true, start + 3 * day]);

  // Asking again tomorrow, with or without begin, gives no more days
  t.mock.timers.setTime(start + day);
  let latest = oldClient;
  for (const body of [{ deviceId, begin: true }, { deviceId }]) {
    latest = await post("trial", body);
    assert.deepEqual([latest.trialBegun, latest.licenseExpiresAt], [true, start + 3 * day]);
  }
  const refreshed = await post("refresh", { deviceId, refreshToken: latest.refreshToken });
  assert.deepEqual([refreshed.status, refreshed.licenseExpiresAt], [200, start + 3 * day]);

  t.mock.timers.setTime(start + 3 * day);
  for (const body of [{ deviceId }, { deviceId, begin: true }]) {
    const over = await post("trial", body);
    assert.deepEqual([over.status, over.error], [403, "trial_used"]);
  }
  assert.equal((await post("refresh", { deviceId, refreshToken: refreshed.refreshToken })).status, 401);

  // A later device has its own three days from the moment it asks, and a purchase is a license of its own
  const late = "aid_late_device";
  t.mock.timers.setTime(start + 14 * day);
  const lateFirst = await post("trial", { deviceId: late });
  assert.deepEqual([lateFirst.trialBegun, lateFirst.licenseExpiresAt], [true, start + 17 * day]);
  const lateAgain = await post("trial", { deviceId: late, begin: true });
  assert.deepEqual([lateAgain.trialBegun, lateAgain.licenseExpiresAt], [true, start + 17 * day]);

  addCode(db);
  const bought = await post("activate", { deviceId, email: EMAIL, code: CODE });
  assert.deepEqual([bought.status, bought.licenseExpiresAt, bought.trial], [200, null, undefined]);
  const id = db.db.prepare("SELECT code_hash FROM activation_codes WHERE note = 'trial' LIMIT 1").get().code_hash;
  assert.equal((await post("activate", { deviceId, email: EMAIL, code: id })).status, 400);
  assert.equal((await post("trial", { deviceId: "x" })).error, "invalid_device");
  assert.equal((await handleAuthRequest(new Request("https://api.example/auth/trial"), env)).status, 405);
});

test("a trial is counted once: refresh keeps the end, caps TTL and repeated trial revokes old refresh tokens", async (t) => {
  const db = new D1Mock();
  const env = { AUTH_DB: db, AUTH_JWT_SECRET: JWT_SECRET };
  const day = 86_400_000;
  const start = Date.UTC(2026, 11, 29);
  t.mock.timers.enable({ apis: ["Date"], now: start });
  const post = async (path, body) => {
    const res = await handleAuthRequest(new Request(`https://api.example/auth/${path}`, { method: "POST", body: JSON.stringify(body) }), env);
    return { status: res.status, ...(await res.json()) };
  };
  const deviceId = "aid_auto_refresh";
  const first = await post("trial", { deviceId });
  const rowDeviceId = db.db.prepare("SELECT id FROM devices WHERE code_id LIKE 'trial_%' LIMIT 1").get()?.id;
  assert.ok(rowDeviceId);

  t.mock.timers.setTime(start + 29 * 60 * 1000);
  const early = await post("refresh", { deviceId, refreshToken: first.refreshToken });
  assert.deepEqual([early.status, early.licenseExpiresAt], [200, start + 3 * day]);
  assert.equal((await post("refresh", { deviceId, refreshToken: first.refreshToken })).status, 401);
  for (const row of db.db.prepare("SELECT expires_at FROM refresh_tokens WHERE device_id = ? AND revoked_at IS NULL").all(rowDeviceId)) {
    assert.ok(row.expires_at <= start + 3 * day);
  }

  t.mock.timers.setTime(start + day);
  const again = await post("trial", { deviceId, begin: true });
  assert.deepEqual([again.status, again.trialBegun, again.licenseExpiresAt], [200, true, start + 3 * day]);
  assert.equal((await post("refresh", { deviceId, refreshToken: early.refreshToken })).status, 401);
  const next = await post("refresh", { deviceId, refreshToken: again.refreshToken });
  assert.deepEqual([next.status, next.licenseExpiresAt], [200, start + 3 * day]);
  for (const row of db.db.prepare("SELECT expires_at FROM refresh_tokens WHERE device_id = ? AND revoked_at IS NULL").all(rowDeviceId)) {
    assert.ok(row.expires_at <= start + 3 * day);
  }

  t.mock.timers.setTime(start + 3 * day);
  assert.equal((await post("refresh", { deviceId, refreshToken: next.refreshToken })).status, 401);
  assert.equal((await post("trial", { deviceId })).status, 403);
});

test("an unbound code binds only one email under a concurrent first activation", async () => {
  class RacingD1 extends D1Mock {
    prepare(sql) {
      const adapter = super.prepare(sql);
      if (!this.raced && sql.startsWith("UPDATE activation_codes SET email_hash")) {
        adapter.run = async () => {
          this.raced = true;
          // Another first activation bound a different email before this update ran
          this.exec(
            "UPDATE activation_codes SET email_hash = ? WHERE id = ?",
            await emailHash(env, "other@example.com"),
            "code_race_1"
          );
          return { success: true, meta: { changes: 0 } };
        };
      }
      return adapter;
    }
  }
  const db = new RacingD1();
  const env = { AUTH_DB: db, AUTH_JWT_SECRET: JWT_SECRET };
  addCode(db, { id: "code_race_1", code: "SW-RACE-2345-6789" });
  const res = await post(
    "/auth/activate",
    { code: "SW-RACE-2345-6789", email: EMAIL, deviceId: "device-race-1" },
    env
  );
  assert.equal(res.status, 403);
  assert.equal((await res.json()).error, "email_mismatch");
  assert.equal(db.db.prepare("SELECT email_hash FROM activation_codes WHERE id = ?").get("code_race_1").email_hash,
    await emailHash(env, "other@example.com"));
});

test("a network starts twenty trials a day; those it has go on, and others are not touched", async (t) => {
  assert.deepEqual(
    ["203.0.113.7", "::ffff:203.0.113.7", "2001:0db8:1:2:3:4:5:6", "2001:db8:1:2::9", "2001:db8::1", "::1", "", null].map(networkOf),
    ["203.0.113.7", "203.0.113.7", "2001:db8:1:2", "2001:db8:1:2", "2001:db8:0:0", "0:0:0:0", "", ""]
  );
  const db = new D1Mock();
  const env = { AUTH_DB: db, AUTH_JWT_SECRET: JWT_SECRET };
  const start = Date.UTC(2026, 11, 29);
  t.mock.timers.enable({ apis: ["Date"], now: start });
  const ask = async (n, ip = "203.0.113.7") => (await handleAuthRequest(new Request("https://api.example/auth/trial", {
    method: "POST", headers: { "CF-Connecting-IP": ip }, body: JSON.stringify({ deviceId: `device-${n}` }),
  }), env)).status;
  for (let n = 1; n <= 20; n++) assert.equal(await ask(n), 200);
  assert.equal(await ask(21), 429);
  assert.equal(db.db.prepare("SELECT COUNT(*) AS n FROM activation_codes").get().n, 20);
  assert.equal(await ask(3), 200);
  assert.equal(await ask(21, "203.0.113.8"), 200);
  assert.ok(!JSON.stringify(db.db.prepare("SELECT * FROM trial_claims").all()).includes("203.0"));
  t.mock.timers.setTime(start + 86_400_000);
  assert.equal(await ask(22), 200);
  await deleteSpentTokens(env, start + 2 * 86_400_000);
  assert.equal(db.db.prepare("SELECT COUNT(*) AS n FROM trial_claims").get().n, 1);
  // Without the table the network limit cannot be checked: fail closed instead of silently skipping it
  db.exec("DROP TABLE trial_claims");
  const unavailable = await handleAuthRequest(new Request("https://api.example/auth/trial", {
    method: "POST", headers: { "CF-Connecting-IP": "203.0.113.7" }, body: JSON.stringify({ deviceId: "device-23" }),
  }), env);
  assert.equal(unavailable.status, 503);
  assert.equal((await unavailable.json()).error, "trial_limit_unavailable");
});

test("the open doors have a limit for each network; the weather has none, and a silent limit keeps nobody out", async () => {
  const asked = [];
  const limited = (allow) => ({ ...authEnv(), DOOR_LIMIT: { limit: async ({ key }) => { asked.push(key); if (allow === null) throw new Error("down"); return { success: allow }; } } });
  const go = (path, method, env, ip) => worker.fetch(new Request(`https://api.example${path}`, { method, headers: { "Content-Type": "application/json", "CF-Connecting-IP": ip }, body: method === "POST" ? JSON.stringify({ deviceId: "device-aaaaaaaa" }) : undefined }), env, {});
  for (const path of ["/auth/guest", "/auth/trial", "/auth/activate", "/auth/refresh", "/afdian/webhook"]) {
    const r = await go(path, "POST", limited(false), "203.0.113.7");
    assert.deepEqual([r.status, (await r.json()).error, r.headers.get("Retry-After")], [429, "too_many_requests", "60"], path);
  }
  assert.equal((await go("/auth/guest", "POST", limited(true), "2001:db8:1:2:3:4:5:6")).status, 200);
  assert.equal((await go("/auth/guest", "POST", limited(null), "203.0.113.7")).status, 200);
  assert.deepEqual([asked[0], asked.at(-2)], ["203.0.113.7", "2001:db8:1:2"]);
  const before = asked.length;
  assert.equal((await go("/v1/health", "GET", limited(false), "203.0.113.7")).status, 200);
  assert.equal(asked.length, before);
});

test("Creem license keys activate, validate, move devices and reject other products", async () => {
  const env = {
    ...authEnv(),
    CREEM_PRODUCT_ID: "prod_test",
    CREEM_STORE_ID: "sto_test",
    CREEM_API_BASE: "https://creem.test",
  };
  const KEY = "ABCDE-FGHIJ-KLMNO-PQRST-UVWXY";
  const licenses = new Map();
  const calls = [];
  const licenseFor = (key, product = "prod_test", status) => {
    const entry = licenses.get(key);
    if (!entry) return null;
    return {
      id: "lk_test",
      object: "license",
      mode: "live",
      product_id: entry.product,
      store_id: "sto_test",
      status: status || entry.status || "active",
      key,
      activation: entry.instance ? 1 : 0,
      activation_limit: 1,
      expires_at: null,
      created_at: new Date().toISOString(),
      instance: entry.instance
        ? {
            id: entry.instance,
            object: "license-instance",
            mode: "live",
            name: "test",
            status: entry.instanceStatus,
            created_at: new Date().toISOString(),
          }
        : null,
    };
  };
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const action = String(url).split("/").pop();
    const body = JSON.parse(init.body || "{}");
    calls.push({ action, body });
    const respond = (status, data) =>
      new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json" } });
    if (action === "activate") {
      const entry = licenses.get(body.key);
      if (!entry) return respond(404, { status: 404, error: "Bad Request", message: ["License key not found"] });
      if (entry.product !== "prod_test") {
        if (!entry.instance || entry.instanceStatus !== "active") {
          entry.instance = "lki_other";
          entry.instanceStatus = "active";
          return respond(200, licenseFor(body.key));
        }
        return respond(400, { status: 400, error: "Bad Request", message: ["Activation limit reached"] });
      }
      if (entry.instance && entry.instanceStatus === "active") {
        return respond(400, { status: 400, error: "Bad Request", message: ["Activation limit reached"] });
      }
      entry.instance = `lki_${calls.length}`;
      entry.instanceStatus = "active";
      return respond(200, licenseFor(body.key));
    }
    if (action === "validate") {
      const entry = licenses.get(body.key);
      if (!entry) return respond(404, { status: 404, error: "Bad Request", message: ["License key not found"] });
      if (body.instance_id && entry.instance && body.instance_id !== entry.instance) {
        return respond(404, { status: 404, error: "Bad Request", message: ["License instance not found"] });
      }
      return respond(200, licenseFor(body.key));
    }
    if (action === "deactivate") {
      const entry = licenses.get(body.key);
      if (!entry) return respond(404, { status: 404, error: "Bad Request", message: ["License key not found"] });
      if (entry.instance && entry.instance === body.instance_id && entry.instanceStatus === "active") {
        entry.instanceStatus = "deactivated";
        return respond(200, licenseFor(body.key));
      }
      return respond(400, { status: 400, error: "Bad Request", message: ["License instance is not active"] });
    }
    return respond(404, { status: 404, message: ["Not found"] });
  };
  try {
    licenses.set(KEY, { product: "prod_test", instance: null, instanceStatus: null });

    // A key without hyphens is normalized, and no email is needed for a Creem key.
    const first = await post("/auth/activate", { code: KEY.replaceAll("-", "").toLowerCase(), deviceId: "device-aaaaaaaa", deviceName: "Fold5" }, env);
    assert.equal(first.status, 200, JSON.stringify(await first.clone().json()));
    const firstBody = await first.json();
    assert.equal(firstBody.plan, "pro");
    assert.ok((await verifyAccessToken(firstBody.accessToken, JWT_SECRET))?.plan === "pro");
    assert.equal(calls.filter((c) => c.action === "activate").length, 1);
    const row = env.AUTH_DB.db.prepare("SELECT * FROM activation_codes").get();
    assert.equal(row.note, "creem");
    assert.equal(row.creem_instance_id, licenses.get(KEY).instance);

    // Asking again on the same device validates the stored instance and does not create another activation.
    calls.length = 0;
    const again = await post("/auth/activate", { code: KEY, deviceId: "device-aaaaaaaa", allowRebind: false }, env);
    assert.equal(again.status, 200);
    assert.equal(calls.filter((c) => c.action === "activate").length, 0);
    assert.ok(calls.some((c) => c.action === "validate" && c.body.instance_id === row.creem_instance_id));

    // Silent recovery on another device never kicks out the active one.
    const stolen = await post("/auth/activate", { code: KEY, deviceId: "device-bbbbbbbb", allowRebind: false }, env);
    assert.equal(stolen.status, 403);
    assert.equal((await stolen.json()).error, "device_revoked");
    assert.equal(licenses.get(KEY).instance, row.creem_instance_id);

    // Typing the key on another device moves it: Creem's old activation is freed, old tokens stop working.
    const moved = await post("/auth/activate", { code: KEY, deviceId: "device-bbbbbbbb", deviceName: "Mac", allowRebind: true }, env);
    assert.equal(moved.status, 200);
    const oldRefresh = await post("/auth/refresh", { refreshToken: firstBody.refreshToken, deviceId: "device-aaaaaaaa" }, env);
    assert.equal(oldRefresh.status, 401);
    assert.equal(env.AUTH_DB.db.prepare("SELECT COUNT(*) AS n FROM devices WHERE revoked_at IS NULL").get().n, 1);
    assert.notEqual(licenses.get(KEY).instance, row.creem_instance_id);

    // Returning to the old device also works and moves the key back.
    const back = await post("/auth/activate", { code: KEY, deviceId: "device-aaaaaaaa", allowRebind: true }, env);
    assert.equal(back.status, 200);

    // A key from another product or another store is refused before it can be activated.
    const OTHER = "ZZZZZ-YYYYY-XXXXX-WWWWW-VVVVV";
    licenses.set(OTHER, { product: "prod_other", instance: null, instanceStatus: null });
    const foreign = await post("/auth/activate", { code: OTHER, deviceId: "device-cccccccc" }, env);
    assert.equal(foreign.status, 400);
    assert.equal((await foreign.json()).error, "invalid_code");
    assert.equal(licenses.get(OTHER).instance, null);

    // A disabled key is refused, even for a device that had it before.
    licenses.get(KEY).status = "disabled";
    const disabled = await post("/auth/activate", { code: KEY, deviceId: "device-aaaaaaaa", allowRebind: false }, env);
    assert.equal(disabled.status, 400);
    assert.equal((await disabled.json()).error, "invalid_code");
    licenses.get(KEY).status = "active";

    // An unknown key is just an invalid code.
    const missing = await post("/auth/activate", { code: "NOPE-NOPE-NOPE-NOPE-NOPE", deviceId: "device-dddddddd" }, env);
    assert.equal(missing.status, 400);
    assert.equal((await missing.json()).error, "invalid_code");

    // Creem being down or rate limiting keeps the customer on the last good answer (503 -> app's retry wording).
    globalThis.fetch = async () => new Response("{}", { status: 429 });
    const limited = await post("/auth/activate", { code: "NEWKEY-NEWKE-NEWKE-NEWKE-NEWKE", deviceId: "device-eeeeeeee" }, env);
    assert.equal(limited.status, 503);
    assert.equal((await limited.json()).error, "license_unavailable");
  } finally {
    globalThis.fetch = realFetch;
  }
});

/** Creem with one key in it. */
function creem(KEY) {
  const at = { status: "active", instance: null, live: true, up: true, calls: [] };
  const answer = () => ({ product_id: "prod_test", store_id: "sto_test", status: at.status, key: KEY, expires_at: null, instance: at.instance ? { id: at.instance, status: at.live ? "active" : "deactivated" } : null });
  at.fetch = async (url, init) => {
    const action = String(url).split("/").pop(), body = JSON.parse(init.body); at.calls.push({ action, body });
    const say = (status, data) => new Response(JSON.stringify(data), { status });
    if (!at.up) return say(503, {});
    if (body.key !== KEY) return say(404, { message: ["not found"] });
    if (action === "activate") { if (at.instance && at.live) return say(400, { message: ["Activation limit reached"] }); at.instance = `lki_${at.calls.length}`; at.live = true; return say(200, answer()); }
    if (action === "deactivate") { at.live = false; return say(200, answer()); }
    return body.instance_id && body.instance_id !== at.instance ? say(404, {}) : say(200, answer());
  };
  return at;
}
/** What the app does when a token has run out (licence.rs): it renews, and where that is refused it asks with the key itself. */
async function renew(env, had, KEY, deviceId) {
  const r = await post("/auth/refresh", { refreshToken: had.refreshToken, deviceId }, env); if (r.status === 200) return { how: "renewed", ...(await r.json()) };
  assert.equal(r.status, 401); const a = await post("/auth/activate", { code: KEY, email: "", deviceId, allowRebind: false }, env);
  return a.status === 200 ? { how: "asked again", ...(await a.json()) } : { how: a.status === 503 ? "cannot be checked" : "gone", error: (await a.json()).error };
}

test("a refunded Creem key ends within a day, a good one goes on, and nobody pays for an outage", async () => {
  const env = { ...authEnv(), CREEM_PRODUCT_ID: "prod_test", CREEM_STORE_ID: "sto_test", CREEM_API_BASE: "https://creem.test" }, KEY = "ABCDE-FGHIJ-KLMNO-PQRST-UVWXY", D = "device-aaaaaaaa";
  const shop = creem(KEY), real = globalThis.fetch, hours = (h) => env.AUTH_DB.db.prepare("UPDATE activation_codes SET creem_checked_at = ?").run(Date.now() - h * 3600e3); globalThis.fetch = shop.fetch;
  try {
    let t = await (await post("/auth/activate", { code: KEY, deviceId: D, deviceName: "Anna's Pixel" }, env)).json(); assert.equal(t.plan, "pro");
    // Creem is not told whose device it is
    assert.ok(!JSON.stringify(shop.calls).includes("Anna") && !JSON.stringify(shop.calls).includes(D));
    shop.calls.length = 0; t = await renew(env, t, KEY, D); assert.equal(t.how, "renewed"); assert.equal(shop.calls.length, 0);
    // A day later: once to Creem, and then again a day without
    hours(21); t = await renew(env, t, KEY, D); assert.equal(t.how, "asked again"); assert.deepEqual(shop.calls.map((c) => c.action), ["validate"]);
    t = await renew(env, t, KEY, D); assert.equal(t.how, "renewed"); assert.equal(shop.calls.length, 1);
    // Creem is down: for some days it goes on, and then it says that it cannot be checked, which is not that the key is bad
    shop.up = false; hours(48); t = await renew(env, t, KEY, D); assert.equal(t.how, "asked again");
    hours(8 * 24); assert.equal((await renew(env, t, KEY, D)).how, "cannot be checked");
    shop.up = true; t = await renew(env, t, KEY, D); assert.equal(t.how, "asked again");
    // Bought before this was looked at: nothing is known, so it is asked
    env.AUTH_DB.db.prepare("UPDATE activation_codes SET creem_checked_at = NULL").run(); t = await renew(env, t, KEY, D); assert.equal(t.how, "asked again");
    // Money back, key disabled
    shop.status = "disabled"; t = await renew(env, t, KEY, D); assert.equal(t.how, "renewed"); hours(21);
    const end = await renew(env, t, KEY, D); assert.equal(end.how, "gone"); assert.equal(end.error, "invalid_code");
    assert.equal((await renew(env, t, KEY, D)).how, "gone");
    // Disabled by mistake and enabled again
    shop.status = "active"; assert.equal((await renew(env, t, KEY, D)).how, "asked again");
  } finally { globalThis.fetch = real; }
});

test("the other codes are renewed as ever, without a word to Creem", async () => {
  const env = { ...authEnv(), CREEM_PRODUCT_ID: "prod_test", CREEM_STORE_ID: "sto_test", CREEM_API_BASE: "https://creem.test" }; let asked = 0; const real = globalThis.fetch; globalThis.fetch = async () => { asked++; return new Response("{}", { status: 500 }); };
  try { addCode(env.AUTH_DB); const t = await (await post("/auth/activate", { code: CODE, email: EMAIL, deviceId: "device-aaaaaaaa" }, env)).json(); assert.equal((await post("/auth/refresh", { refreshToken: t.refreshToken, deviceId: "device-aaaaaaaa" }, env)).status, 200); assert.equal(asked, 0); } finally { globalThis.fetch = real; }
});
