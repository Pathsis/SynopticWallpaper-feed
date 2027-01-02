import assert from "node:assert/strict";
import test from "node:test";
import site from "./legal-worker.js";

const list = (v) => JSON.stringify({ versionName: v, size: 10, sha256: "a".repeat(64), notes: "<b>" });
const store = (o = { "planet/synoptic-planet.apk": "0123456789", "planet/synoptic-planet.dmg": "abcdefghij", "planet/latest.json": list("1.0.47"), "planet/latest-mac.json": list("1.0.47"), "synopticwallpaper-direct.apk": "old", "planet/secret": "secret" }) => {
  const asked = []; const head = (k) => { asked.push(k); return o[k] === undefined ? null : { size: o[k].length, httpEtag: `"${k}"`, etag: k }; };
  return { asked, async head(k) { return head(k); }, async get(k, how) { const h = head(k); if (!h) return null; const b = how?.range ? o[k].slice(how.range.offset, how.range.offset + how.range.length) : o[k]; return { ...h, body: b, json: async () => JSON.parse(o[k]) }; } };
};
const ask = (path, init, s = store()) => site.fetch(new Request(`https://synoptic.page${path}`, init), { DOWNLOADS: s });

test("the two packages, under the name of their version", async () => {
  for (const [p, name, body] of [["/download/android", "Synoptic-Planet-1.0.47.apk", "0123456789"], ["/download/mac", "Synoptic-Planet-1.0.47.dmg", "abcdefghij"]]) { const r = await ask(p); assert.equal(r.status, 200); assert.match(r.headers.get("Content-Disposition"), new RegExp(name)); assert.equal(await r.text(), body); }
});
test("goes on where it broke off", async () => {
  const r = await ask("/download/android", { headers: { Range: "bytes=4-" } }); assert.equal(r.status, 206); assert.equal(r.headers.get("Content-Range"), "bytes 4-9/10"); assert.equal(await r.text(), "456789");
  assert.equal((await ask("/download/android", { headers: { Range: "bytes=50-" } })).status, 416);
});
test("nothing else of the store can be had", async () => {
  for (const p of ["/download/secret", "/download/../planet/secret", "/download/android/../secret", "/download/%2e%2e/planet/secret", "/download/direct", "/download/planet/secret", "/download/", "/download", "/download/constructor", "/download/__proto__", "/planet/secret", "/download/android%00"]) { const s = store(), r = await ask(p, {}, s); assert.equal(r.status, 404, p); assert.deepEqual(s.asked, [], p); }
  assert.equal((await ask("/download/android", { method: "POST" })).status, 405);
});
test("says which version, and only that", async () => {
  const v = await (await ask("/download/latest.json")).json(); assert.deepEqual(Object.keys(v), ["android", "mac", "windows", "linux"]); assert.equal(v.windows, null); assert.deepEqual(Object.keys(v.android), ["version", "size", "sha256"]);
  const bad = store({ "planet/latest.json": '{"versionName":"<script>"}' }); assert.deepEqual(await (await ask("/download/latest.json", {}, bad)).json(), { android: null, mac: null, windows: null, linux: null });
  assert.equal((await ask("/download/mac", {}, bad)).status, 503);
});
test("the texts are where they were", async () => { for (const p of ["/privacy", "/terms", "/disclaimer"]) assert.equal((await ask(p)).status, 200); });

/** Counts as Cloudflare does. */
const limiter = (most) => { const n = new Map(); return { n, async limit({ key }) { n.set(key, (n.get(key) ?? 0) + 1); return { success: n.get(key) <= most }; } }; };
const from = (ip, path, env, init = {}) => site.fetch(new Request(`https://synoptic.page${path}`, { ...init, headers: { ...init.headers, "CF-Connecting-IP": ip } }), env);

