import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import worker from "./api-worker.js";
import { buildStats, handleStatsRequest, platformOf } from "./stats-service.js";

const schema = readFileSync(new URL("./auth-schema.sql", import.meta.url), "utf8");
const NOW = Date.now();
const HOUR = 3_600_000;
const DAY = 86_400_000;
const TOKEN = "a".repeat(64);

class D1Mock {
  constructor() {
    this.db = new DatabaseSync(":memory:");
    this.db.exec(schema);
  }
  prepare(sql) {
    const statement = this.db.prepare(sql);
    return {
      bind(...values) {
        return {
          async first() { return statement.get(...values) ?? null; },
          async all() { return { results: statement.all(...values) }; },
          async run() { const info = statement.run(...values); return { success: true, meta: { changes: Number(info.changes) } }; },
        };
      },
      async first() { return statement.get() ?? null; },
      async all() { return { results: statement.all() }; },
      async run() { const info = statement.run(); return { success: true, meta: { changes: Number(info.changes) } }; },
    };
  }
  exec(sql, ...params) { return this.db.prepare(sql).run(...params); }
  insert(sql, ...params) { this.db.prepare(sql).run(...params); }
}

function displayCode(hash) {
  return "D-" + createHash("sha256").update("synoptic-display:" + hash).digest("hex").slice(0, 8).toUpperCase();
}

function bucket(latest = { android: { versionName: "1.0.48", size: 1234, sha256: "b".repeat(64) }, mac: { versionName: "1.0.47", size: 4321, sha256: "c".repeat(64) } }) {
  return {
    async get(key) {
      const value = key === "planet/latest.json" ? latest.android : key === "planet/latest-mac.json" ? latest.mac : null;
      if (!value) return null;
      const text = JSON.stringify(value);
      return { async text() { return text; } };
    },
  };
}

