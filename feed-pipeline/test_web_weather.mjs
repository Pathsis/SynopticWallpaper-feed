import assert from "node:assert/strict";
import test from "node:test";
import { choose, layOut, outside } from "./web-weather.js";

const T = 1798804800, NOW = T + 4000, H = 3600;
const frame = (t, c = T - 21600) => ({ valid: t, cycle: c, ecmwf: true, file: `planet/1/${t}-e${c}.syn` });
const manifest = () => ({ version: 1, frames: Array.from({ length: 11 }, (_, k) => frame(T + (k - 9) * 3 * H)), dust: [T, T + 3 * H].map((t) => ({ valid: t, file: `planet/1/${t}-d${T}.syn` })), airports: { at: NOW - 300, file: `planet/1/airports-${NOW - 300}.gz` } });
const radar = () => ({ open: { file: `planet/1/radar-open-${NOW}.syn`, at: NOW, from: ["MRMS", "OPERA"] }, all: { file: `planet/1/radar-all-${NOW}.syn`, at: NOW, from: ["RainViewer"] }, sky: { file: `planet/1/radar-open-${NOW + 1}.syn`, at: NOW, from: ["MRMS", "NOAA"] } });
const lines = { version: 1, cycle: T - 21600 };

/** A bucket in memory that remembers what was asked of it. */
const bucket = (o = {}) => ({ o: new Map(Object.entries(o)), read: [], written: [],
  async get(k) { this.read.push(k); const v = this.o.get(k); return v === undefined ? null : { size: v.length, body: v, json: async () => JSON.parse(v) }; },
  async put(k, v) { this.written.push(k); this.o.set(k, v); } });
const store = (m = manifest(), r = radar()) => { const o = { "planet/manifest.json": JSON.stringify(m), "planet/radar.json": JSON.stringify(r), "planet/lines.json": JSON.stringify(lines), "planet/pro/secret.syn": "secret", "tools/planet-pack": "program" }; for (const f of [...m.frames, ...m.dust, m.airports, r.open, r.all, r.sky]) { o[f.file] = "x"; if (/-e\d+\.syn/.test(f.file)) for (const k of ["half-", "light-"]) o[f.file.replace("/1/", `/web/${k}`)] = "l"; } return bucket(o); };

test("only what is named may go out, whatever the lists say", () => {
  for (const k of Object.keys({ frame: 0, half: 0, light: 0, dust: 0, radar: 0, airports: 0, lines: 0 })) for (const bad of ["planet/pro/1798804800-e1798783200.syn", "tools/planet-pack", "planet/1/radar-all-1798804800.syn", "planet/1/../pro/a.syn", "planet/1/1798804800-e1798783200.syn/../../pro/x", "planet/manifest.json", "planet/1/1798804800-e1798783200.syn\n", "", null, undefined, 7, {}]) assert.equal(outside(k, bad), null, `${k} ${bad}`);
  assert.equal(outside("constructor", "planet/lines.json"), null);
  assert.equal(outside("frame", "planet/1/1798804800-e1798783200.syn"), "w/1798804800-e1798783200.bin");
});

test("two moments around now, and a day before them", () => {
  const f = choose(manifest(), radar(), lines, NOW);
  assert.deepEqual(f.filter((x) => x.kind === "frame").map((x) => x.valid), [T, T + 3 * H]);
  assert.deepEqual(f.filter((x) => x.kind === "light").map((x) => x.valid), [T, T + 3 * H]);
  const past = f.filter((x) => x.kind === "half").map((x) => x.valid);
  assert.equal(past.length, 10); assert.ok(Math.min(...past) <= NOW - 24 * H);
  assert.equal(f.find((x) => x.kind === "radar").name, `w/radar-${NOW + 1}.bin`);
});

test("with the clock outside of the weather there is no list", () => {
  assert.equal(choose(manifest(), radar(), lines, T + 40 * H), null);
  assert.equal(choose(null, null, null, NOW), null); assert.equal(choose({ frames: "x" in {} ? [] : [] }, {}, {}, NOW), null);
});

test("a radar picture with RainViewer in it stays inside under any name", () => {
  const r = radar(); r.sky.from.push("RainViewer"); r.open.file = r.all.file;
  assert.equal(choose(manifest(), r, lines, NOW).some((x) => x.kind === "radar"), false);
});

test("lays out once, the list last, and nothing twice", async () => {
  const from = store(), to = bucket(), a = await layOut(from, to, NOW);
  assert.equal(a.copied, 19); assert.equal(to.written.at(-1), "now.json");
  const list = JSON.parse(to.o.get("now.json")); assert.ok(list.files.every((f) => to.o.has(f.name) && !("key" in f)));
  assert.ok(!JSON.stringify([...to.o]).includes("secret") && !from.read.some((k) => /pro|tools|radar-all/.test(k)));
  to.written.length = 0; await layOut(from, to, NOW + 300); assert.deepEqual(to.written, []);
  await layOut(from, to, NOW + 1800); assert.deepEqual(to.written, ["now.json"]);
});

test("a day that is not all there yet is no hindrance, a missing moment of now is", async () => {
  const from = store(); for (const k of [...from.o.keys()]) if (k.startsWith("planet/web/")) from.o.delete(k);
  const to = bucket(); await layOut(from, to, NOW); assert.equal(JSON.parse(to.o.get("now.json")).files.filter((f) => /half|light/.test(f.kind)).length, 0);
  const less = store(); less.o.delete(frame(T).file); const none = bucket(); assert.match((await layOut(less, none, NOW)).why, /both/); assert.ok(!none.o.has("now.json"));
});
