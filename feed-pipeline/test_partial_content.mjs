import test from "node:test";
import assert from "node:assert/strict";
import worker from "./api-worker.js";
import { signAccessToken } from "./auth-service.js";

const JWT_SECRET = "jwt-secret";
const APK = "/download/direct/latest";
const TERRAIN = "/pro/v1/pro-assets/3d/east_asia_hillshade.jpg";
const TEXT = "0123456789abcdef";

/** A bucket that answers like R2: a range past the end throws, a condition not met brings no body. */
function bucketWith(records, { replacedAfterHead } = {}) {
  const calls = [];
  const etag = (text) => `e${text.length}-${text.slice(0, 1)}`;
  const describe = (text) => ({ size: text.length, etag: etag(text), httpEtag: `"${etag(text)}"`, httpMetadata: {} });
  return {
    calls,
    async head(key) {
      calls.push(["head", key]);
      const text = records[key];
      if (text === undefined) return null;
      const head = describe(text);
      if (replacedAfterHead) records[key] = replacedAfterHead;
      return head;
    },
    async get(key, options = {}) {
      calls.push(["get", key, options.range]);
      const text = records[key];
      if (text === undefined) return null;
      if (options.onlyIf && options.onlyIf.etagMatches !== etag(text)) return describe(text);
      const { offset = 0, length = text.length } = options.range || {};
      if (offset >= text.length || length < 1) throw new Error("10039: The requested range is not satisfiable");
      return { ...describe(text), body: new Response(text.slice(offset, offset + length)).body, text: async () => text };
    },
  };
}

async function setup(options) {
  const records = { "synopticwallpaper-direct.apk": TEXT, "pro-assets/3d/east_asia_hillshade.jpg": TEXT, "manifest.json": '{"layers":{}}' };
  const bucket = bucketWith(records, options);
  const env = { AUTH_JWT_SECRET: JWT_SECRET, DOWNLOAD_BUCKET: bucket, FEED_BUCKET: bucket };
  const now = Math.floor(Date.now() / 1000);
  const jwt = await signAccessToken({ iss: "synoptic-auth", sub: "d", plan: "pro", iat: now, exp: now + 600 }, JWT_SECRET);
  const ask = async (path, headers = {}, method = "GET") => {
    const res = await worker.fetch(new Request(`https://api.example${path}`, { method, headers: { Authorization: `Bearer ${jwt}`, ...headers } }), env);
    return { status: res.status, text: await res.text(), range: res.headers.get("Content-Range"), headers: res.headers };
  };
  return { ask, bucket, env };
}

for (const path of [APK, TERRAIN]) {
  test(`${path}: a download goes on where it broke off`, async () => {
    const { ask } = await setup();
    const whole = await ask(path);
    assert.equal(whole.status, 200);
    assert.equal(whole.text, TEXT);
    assert.equal(whole.range, null);
    assert.equal(whole.headers.get("Accept-Ranges"), "bytes");
    const etag = whole.headers.get("ETag");
    assert.ok(etag);

    const rest = await ask(path, { Range: "bytes=10-" });
    assert.deepEqual([rest.status, rest.text, rest.range], [206, "abcdef", "bytes 10-15/16"]);
    assert.equal(rest.headers.get("Content-Length"), "6");
    assert.equal(rest.headers.get("ETag"), etag);
    assert.equal(rest.headers.get("Content-Type"), whole.headers.get("Content-Type"));

    assert.equal((await ask(path, { Range: "bytes=2-4" })).text, "234");
    assert.equal((await ask(path, { Range: "bytes=12-99" })).range, "bytes 12-15/16");
    assert.equal((await ask(path, { Range: "bytes=-3" })).text, "def");

    // For a browser: the rest only of the very file it has begun with
    assert.equal((await ask(path, { Range: "bytes=10-", "If-Range": etag })).status, 206);
    const other = await ask(path, { Range: "bytes=10-", "If-Range": '"other"' });
    assert.deepEqual([other.status, other.text], [200, TEXT]);

    for (const range of ["bytes=16-", "bytes=-0"]) {
      const behind = await ask(path, { Range: range });
      assert.deepEqual([behind.status, behind.text, behind.range], [416, "", "bytes */16"], range);
      assert.equal(behind.headers.get("X-Content-Type-Options"), "nosniff");
      assert.equal(behind.headers.get("Cache-Control"), whole.headers.get("Cache-Control"));
      assert.equal(behind.headers.get("Content-Length"), null);
    }
    for (const range of ["bytes=5-2", "bytes=0-1,4-5", "lines=1-2", "bytes=-", "nonsense"]) {
      const odd = await ask(path, { Range: range });
      assert.deepEqual([odd.status, odd.text], [200, TEXT], range);
    }
    const head = await ask(path, { Range: "bytes=10-" }, "HEAD");
    assert.deepEqual([head.status, head.headers.get("Content-Length")], [200, "16"]);
  });

  test(`${path}: a file replaced in between is sent whole, not in halves of two`, async () => {
    const { ask } = await setup({ replacedAfterHead: "NEW FILE" });
    const res = await ask(path, { Range: "bytes=10-" });
    assert.deepEqual([res.status, res.text, res.range], [200, "NEW FILE", null]);
  });
}

test("a range opens no door, and a manifest is always whole", async () => {
  const { ask, env, bucket } = await setup();
  for (const path of [APK, TERRAIN]) {
    const res = await worker.fetch(new Request(`https://api.example${path}`, { headers: { Range: "bytes=1-" } }), env);
    assert.equal(res.status, 401);
  }
  assert.deepEqual(bucket.calls, []);
  const manifest = await ask("/pro/v1/manifest.json", { Range: "bytes=3-" });
  assert.deepEqual([manifest.status, manifest.text], [200, '{"layers":{}}']);
  assert.equal((await ask("/pro/v1/pro-assets/3d/none.jpg", { Range: "bytes=3-" })).status, 404);
});