function seed(db) {
  const hourNow = new Date(NOW).toISOString().slice(0, 13) + ":00Z";
  const oldHour = new Date(NOW - 10 * DAY).toISOString().slice(0, 13) + ":00Z";
  const ancientHour = new Date(NOW - 40 * DAY).toISOString().slice(0, 13) + ":00Z";
  const fiveDaysAgo = new Date(NOW - 5 * DAY).toISOString().slice(0, 13) + ":00Z";
  db.insert("INSERT INTO download_counts (hour, platform, version, count) VALUES (?, ?, ?, ?)", hourNow, "android", "1.0.48", 3);
  db.insert("INSERT INTO download_counts (hour, platform, version, count) VALUES (?, ?, ?, ?)", fiveDaysAgo, "mac", "1.0.48", 1);
  db.insert("INSERT INTO download_counts (hour, platform, version, count) VALUES (?, ?, ?, ?)", oldHour, "mac", "1.0.47", 2);
  db.insert("INSERT INTO download_counts (hour, platform, version, count) VALUES (?, ?, ?, ?)", ancientHour, "android", "1.0.47", 5);

  db.insert(
    "INSERT INTO activation_codes (id, code_hash, plan, max_devices, expires_at, revoked_at, note, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    "trial_h1", "secret-code-hash-trial", "pro", 1, NOW + 2 * DAY, null, "trial", NOW - 2 * HOUR
  );
  db.insert(
    "INSERT INTO devices (id, code_id, device_hash, device_name, bound_at, last_seen_at, revoked_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
    "dev_trial", "trial_h1", "shared-device-hash", "OPPO PCNM00", NOW - 2 * HOUR, NOW - 10 * 60_000, null
  );
  db.insert(
    "INSERT INTO activation_codes (id, code_hash, plan, max_devices, expires_at, revoked_at, note, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    "creem_c1", "secret-code-hash-creem", "pro", 1, null, null, "creem", NOW - DAY
  );
  db.insert(
    "INSERT INTO devices (id, code_id, device_hash, device_name, bound_at, last_seen_at, revoked_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
    "dev_creem", "creem_c1", "shared-device-hash", "Mac", NOW - DAY, NOW - 2 * 60_000, null
  );
  db.insert(
    "INSERT INTO activation_codes (id, code_hash, plan, max_devices, expires_at, revoked_at, note, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    "code_af1", "secret-code-hash-af1", "pro", 1, null, null, "afdian:order-secret-abc", NOW - 3 * HOUR
  );
  db.insert(
    "INSERT INTO devices (id, code_id, device_hash, device_name, bound_at, last_seen_at, revoked_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
    "dev_af1", "code_af1", "hash-af-gamma", "samsung SM-F9710", NOW - 3 * HOUR, NOW - 40 * 60_000, null
  );
  db.insert(
    "INSERT INTO activation_codes (id, code_hash, plan, max_devices, redeem_by, revoked_at, note, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    "code_af2", "secret-code-hash-af2", "pro", 1, NOW + 10 * DAY, null, "afdian:order-secret-def", NOW - HOUR
  );
  db.insert(
    "INSERT INTO afdian_orders (out_trade_no, user_id, email_hash, status, code_id, attempts, created_at, updated_at, message_sent_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
    "TRADE-SECRET-999", "USER-SECRET-111", "secret-email-hash-af", "fulfilled", "code_af2", 1, NOW - HOUR, NOW - HOUR, NOW - HOUR + 5_000
  );
  db.insert(
    "INSERT INTO afdian_orders (out_trade_no, user_id, email_hash, status, code_id, attempts, created_at, updated_at, message_sent_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
    "TRADE-SECRET-888", "USER-SECRET-222", "secret-email-hash-af1", "fulfilled", "code_af1", 1, NOW - 3 * HOUR, NOW - 3 * HOUR, NOW - 3 * HOUR + 5_000
  );
  db.insert(
    "INSERT INTO activation_codes (id, code_hash, plan, max_devices, revoked_at, note, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
    "code_d1", "secret-code-hash-direct", "pro", 1, null, "direct:secret-direct", NOW - 5 * DAY
  );
  db.insert("INSERT INTO refresh_tokens (token_hash, device_id, created_at, expires_at, revoked_at) VALUES (?, ?, ?, ?, ?)", "TOKEN-SECRET-HASH-1", "dev_creem", NOW - 1000, NOW + DAY, null);
  db.insert("INSERT INTO refresh_tokens (token_hash, device_id, created_at, expires_at, revoked_at) VALUES (?, ?, ?, ?, ?)", "TOKEN-SECRET-HASH-2", "dev_af1", NOW - 1000, NOW - 10, null);
  db.insert("INSERT INTO refresh_tokens (token_hash, device_id, created_at, expires_at, revoked_at) VALUES (?, ?, ?, ?, ?)", "TOKEN-SECRET-HASH-3", "dev_trial", NOW - 1000, NOW + DAY, NOW - 5);
}

function makeEnv(extra = {}) {
  const db = new D1Mock();
  seed(db);
  return { AUTH_DB: db, STATS_API_TOKEN: TOKEN, DOWNLOAD_BUCKET: bucket(), ...extra };
}

function limiter(most) {
  const seen = new Map();
  return { seen, async limit({ key }) { const n = (seen.get(key) || 0) + 1; seen.set(key, n); return { success: n <= most }; } };
}

const admin = (path, init = {}, env = makeEnv()) => worker.fetch(new Request("https://api.synoptic.page" + path, init), env);
const bearer = (env, method = "GET", path = "/admin/stats") => admin(path, { method, headers: { Authorization: `Bearer ${env.STATS_API_TOKEN}` } }, env);

