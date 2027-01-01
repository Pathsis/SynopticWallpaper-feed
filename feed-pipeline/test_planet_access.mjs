import test from "node:test";
import assert from "node:assert/strict";
import worker from "./api-worker.js";
import { signAccessToken } from "./auth-service.js";
import { needsLicence, shortened } from "./planet-access.js";

const H = 3600;
const now = Math.floor(Date.now() / 1000);

test("the present is free, the past and what is fine is not", () => {
  const at = 1_800_000_000;
  for (const key of [`planet/1/${at - 3 * H}-e5.syn`, `planet/1/${at + 6 * H}-g5.syn`, `planet/1/radar-all-${at - 600}.syn`, "planet/1/airports-1.gz", "planet/lines.json", "planet/typhoons.json", "planet/manifest.json", "planet/radar.json"]) {
    assert.equal(needsLicence(key, at), false, key);
  }
  for (const key of [`planet/1/${at - 6 * H}-e5.syn`, `planet/1/${at}-d5.syn`, `planet/1/radar-open-${at - 2 * H}.syn`, `planet/1/fine-${at}-5.syn`, `planet/1/sand-${at}-5.syn`, "planet/pro/sand.json", "planet/fine.json", "planet/pro/files.json", "planet/1/something.syn", "pro-assets/x", "planet/2/1800000000-e5.syn", "planet/1/more/airports-1.gz", "planet/other.json", "planet/"]) {
    assert.equal(needsLicence(key, at), true, key);
  }
});

test("lists say nothing of what is refused", () => {
  const list = shortened("planet/manifest.json", { version: 1, frames: [{ valid: 100 * H }, { valid: 109 * H }], dust: [{ valid: 109 * H }], airports: { file: "a" } }, 110 * H);
  assert.deepEqual(list, { version: 1, frames: [{ valid: 109 * H }], dust: [], airports: { file: "a" } });
  assert.deepEqual(shortened("planet/radar.json", { version: 1, open: { file: "a", past: [1] }, all: { file: "b", past: [2] } }), { version: 1, open: { file: "a" }, all: { file: "b" } });
});

function env(records) {
  const object = (key) => {
    const v = records[key];
    if (v === undefined) return null;
    const bytes = new TextEncoder().encode(v);
    return { key, size: bytes.length, httpEtag: '"e"', httpMetadata: {}, body: new Blob([bytes]).stream(), text: async () => v };
  };
  const bucket = { get: async (k) => object(k), head: async (k) => object(k) };
  return { AUTH_JWT_SECRET: "s", FEED_API_TOKEN: "old-shared-token", FEED_BUCKET: bucket, DOWNLOAD_BUCKET: bucket };
}

test("the gateway goes by the token, under any address of the same thing", async () => {
  const old = `planet/1/${now - 9 * H}-e5.syn`, present = `planet/1/${now - H}-e5.syn`;
  const e = env({ [old]: "old", [present]: "present", "planet/manifest.json": JSON.stringify({ version: 1, frames: [{ valid: now - 9 * H }, { valid: now - H }], dust: [{ valid: now }] }), "planet/latest.json": "{\"versionCode\":7}", "planet/synoptic-planet.apk": "new", "planet/latest-mac.json": "{\"versionCode\":1000013}", "planet/synoptic-planet.dmg": "disk", "latest.json": "{\"versionCode\":3}", "synopticwallpaper-direct.apk": "former" });
  const token = async (plan) => signAccessToken({ iss: "synoptic-auth", sub: "x", plan, iat: now, exp: now + 600 }, "s");
  const ask = async (path, plan) => worker.fetch(new Request(`https://api.example${path}`, { headers: { Authorization: `Bearer ${plan === "old" ? "old-shared-token" : await token(plan)}` } }), e);
  for (const prefix of ["/", "/v1/", "/v2/"]) {
    assert.equal((await ask(prefix + old, "free")).status, 403);
    assert.equal((await ask(prefix + old, "old")).status, 403);
    assert.equal(await (await ask(prefix + old, "pro")).text(), "old");
    assert.equal(await (await ask(prefix + present, "free")).text(), "present");
    assert.equal((await (await ask(`${prefix}planet/manifest.json`, "free")).json()).frames.length, 1);
    assert.equal((await (await ask(`${prefix}planet/manifest.json`, "pro")).json()).frames.length, 2);
  }
  // Two lists of one object are not to be taken for each other
  const tag = async (plan) => (await ask("/planet/manifest.json", plan)).headers.get("ETag");
  assert.notEqual(await tag("free"), await tag("pro"));
  // The new app's package and the old one's
  assert.equal((await (await ask("/download/planet/latest.json", "free")).json()).versionCode, 7);
  assert.equal(await (await ask("/download/planet/latest", "free")).text(), "new");
  assert.equal((await (await ask("/download/direct/latest.json", "free")).json()).versionCode, 3);
  assert.equal(await (await ask("/download/direct/latest", "free")).text(), "former");
  assert.equal((await worker.fetch(new Request("https://api.example/download/planet/latest"), e)).status, 401);
  // And the Macs' own
  assert.equal((await (await ask("/download/mac/latest.json", "free")).json()).versionCode, 1000013);
  assert.equal(await (await ask("/download/mac/latest", "free")).text(), "disk");
  for (const p of ["latest", "latest.json"]) assert.equal((await worker.fetch(new Request(`https://api.example/download/mac/${p}`), e)).status, 401);
});
