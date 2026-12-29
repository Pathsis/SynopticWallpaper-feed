// A part of a stored object, for a client that goes on with a download that broke off (RFC 9110, one range).

/** The first and last byte asked for, or null where the whole is to be sent: no range, or one not understood. */
function parseRange(header, size) {
  const match = /^bytes=(\d*)-(\d*)$/i.exec(String(header || "").trim());
  if (!match || (!match[1] && !match[2])) return null;
  if (!match[1]) {
    // The last so many bytes
    const count = Number(match[2]);
    return { start: count > 0 ? Math.max(0, size - count) : size, end: size - 1 };
  }
  const start = Number(match[1]);
  const end = match[2] ? Number(match[2]) : size - 1;
  if (match[2] && end < start) return null;
  return { start, end: Math.min(end, size - 1) };
}

/**
 * The object at [key] as [request] wants it: `obj` (null where there is none), and with a range it can serve
 * `part`, the bytes `obj.body` holds; `unsatisfiable` where the range begins behind the end.
 */
export async function getObject(bucket, key, request) {
  const range = request.method === "GET" ? request.headers.get("Range") : null;
  if (!range) return { obj: await bucket.get(key) };
  const head = await bucket.head(key);
  if (!head) return { obj: null };
  const ifRange = (request.headers.get("If-Range") || "").trim();
  const part = !ifRange || ifRange === head.httpEtag ? parseRange(range, head.size) : null;
  if (!part) return { obj: await bucket.get(key) };
  if (part.start >= head.size) return { obj: head, unsatisfiable: true };
  const obj = await bucket.get(key, {
    range: { offset: part.start, length: part.end - part.start + 1 },
    onlyIf: { etagMatches: head.etag },
  });
  // Replaced since the look at it: the part would be of another file
  if (!obj || !obj.body) return { obj: await bucket.get(key) };
  return { obj, part };
}

/** The answer with what [getObject] found; [headers] are those of the whole object. */
export function objectResponse({ obj, part, unsatisfiable }, headers) {
  headers.set("Accept-Ranges", "bytes");
  if (unsatisfiable) {
    const headers416 = new Headers(headers);
    headers416.delete("Content-Length");
    headers416.delete("Content-Type");
    headers416.delete("Content-Disposition");
    headers416.delete("ETag");
    headers416.set("Content-Range", `bytes */${obj.size}`);
    headers416.set("Accept-Ranges", "bytes");
    return new Response(null, { status: 416, headers: headers416 });
  }
  if (!part) return new Response(obj.body, { status: 200, headers });
  headers.set("Content-Range", `bytes ${part.start}-${part.end}/${obj.size}`);
  headers.set("Content-Length", String(part.end - part.start + 1));
  return new Response(obj.body, { status: 206, headers });
}
