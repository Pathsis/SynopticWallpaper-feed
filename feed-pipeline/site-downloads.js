// What anybody may download at synoptic.page: the two packages as they were published last (publish-direct-apk.py), and which version they are.
// The store holds other things too. Only the four names below are ever asked of it, whatever the address says.
import { getObject, objectResponse } from "./partial-content.js";

const PACKS = {
  "/download/android": { file: "planet/synoptic-planet.apk", list: "planet/latest.json", name: "apk", type: "application/vnd.android.package-archive" },
  "/download/mac": { file: "planet/synoptic-planet.dmg", list: "planet/latest-mac.json", name: "dmg", type: "application/x-apple-diskimage" },
};
const SAFE = { "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer" };
const version = async (bucket, key) => { try { const v = await (await bucket.get(key)).json(); return /^\d+\.\d+\.\d+$/.test(v.versionName) ? { version: v.versionName, size: Number(v.size) || 0, sha256: /^[0-9a-f]{64}$/.test(v.sha256) ? v.sha256 : "" } : null; } catch { return null; } };

/** The answer for an address under /download, or null where there is nothing of that name. */
export async function download(request, env, path) {
  if (path === "/download/latest.json") {
    const [android, mac] = await Promise.all(Object.values(PACKS).map((p) => version(env.DOWNLOADS, p.list)));
    return new Response(request.method === "HEAD" ? null : JSON.stringify({ android, mac }), { headers: { ...SAFE, "Content-Type": "application/json", "Cache-Control": "public, max-age=300" } });
  }
  const p = Object.hasOwn(PACKS, path) ? PACKS[path] : null; if (!p) return null;
  const headersOf = async (o) => { const v = await version(env.DOWNLOADS, p.list); return new Headers({ ...SAFE, "Content-Type": p.type, "Content-Length": String(o.size), ETag: o.httpEtag, "Accept-Ranges": "bytes", "Cache-Control": "no-cache", "Content-Disposition": `attachment; filename="Synoptic-Planet${v ? `-${v.version}` : ""}.${p.name}"` }); };
  const gone = () => new Response("Not available at the moment", { status: 503, headers: { ...SAFE, "Content-Type": "text/plain; charset=utf-8", "Retry-After": "60" } });
  if (request.method === "HEAD") { const o = await env.DOWNLOADS.head(p.file); return o ? new Response(null, { headers: await headersOf(o) }) : gone(); }
  const found = await getObject(env.DOWNLOADS, p.file, request); if (!found.obj) return gone();
  return objectResponse(found, await headersOf(found.obj));
}
