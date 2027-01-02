// What anybody may download at synoptic.page: the two packages as they were published last (publish-direct-apk.py), and which version they are.
// The store holds other things too. Only the names below are ever asked of it, whatever the address says.
// Nobody is to keep it busy: each network may begin so many downloads a minute, and all of them together so many at each place of Cloudflare's (wrangler.legal.toml). That is
// far more than people need, also those whose program fetches a file in many pieces or who share the address of a mobile network. Who asks for more is sent away before the store is asked.
import { getObject, objectResponse } from "./partial-content.js";

const PACKS = {
  "/download/android": { file: "planet/synoptic-planet.apk", list: "planet/latest.json", name: "apk", type: "application/vnd.android.package-archive" },
  "/download/mac": { file: "planet/synoptic-planet.dmg", list: "planet/latest-mac.json", name: "dmg", type: "application/x-apple-diskimage" },
  // Nothing lies there before they are published: until then the answer is that they are not available
  "/download/windows": { file: "planet/synoptic-planet-setup.exe", list: "planet/latest-windows.json", name: "exe", type: "application/vnd.microsoft.portable-executable" },
  "/download/linux": { file: "planet/synoptic-planet.AppImage", list: "planet/latest-linux.json", name: "AppImage", type: "application/vnd.appimage" },
};
/** As it is counted, and as latest.json calls it: android, mac, windows, linux. */
const platform = (path) => path.slice("/download/".length);
const SAFE = { "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer" };
/** Which version lies there, asked of the store once a minute at most. */
const known = new Map();
async function version(bucket, key, now = Date.now()) {
  const had = known.get(key); if (had && had.bucket === bucket && now - had.at < 60_000) return had.v;
  const v = await read(bucket, key); if (v) known.set(key, { bucket, at: now, v }); return v;
}
const network = (request) => { const ip = request.headers.get("CF-Connecting-IP") || "unknown"; return ip.includes(":") ? ip.split(":").slice(0, 4).join(":") : ip; };
/** Whether there have been too many. Where the counting itself fails, nobody is turned away for it. */
async function tooMany(env, request, what) {
  const over = async (limit, key) => { try { return limit ? !(await limit.limit({ key })).success : false; } catch { return false; } };
  return await over(env.DOWNLOAD_EACH, `${what}:${network(request)}`) || what === "file" && await over(env.DOWNLOAD_ALL, "all");
}
const wait = () => new Response("Too many downloads from here. Please try again in a minute. 下载太频繁了，请过一分钟再试。", { status: 429, headers: { ...SAFE, "Content-Type": "text/plain; charset=utf-8", "Retry-After": "60", "Cache-Control": "no-store" } });
const read = async (bucket, key) => { try { const v = await (await bucket.get(key)).json(); return /^\d+\.\d+\.\d+$/.test(v.versionName) ? { version: v.versionName, size: Number(v.size) || 0, sha256: /^[0-9a-f]{64}$/.test(v.sha256) ? v.sha256 : "" } : null; } catch { return null; } };

/** One aggregate count per initial GET: hour, platform and version only — no IP, user agent or cookie is stored. */
async function count(env, platform, version) {
  if (!env?.AUTH_DB) return;
  const hour = new Date().toISOString().slice(0, 13) + ":00Z";
  try {
    const statement = env.AUTH_DB.prepare(
      "INSERT INTO download_counts (hour, platform, version, count) VALUES (?, ?, ?, 1) ON CONFLICT(hour, platform, version) DO UPDATE SET count = count + 1"
    );
    await statement.bind(hour, platform, version || "unknown").run();
  } catch (error) {
    console.error("download count failed", error?.message || error);
  }
}

/** The answer for an address under /download, or null where there is nothing of that name. */
export async function download(request, env, path) {
  if (path === "/download/latest.json") {
    if (await tooMany(env, request, "list")) return wait();
    const all = Object.fromEntries(await Promise.all(Object.entries(PACKS).map(async ([path, p]) => [platform(path), await version(env.DOWNLOADS, p.list)])));
    return new Response(request.method === "HEAD" ? null : JSON.stringify(all), { headers: { ...SAFE, "Content-Type": "application/json", "Cache-Control": "public, max-age=300" } });
  }
  const p = Object.hasOwn(PACKS, path) ? PACKS[path] : null; if (!p) return null;
  if (await tooMany(env, request, "file")) return wait();
  const headersOf = async (o) => { const v = await version(env.DOWNLOADS, p.list); return new Headers({ ...SAFE, "Content-Type": p.type, "Content-Length": String(o.size), ETag: o.httpEtag, "Accept-Ranges": "bytes", "Cache-Control": "no-cache", "Content-Disposition": `attachment; filename="Synoptic-Planet${v ? `-${v.version}` : ""}.${p.name}"` }); };
  const gone = () => new Response("Not available at the moment", { status: 503, headers: { ...SAFE, "Content-Type": "text/plain; charset=utf-8", "Retry-After": "60" } });
  if (request.method === "HEAD") { const o = await env.DOWNLOADS.head(p.file); return o ? new Response(null, { headers: await headersOf(o) }) : gone(); }
  const found = await getObject(env.DOWNLOADS, p.file, request); if (!found.obj) return gone();
  const range = request.headers.get("Range");
  if (request.method === "GET" && (!range || /^bytes=0-/.test(range.trim()))) await count(env, platform(path), (await version(env.DOWNLOADS, p.list))?.version);
  return objectResponse(found, await headersOf(found.obj));
}
