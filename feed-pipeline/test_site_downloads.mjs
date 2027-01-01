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
  const v = await (await ask("/download/latest.json")).json(); assert.deepEqual(Object.keys(v), ["android", "mac"]); assert.deepEqual(Object.keys(v.android), ["version", "size", "sha256"]);
  const bad = store({ "planet/latest.json": '{"versionName":"<script>"}' }); assert.deepEqual(await (await ask("/download/latest.json", {}, bad)).json(), { android: null, mac: null });
  assert.equal((await ask("/download/mac", {}, bad)).status, 503);
});
test("the texts are where they were", async () => { for (const p of ["/privacy", "/terms", "/disclaimer"]) assert.equal((await ask(p)).status, 200); });
