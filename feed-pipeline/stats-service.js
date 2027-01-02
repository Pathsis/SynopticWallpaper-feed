// Read-only aggregate statistics for Synoptic Stats (SynopticPlanet tooling).
//
// Route: GET|HEAD /admin/stats (wired in api-worker.js behind ADMIN_LIMIT and a STATS_API_TOKEN).
// Privacy: SQL never selects email_hash / code_hash / out_trade_no / user_id / creem_instance_id /
// token_hash; note and code_id are mapped to a category in memory only. device_hash is transformed
// to the short display code D-XXXXXXXX and never returned. No IP, user-agent or cookie is stored.

const API_VERSION = 1;
const SANITIZED = {
  "Content-Type": "application/json; charset=utf-8",
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
};

function response(body, status, extra = {}) {
  return new Response(body === null ? null : JSON.stringify(body), { status, headers: { ...SANITIZED, ...extra } });
}

async function constantTimeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const encoder = new TextEncoder();
  const [left, right] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(a)),
    crypto.subtle.digest("SHA-256", encoder.encode(b)),
  ]);
  const l = new Uint8Array(left);
  const r = new Uint8Array(right);
  let diff = 0;
  for (let i = 0; i < l.length; i++) diff |= l[i] ^ r[i];
  return diff === 0;
}

async function displayDevice(deviceHash) {
  if (!deviceHash) return "—";
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode("synoptic-display:" + deviceHash));
  const hex = Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("").slice(0, 8).toUpperCase();
  return "D-" + hex;
}

/** What a device calls itself when it asks for a trial or a licence (`device_name` in mac.rs, pc.rs): the computers say only their system, a phone its maker and model. */
export function platformOf(deviceName) {
  const name = String(deviceName || "");
  if (name.startsWith("Mac")) return "Mac";
  if (name === "Windows" || name === "Linux") return name;
  if (name) return "Android";
  return "Unknown";
}

function sourceOf(note) {
  const text = String(note || "");
  if (text === "creem") return "Creem";
  if (text.startsWith("afdian")) return "Afdian";
  if (text === "owner" || text.startsWith("user-permanent")) return "Manual";
  if (text.startsWith("direct")) return "Direct";
  return "Other";
}