test("admin/stats fails closed without a long STATS_API_TOKEN and is rate limited before auth", async () => {
  assert.equal((await admin("/admin/stats", {}, makeEnv({ STATS_API_TOKEN: "" }))).status, 404);
  assert.equal((await admin("/admin/stats", {}, makeEnv({ STATS_API_TOKEN: "short" }))).status, 404);
  assert.equal((await admin("/admin/other", {}, makeEnv())).status, 404);

  const env = makeEnv({ ADMIN_LIMIT: limiter(2) });
  const codes = [];
  for (let i = 0; i < 3; i++) codes.push((await admin("/admin/stats", {}, env)).status);
  assert.deepEqual(codes, [401, 401, 429]);
  const limited = await admin("/admin/stats", {}, env);
  assert.equal(limited.status, 429);
  assert.equal(limited.headers.get("Retry-After"), "60");
});

test("admin/stats requires a Bearer token (query strings never count) and only GET/HEAD", async () => {
  const env = makeEnv();
  assert.equal((await admin("/admin/stats?token=" + TOKEN, {}, env)).status, 401);
  assert.equal((await admin("/admin/stats", { headers: { Authorization: "Bearer wrong" } }, env)).status, 401);
  assert.equal((await admin("/admin/stats", { method: "POST", headers: { Authorization: `Bearer ${TOKEN}` } }, env)).status, 405);

  const ok = await bearer(env);
  assert.equal(ok.status, 200);
  for (const [name, value] of [["Content-Type", "application/json; charset=utf-8"], ["Cache-Control", "no-store"], ["X-Content-Type-Options", "nosniff"], ["Referrer-Policy", "no-referrer"]]) {
    assert.equal(ok.headers.get(name), value, name);
  }
  assert.equal(ok.headers.get("Access-Control-Allow-Origin"), null);

  const head = await bearer(env, "HEAD");
  assert.equal(head.status, 200);
  assert.equal(await head.text(), "");
});

test("stats response is aggregate/anonymous only and consistent with stats.py", async () => {
  const env = makeEnv();
  const response = await bearer(env);
  const body = await response.json();
  assert.equal(body.version, 1);
  assert.equal(body.privacy_note, "aggregate_and_anonymous_only");
  assert.equal(typeof body.generated_at_ms, "number");
  assert.match(body.generated_at, /\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} UTC$/);
  assert.ok(body.notes.creem_purchase_sent.includes("Creem"));
  assert.deepEqual(Object.keys(body.downloads.latest), ["android", "mac", "windows", "linux"]);
  assert.equal(body.downloads.latest.android.version, "1.0.48");
  assert.equal(body.downloads.latest.mac.version, "1.0.47");
  assert.equal(body.downloads.today, 3);
  assert.equal(body.downloads.today_by_platform.android, 3);
  assert.equal(body.downloads.total, 11);
  assert.equal(body.downloads.last_30d, 6);
  assert.equal(body.downloads.recent.length, 1);
  assert.ok(body.downloads.recent.every((r) => ["hour", "platform", "version", "count"].every((k) => k in r) && Object.keys(r).length === 4));

  assert.equal(body.trials.total, 1);
  assert.equal(body.trials.active, 1);
  assert.equal(body.trials.converted_to_paid, 1);
  assert.deepEqual(body.trials.by_platform, { "Android": 1 });
  assert.equal(body.activations.Creem.codes, 1);
  assert.equal(body.activations.Creem.active_devices, 1);
  assert.equal(body.activations.Afdian.codes, 2);
  assert.equal(body.activations.Afdian.activated_codes, 1);
  assert.equal(body.activations.Afdian.unactivated_codes, 1);
  assert.equal(body.activations.Direct.codes, 1);
  assert.equal(body.connections.active_devices, 3);
  assert.equal(body.connections.active_refresh_tokens, 1);
  assert.equal(body.connections.seen_5m, 1);
  assert.equal(body.connections.seen_35m, 2);
  assert.equal(body.connections.seen_24h, 3);
  assert.equal(body.connections.seen_7d, 3);

  assert.equal(body.records_total, 5);
  assert.equal(body.records.length, 5);
  const trial = body.records.find((r) => r.is_trial);
  const creem = body.records.find((r) => r.kind === "Creem");
  const afdian = body.records.find((r) => r.kind === "Afdian" && r.status === "待激活");
  const activatedAfdian = body.records.find((r) => r.kind === "Afdian" && r.status === "活跃");
  assert.equal(trial.device_code, displayCode("shared-device-hash"));
  assert.equal(creem.device_code, displayCode("shared-device-hash"));
  assert.equal(creem.purchase_sent_unavailable, true);
  assert.equal(creem.purchase_at, null);
  assert.equal(trial.purchase_sent_unavailable, false);
  assert.equal(afdian.device_code, "—");
  assert.equal(afdian.purchase_sent_unavailable, false);
  assert.equal(afdian.purchase_at > 0, true);
  assert.equal(afdian.sent_at - afdian.purchase_at, 5000);
  assert.equal(activatedAfdian.bound_at > 0, true);
  assert.deepEqual(
    ["kind", "status", "device_code", "device_name", "platform", "purchase_at", "sent_at", "code_created_at", "bound_at", "last_seen_at", "expires_at", "is_trial", "purchase_sent_unavailable"].sort(),
    Object.keys(trial).sort()
  );
  assert.equal(Object.keys(body.records[0]).length, 13);

  const text = JSON.stringify(body);
  for (const forbidden of ["email_hash", "code_hash", "out_trade_no", "user_id", "creem_instance_id", "token_hash", "device_hash", "secret-code-hash", "secret-email-hash", "TRADE-SECRET", "USER-SECRET", "TOKEN-SECRET", "shared-device-hash", "order-secret-abc", "order-secret-def", "direct:secret-direct", "afdian:"]) {
    assert.ok(!text.includes(forbidden), "response leaked: " + forbidden);
  }
});