test("one who asks on and on is sent away, before the store is asked, and the others are not", async () => {
  const s = store(), env = { DOWNLOADS: s, DOWNLOAD_EACH: limiter(40), DOWNLOAD_ALL: limiter(600) };
  const all = []; for (let i = 0; i < 300; i++) all.push((await from("203.0.113.7", "/download/android", env)).status);
  assert.equal(all.filter((x) => x === 200).length, 40); assert.equal(all.at(-1), 429);
  const before = s.asked.length, r = await from("203.0.113.7", "/download/mac", env); assert.equal(r.status, 429); assert.equal(r.headers.get("Retry-After"), "60"); assert.equal(s.asked.length, before);
  assert.equal((await from("198.51.100.2", "/download/android", env)).status, 200);
  // The page still says which version there is
  assert.equal((await from("203.0.113.7", "/download/latest.json", env)).status, 200);
});
test("a program that fetches in sixteen pieces is no attacker", async () => {
  const env = { DOWNLOADS: store(), DOWNLOAD_EACH: limiter(40), DOWNLOAD_ALL: limiter(600) };
  for (const p of ["/download/android", "/download/mac"]) for (let i = 0; i < 16; i++) assert.equal((await from("203.0.113.8", p, env, { headers: { Range: `bytes=${i % 10}-${i % 10}` } })).status, 206);
});
test("another address of the same house is the same network, and many networks together have a limit too", async () => {
  const env = { DOWNLOADS: store(), DOWNLOAD_EACH: limiter(40), DOWNLOAD_ALL: limiter(100) };
  for (let i = 0; i < 40; i++) await from(`2001:db8:1:2::${i.toString(16)}`, "/download/android", env);
  assert.equal((await from("2001:db8:1:2:ffff::1", "/download/android", env)).status, 429); assert.equal((await from("2001:db8:9:9::1", "/download/android", env)).status, 200);
  let gone = 0; for (let i = 0; i < 200; i++) gone += (await from(`192.0.2.${i}`, "/download/mac", env)).status === 429; assert.ok(gone >= 140);
});
test("where the counting fails people still get their file; the version is asked for once", async () => {
  const s = store(), broken = { async limit() { throw new Error("x"); } }; for (let i = 0; i < 5; i++) assert.equal((await from("203.0.113.9", "/download/android", { DOWNLOADS: s, DOWNLOAD_EACH: broken, DOWNLOAD_ALL: broken })).status, 200);
  assert.equal(s.asked.filter((k) => k === "planet/latest.json").length, 1);
});

test("each system has its own address and its own name in the counting", async () => {
  const counted = [], AUTH_DB = { prepare: () => ({ bind: (hour, platform, version) => ({ run: async () => { counted.push(`${platform} ${version}`); } }) }) };
  const all = { "planet/synoptic-planet.apk": "1", "planet/synoptic-planet.dmg": "2", "planet/synoptic-planet-setup.exe": "3", "planet/synoptic-planet.AppImage": "4", "planet/latest.json": list("1.0.1"), "planet/latest-mac.json": list("1.0.2"), "planet/latest-windows.json": list("1.0.3"), "planet/latest-linux.json": list("1.0.4") };
  const env = { DOWNLOADS: store(all), DOWNLOAD_EACH: limiter(100), DOWNLOAD_ALL: limiter(100), AUTH_DB };
  for (const [p, name] of [["android", "Synoptic-Planet-1.0.1.apk"], ["mac", "Synoptic-Planet-1.0.2.dmg"], ["windows", "Synoptic-Planet-1.0.3.exe"], ["linux", "Synoptic-Planet-1.0.4.AppImage"]]) assert.ok((await from("203.0.113.20", `/download/${p}`, env)).headers.get("Content-Disposition").includes(name), name);
  assert.deepEqual(counted, ["android 1.0.1", "mac 1.0.2", "windows 1.0.3", "linux 1.0.4"]);
  // Not published: not available, and not counted
  assert.equal((await from("203.0.113.21", "/download/windows", { ...env, DOWNLOADS: store() })).status, 503); assert.equal(counted.length, 4);
});

test("downloads are counted only by day, platform and version", async () => {
  let calls = [];
  const AUTH_DB = { prepare(sql) { return { bind(...values) { return { async run() { calls.push([sql, ...values]); return { meta: { changes: 1 } }; } }; } }; } };
  const env = { DOWNLOADS: store(), DOWNLOAD_EACH: limiter(100), DOWNLOAD_ALL: limiter(100), AUTH_DB };
  await from("203.0.113.10", "/download/android", env);
  await from("203.0.113.10", "/download/mac", env);
  assert.equal(calls.length, 2);
  assert.match(calls[0][1], /^\d{4}-\d{2}-\d{2}T\d{2}:00Z$/);
  assert.deepEqual(calls[0].slice(2), ["android", "1.0.47"]);
  assert.deepEqual(calls[1].slice(2), ["mac", "1.0.47"]);
  assert.ok(calls.every((c) => c.length === 4), JSON.stringify(calls));
  calls = [];
  await from("203.0.113.10", "/download/android", env, { method: "HEAD" });
  await from("203.0.113.10", "/download/android", env, { headers: { Range: "bytes=4-" } });
  await from("203.0.113.10", "/download/android", env, { headers: { Range: "bytes=0-" } });
  assert.equal(calls.length, 1);
  const broken = { prepare() { throw new Error("no table"); } };
  assert.equal((await from("203.0.113.10", "/download/android", { ...env, AUTH_DB: broken })).status, 200);
});
