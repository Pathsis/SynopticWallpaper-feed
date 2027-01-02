// The weather for the landing page: copies, every five minutes, what the page needs out of the private store into a bucket of its own, `synoptic-web`, which anybody may
// read at https://weather.synoptic.page and which holds nothing else. There is no program behind that address and no key in the page: the page cannot ask for anything,
// it can only read what has been laid out.
// What may be laid out is named here, and everything else is refused, whatever a manifest says: nothing of `planet/pro/`, no tools, no codes, no picture with RainViewer in it.

const HOUR = 3600, STEP = 3 * HOUR;
const MAY = {
  frame: /^planet\/1\/(\d{10})-([eg])(\d{10})\.syn$/,
  half: /^planet\/web\/half-(\d{10})-([eg])(\d{10})\.syn$/,
  light: /^planet\/web\/light-(\d{10})-([eg])(\d{10})\.syn$/,
  dust: /^planet\/1\/(\d{10})-d(\d{10})\.syn$/,
  radar: /^planet\/1\/radar-open-(\d{10})\.syn$/,
  airports: /^planet\/1\/airports-(\d{10})\.gz$/,
  lines: /^planet\/lines\.json$/,
};
const MOST_BYTES = 6_000_000;

/** The name outside of a file inside; nothing for what is not to go out. */
export function outside(kind, key, cycle) {
  const m = typeof key === "string" && Object.hasOwn(MAY, kind) && MAY[kind].exec(key); if (!m) return null;
  return { frame: () => `w/${m[1]}-${m[2]}${m[3]}.bin`, half: () => `w/half-${m[1]}-${m[2]}${m[3]}.bin`, light: () => `w/light-${m[1]}-${m[2]}${m[3]}.bin`, dust: () => `w/dust-${m[1]}-${m[2]}.bin`, radar: () => `w/radar-${m[1]}.bin`, airports: () => `w/airports-${m[1]}.bin`, lines: () => `w/lines-${Number(cycle) || 0}.bin` }[kind]();
}

/** What the page is to have now: pairs of the file inside and its name outside, by the lists of the store. */
export function choose(manifest, radar, lines, now) {
  const frames = (manifest?.frames ?? []).filter((f) => Number.isInteger(f?.valid) && MAY.frame.test(f.file)).sort((a, b) => a.valid - b.valid);
  const a = frames.findLast((f) => f.valid <= now), b = frames.find((f) => f.valid > now);
  if (!a || !b || now - a.valid > 2 * STEP || b.valid - now > 2 * STEP) return null;
  const files = [], add = (kind, key, more = {}, cycle) => { const name = outside(kind, key, cycle); if (name) files.push({ kind, key, name, ...more }); };
  // The two around now as they are, a third as large (for a small screen), and a sixth (with which the page begins)
  const less = (kind, f) => add(kind, f.file.replace("planet/1/", `planet/web/${kind}-`), { valid: f.valid });
  for (const f of [a, b]) { add("frame", f.file, { valid: f.valid }); less("half", f); less("light", f); }
  for (let t = a.valid - STEP; t >= a.valid - 24 * HOUR; t -= STEP) { const f = frames.find((f) => f.valid === t); if (f) less("half", f); }
  const dust = (manifest.dust ?? []).filter((d) => Number.isInteger(d?.valid)).sort((x, y) => x.valid - y.valid), d = [dust.findLast((x) => x.valid <= now), dust.find((x) => x.valid > now)];
  if (d[0] && d[1]) for (const x of d) add("dust", x.file, { valid: x.valid });
  const r = [radar?.sky, radar?.open].find((x) => Number.isInteger(x?.at) && Math.abs(now - x.at) < 3 * HOUR && !(x.from ?? []).some((s) => /rainviewer/i.test(s)));
  if (r) add("radar", r.file, { at: r.at });
  if (now - (manifest.airports?.at ?? 0) < 3 * HOUR) add("airports", manifest.airports.file, { at: manifest.airports.at });
  if (Number.isInteger(lines?.cycle) && now - lines.cycle < 24 * HOUR) add("lines", "planet/lines.json", { at: lines.cycle }, lines.cycle);
  return files;
}

const json = async (bucket, key) => { const o = await bucket.get(key); if (!o) return null; try { return await o.json(); } catch { return null; } };

/** One round. The list goes last, so that whatever it names is there; where nothing is new, nothing is written. */
export async function layOut(from, to, now = Math.floor(Date.now() / 1000)) {
  const [manifest, radar, lines, was] = await Promise.all([json(from, "planet/manifest.json"), json(from, "planet/radar.json"), json(from, "planet/lines.json"), json(to, "now.json")]);
  const files = choose(manifest, radar, lines, now);
  if (!files) return { copied: 0, why: "no weather on both sides of now" };
  const have = new Set((was?.files ?? []).map((f) => f.name)), there = [];
  let copied = 0;
  for (const f of files) {
    if (have.has(f.name)) { there.push(f); continue; }
    const o = await from.get(f.key);
    if (!o || o.size > MOST_BYTES) { console.warn(`${f.key}: ${o ? "too large" : "not there"}`); continue; }
    await to.put(f.name, o.body, { httpMetadata: { contentType: "application/octet-stream", cacheControl: "public, max-age=604800, immutable" } });
    there.push(f); copied++;
  }
  if (there.filter((f) => f.kind === "frame").length < 2) return { copied, why: "the two moments around now are not both there" };
  const same = was && there.length === was.files?.length && there.every((f) => have.has(f.name));
  // Also when nothing changed, once in a while: the page goes by it whether anybody is still at work
  if (same && now - (was.made ?? 0) < 1500) return { copied };
  const out = { version: 1, made: now, credits: "https://synoptic.page/#sources", files: there.map(({ kind, name, valid, at }) => ({ kind, name, ...(valid ? { valid } : {}), ...(at ? { at } : {}) })) };
  await to.put("now.json", JSON.stringify(out), { httpMetadata: { contentType: "application/json", cacheControl: "public, max-age=120" } });
  return { copied, made: now };
}

export default {
  async scheduled(_event, env) { const r = await layOut(env.FEED, env.WEB); console.log(JSON.stringify(r)); },
  async fetch() { return new Response("Not Found", { status: 404 }); },
};