test("stats supports pagination, download_hours, filters and HEAD/GET edge parameters", async () => {
  const env = makeEnv();
  const page = await (await bearer(env, "GET", "/admin/stats?recent=2&offset=1&download_hours=1")).json();
  assert.equal(page.records_limit, 2);
  assert.equal(page.records_offset, 1);
  assert.equal(page.records.length, 2);
  assert.equal(page.records_total, 5);
  assert.equal(page.has_more, true);
  assert.equal(page.downloads.recent.length, 1);
  assert.equal(page.downloads.recent[0].platform, "android");

  const last = await (await bearer(env, "GET", "/admin/stats?recent=2&offset=4")).json();
  assert.equal(last.records.length, 1);
  assert.equal(last.has_more, false);

  const clamped = await (await bearer(env, "GET", "/admin/stats?recent=999&offset=-5&download_hours=999")).json();
  assert.equal(clamped.records_limit, 200);
  assert.equal(clamped.records_offset, 0);
  assert.equal(clamped.records.length, 5);

  const badLatest = await buildStats({ ...env, DOWNLOAD_BUCKET: { async get() { throw new Error("r2 down"); } } });
  assert.deepEqual(badLatest.downloads.latest, { android: null, mac: null, windows: null, linux: null });
});

test("existing worker routes stay intact beside /admin", async () => {
  const env = makeEnv();
  const health = await worker.fetch(new Request("https://api.synoptic.page/auth/health"), env);
  assert.equal(health.status, 200);
  assert.deepEqual(await health.json(), { ok: true, service: "synoptic-auth" });
  assert.equal((await handleStatsRequest(new Request("https://api.synoptic.page/admin/stats"), env)).status, 401);
});

test("the four systems are told apart by what a device calls itself", () => {
  for (const [name, want] of [["Mac", "Mac"], ["Windows", "Windows"], ["Linux", "Linux"], ["samsung SM-F976N", "Android"], ["", "Unknown"], [null, "Unknown"]]) assert.equal(platformOf(name), want, String(name));
});