function parseBoundedInt(raw, fallback, min, max) {
  const text = raw == null ? "" : String(raw).trim();
  if (!/^-?\d+$/.test(text)) return fallback;
  const n = Number(text);
  if (!Number.isSafeInteger(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function utcText(ms) {
  return new Date(ms).toISOString().slice(0, 19).replace("T", " ") + " UTC";
}

async function readLatest(bucket, key) {
  if (!bucket) return null;
  try {
    const object = await bucket.get(key);
    if (!object) return null;
    const value = JSON.parse(await object.text());
    if (!/^\d+\.\d+\.\d+$/.test(String(value.versionName || ""))) return null;
    return {
      version: String(value.versionName),
      size: Number(value.size) || 0,
      sha256: /^[0-9a-f]{64}$/.test(String(value.sha256 || "")) ? String(value.sha256) : "",
    };
  } catch {
    return null;
  }
}

async function loadLatest(env) {
  const [android, mac, windows, linux] = await Promise.all(["latest", "latest-mac", "latest-windows", "latest-linux"].map((name) => readLatest(env.DOWNLOAD_BUCKET, `planet/${name}.json`)));
  return { android, mac, windows, linux };
}

/** Everything below returns only aggregate numbers and anonymous short device codes. */
export async function buildStats(env, options = {}) {
  const now = Number.isFinite(options.nowMs) ? options.nowMs : Date.now();
  const recent = parseBoundedInt(options.recent, 50, 1, 200);
  const offset = parseBoundedInt(options.offset, 0, 0, 1_000_000);
  const downloadHours = parseBoundedInt(options.downloadHours, 72, 1, 168);
  const db = env.AUTH_DB;
  const DAY = 86_400_000;

  const downloadRows = await db
    .prepare("SELECT hour, platform, version, count FROM download_counts ORDER BY hour DESC, platform, version;")
    .all();
  const latest = await loadLatest(env);
  const today = new Date(now).toISOString().slice(0, 10);
  const downloads = {
    today: 0, last_7d: 0, last_30d: 0, total: 0,
    today_by_platform: {}, by_platform: {}, by_version: {}, latest, recent: [],
  };
  const downloadCutoff = now - downloadHours * 3_600_000;
  for (const row of downloadRows?.results || []) {
    const n = Number(row.count) || 0;
    const hour = String(row.hour || "");
    const day = hour.slice(0, 10);
    const platform = String(row.platform || "unknown");
    const version = String(row.version || "unknown");
    downloads.total += n;
    if (day === today) {
      downloads.today += n;
      downloads.today_by_platform[platform] = (downloads.today_by_platform[platform] || 0) + n;
    }
    const ageDays = Math.floor((Date.parse(today + "T00:00:00Z") - Date.parse(day + "T00:00:00Z")) / DAY);
    if (Number.isFinite(ageDays) && ageDays >= 0 && ageDays < 7) downloads.last_7d += n;
    if (Number.isFinite(ageDays) && ageDays >= 0 && ageDays < 30) downloads.last_30d += n;
    downloads.by_platform[platform] = (downloads.by_platform[platform] || 0) + n;
    const key = `${platform} ${version}`;
    downloads.by_version[key] = (downloads.by_version[key] || 0) + n;
    const hourMs = Date.parse(hour.endsWith("Z") ? hour : hour + ":00Z");
    if (Number.isFinite(hourMs) && hourMs >= downloadCutoff) downloads.recent.push({ hour, platform, version, count: n });
  }

  // Trials (device_hash stays in memory; only D-XXXXXXXX leaves this function)
  const trialRows = (
    await db
      .prepare(
        "SELECT c.id AS code_id, c.created_at, c.expires_at, c.revoked_at AS code_revoked, " +
        "d.bound_at, d.last_seen_at, d.revoked_at AS device_revoked, d.device_name, d.device_hash " +
        "FROM activation_codes c LEFT JOIN devices d ON d.code_id = c.id WHERE c.note = 'trial';"
      )
      .all()
  )?.results || [];
  const trials = {
    total: new Set(trialRows.map((r) => r.code_id)).size,
    active: 0, expired: 0, revoked: 0,
    started_1d: 0, started_7d: 0, started_30d: 0,
    by_platform: {}, converted_to_paid: 0,
  };
  const records = [];
  for (const row of trialRows) {
    const created = Number(row.created_at) || 0;
    const expires = row.expires_at == null ? null : Number(row.expires_at);
    if (created >= now - DAY) trials.started_1d++;
    if (created >= now - 7 * DAY) trials.started_7d++;
    if (created >= now - 30 * DAY) trials.started_30d++;
    let status;
    if (row.code_revoked != null || row.device_revoked != null) {
      status = "已吊销";
      trials.revoked++;
    } else if (expires != null && expires <= now) {
      status = "已过期";
      trials.expired++;
    } else {
      status = "进行中";
      trials.active++;
    }
    const deviceName = row.device_name || null;
    const platform = platformOf(deviceName);
    trials.by_platform[platform] = (trials.by_platform[platform] || 0) + 1;
    records.push({
      kind: "Trial", status,
      device_code: await displayDevice(row.device_hash),
      device_name: deviceName || "—", platform,
      purchase_at: null, sent_at: null,
      code_created_at: created, bound_at: row.bound_at == null ? null : Number(row.bound_at),
      last_seen_at: row.last_seen_at == null ? null : Number(row.last_seen_at),
      expires_at: expires, is_trial: true, purchase_sent_unavailable: false,
    });
  }
  const converted = await db
    .prepare(
      "SELECT COUNT(DISTINCT td.device_hash) AS n FROM devices td " +
      "JOIN activation_codes tc ON tc.id = td.code_id AND tc.note = 'trial' " +
      "JOIN devices pd ON pd.device_hash = td.device_hash " +
      "JOIN activation_codes pc ON pc.id = pd.code_id AND pc.note != 'trial';"
    )
    .first();
  trials.converted_to_paid = Number(converted?.n) || 0;

  // Paid activations + Afdian order events
  const paidRows = (
    await db
      .prepare(
        "SELECT c.id AS code_id, c.note, c.created_at, c.expires_at, c.revoked_at AS code_revoked, c.redeem_by, " +
        "d.id AS device_id, d.bound_at, d.last_seen_at, d.revoked_at AS device_revoked, d.device_name, d.device_hash " +
        "FROM activation_codes c LEFT JOIN devices d ON d.code_id = c.id WHERE c.note != 'trial';"
      )
      .all()
  )?.results || [];
  const orderRows = (
    await db.prepare("SELECT code_id, created_at, message_sent_at FROM afdian_orders WHERE code_id IS NOT NULL;").all()
  )?.results || [];
  const ordersByCode = new Map();
  for (const row of orderRows) if (row.code_id) ordersByCode.set(row.code_id, row);
  const codes = new Map();
  for (const row of paidRows) {
    const codeId = row.code_id;
    let entry = codes.get(codeId);
    if (!entry) {
      entry = {
        source: sourceOf(row.note),
        created_at: Number(row.created_at) || 0,
        expires_at: row.expires_at == null ? null : Number(row.expires_at),
        code_revoked: row.code_revoked != null,
        redeem_by: row.redeem_by == null ? null : Number(row.redeem_by),
        devices: [],
      };
      codes.set(codeId, entry);
    }
    if (row.device_id) entry.devices.push(row);
  }
  const activations = {};
  for (const [codeId, entry] of codes) {
    const order = ordersByCode.get(codeId);
    const purchaseAt = order?.created_at == null ? null : Number(order.created_at);
    const sentAt = order?.message_sent_at == null ? null : Number(order.message_sent_at);
    const source = entry.source;
    if (!activations[source]) {
      activations[source] = { codes: 0, activated_codes: 0, unactivated_codes: 0, active_codes: 0, active_devices: 0, revoked_or_expired_devices: 0, platforms: {} };
    }
    const bucket = activations[source];
    bucket.codes++;
    const expired = entry.expires_at != null && entry.expires_at <= now;
    const revoked = entry.code_revoked;
    const unavailable = source === "Creem";
    if (entry.devices.length) {
      bucket.activated_codes++;
      let activeOnCode = 0;
      for (const dev of entry.devices) {
        const platform = platformOf(dev.device_name);
        bucket.platforms[platform] = (bucket.platforms[platform] || 0) + 1;
        const active = dev.device_revoked == null && !expired && !revoked;
        let status;
        if (active) {
          activeOnCode++;
          bucket.active_devices++;
          status = "活跃";
        } else if (dev.device_revoked != null) status = "已解绑";
        else if (revoked || expired) status = "已失效";
        else status = "未知";
        records.push({
          kind: source, status,
          device_code: await displayDevice(dev.device_hash),
          device_name: dev.device_name || "—",
          platform,
          purchase_at: purchaseAt, sent_at: sentAt,
          code_created_at: entry.created_at,
          bound_at: dev.bound_at == null ? null : Number(dev.bound_at),
          last_seen_at: dev.last_seen_at == null ? null : Number(dev.last_seen_at),
          expires_at: entry.expires_at, is_trial: false, purchase_sent_unavailable: unavailable,
        });
      }
      if (activeOnCode > 0) bucket.active_codes++;
      bucket.revoked_or_expired_devices += entry.devices.length - activeOnCode;
    } else {
      bucket.unactivated_codes++;
      const pendingExpired = entry.redeem_by != null && entry.redeem_by <= now;
      let status = pendingExpired ? "待激活(已过期)" : "待激活";
      if (revoked || expired) status = "已失效";
      records.push({
        kind: source, status,
        device_code: "—", device_name: "—", platform: "Unknown",
        purchase_at: purchaseAt, sent_at: sentAt,
        code_created_at: entry.created_at,
        bound_at: null, last_seen_at: null,
        expires_at: entry.expires_at, is_trial: false, purchase_sent_unavailable: unavailable,
      });
    }
  }

  const eventTime = (r) => {
    let max = -Infinity;
    for (const value of [r.purchase_at, r.sent_at, r.bound_at, r.last_seen_at, r.code_created_at]) {
      if (typeof value === "number" && value > max) max = value;
    }
    return max === -Infinity ? 0 : max;
  };
  records.sort((a, b) => eventTime(b) - eventTime(a));
  const recordsTotal = records.length;
  const page = records.slice(offset, offset + recent);

  // Connections
  const connRows = (
    await db
      .prepare(
        "SELECT d.last_seen_at, d.revoked_at AS device_revoked, d.device_name, c.expires_at, c.revoked_at AS code_revoked " +
        "FROM devices d JOIN activation_codes c ON c.id = d.code_id;"
      )
      .all()
  )?.results || [];
  const connections = { active_devices: 0, active_refresh_tokens: 0, seen_5m: 0, seen_35m: 0, seen_24h: 0, seen_7d: 0, recent_by_platform: {} };
  for (const row of connRows) {
    if (row.device_revoked != null || row.code_revoked != null) continue;
    if (row.expires_at != null && Number(row.expires_at) <= now) continue;
    connections.active_devices++;
    const seen = Number(row.last_seen_at) || 0;
    const platform = platformOf(row.device_name);
    if (seen >= now - 5 * 60_000) connections.seen_5m++;
    if (seen >= now - 35 * 60_000) {
      connections.seen_35m++;
      connections.recent_by_platform[platform] = (connections.recent_by_platform[platform] || 0) + 1;
    }
    if (seen >= now - DAY) connections.seen_24h++;
    if (seen >= now - 7 * DAY) connections.seen_7d++;
  }
  const tokenCount = await db
    .prepare("SELECT COUNT(*) AS n FROM refresh_tokens WHERE revoked_at IS NULL AND expires_at > ?;")
    .bind(now)
    .first();
  connections.active_refresh_tokens = Number(tokenCount?.n) || 0;

  return {
    version: API_VERSION,
    generated_at: utcText(now),
    generated_at_ms: now,
    privacy_note: "aggregate_and_anonymous_only",
    notes: { creem_purchase_sent: "Creem 购买与发码时间不在 D1（Creem 邮件发码，首次激活时建码）" },
    downloads,
    trials,
    activations,
    connections,
    records_total: recordsTotal,
    records_limit: recent,
    records_offset: offset,
    has_more: offset + page.length < recordsTotal,
    records: page,
  };
}

export async function handleStatsRequest(request, env) {
  const token = String(env.STATS_API_TOKEN || "");
  if (token.length < 32) return response({ error: "not_found" }, 404);
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, "") || "/";
  if (path !== "/admin/stats") return response({ error: "not_found" }, 404);
  if (request.method !== "GET" && request.method !== "HEAD") {
    return response({ error: "method_not_allowed" }, 405, { Allow: "GET, HEAD" });
  }
  const authorization = request.headers.get("Authorization") || "";
  const match = /^Bearer\s+(.+)$/i.exec(authorization.trim());
  const supplied = match ? match[1].trim() : "";
  if (!supplied || !(await constantTimeEqual(supplied, token))) return response({ error: "unauthorized" }, 401);
  if (!env.AUTH_DB) return response({ error: "stats_not_configured" }, 503);

  const body = await buildStats(env, {
    nowMs: Date.now(),
    recent: url.searchParams.get("recent"),
    offset: url.searchParams.get("offset"),
    downloadHours: url.searchParams.get("download_hours"),
  });
  const headers = { ...SANITIZED };
  return new Response(request.method === "HEAD" ? null : JSON.stringify(body), { status: 200, headers });
}
