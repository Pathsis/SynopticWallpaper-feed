#!/usr/bin/env python3
"""Synoptic Planet 统计工具：下载 / 试用 / 激活 / 连接，只输出聚合数字。

不输出邮箱、激活码、设备哈希、IP 或任何单条用户记录。
数据来自 D1 (synoptic-auth) 的聚合查询和官网公开的下载版本信息。

用法:
  python3 stats.py           # 人类可读
  python3 stats.py --json    # JSON
  python3 stats.py --offline # 不请求官网/API 健康检查
"""
import argparse
import datetime as dt
import json
import os
import subprocess
import sys
import urllib.request

DB = "synoptic-auth"
DAY_MS = 86_400_000


def run_sql(query):
    env = dict(os.environ, WRANGLER_HIDE_BANNER="true")
    proc = subprocess.run(
        ["wrangler", "d1", "execute", DB, "--remote", "--json", "--command", query],
        text=True, capture_output=True, env=env,
    )
    if proc.returncode != 0:
        raise SystemExit(f"wrangler d1 execute failed:\n{proc.stderr.strip() or proc.stdout.strip()}")
    text = proc.stdout
    start = text.find("[")
    if start < 0:
        raise SystemExit(f"cannot parse wrangler output:\n{text[:500]}")
    data = json.loads(text[start:])
    return data[0].get("results", [])


def utc_time(ms):
    if ms is None:
        return "-"
    return dt.datetime.fromtimestamp(ms / 1000, dt.timezone.utc).strftime("%Y-%m-%d %H:%M:%S UTC")


def fetch_json(url, timeout=10):
    # curl uses the Mac's system roots; Python here has no default CA bundle.
    proc = subprocess.run(
        ["curl", "-fsSL", "--max-time", str(timeout), "-A", "synoptic-stats/1.0", url],
        text=True, capture_output=True,
    )
    if proc.returncode != 0:
        raise RuntimeError(proc.stderr.strip().splitlines()[-1] if proc.stderr.strip() else f"curl {proc.returncode}")
    return json.loads(proc.stdout)


def platform_of(device_name):
    name = str(device_name or "")
    if name.startswith("Mac"):
        return "Mac"
    if name:
        return "Android/other"
    return "Unknown"


def source_of(note):
    note = str(note or "")
    if note == "creem":
        return "Creem"
    if note.startswith("afdian"):
        return "Afdian"
    if note == "owner" or note.startswith("user-permanent"):
        return "Manual"
    if note.startswith("direct"):
        return "Direct"
    return "Other"


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--json", action="store_true", help="JSON output")
    parser.add_argument("--offline", action="store_true", help="skip live website/API checks")
    args = parser.parse_args()

    now = int(dt.datetime.now(dt.timezone.utc).timestamp() * 1000)
    today = dt.datetime.now(dt.timezone.utc).strftime("%Y-%m-%d")
    today_start = int(dt.datetime.combine(dt.datetime.now(dt.timezone.utc).date(), dt.time.min, dt.timezone.utc).timestamp() * 1000)

    # ---- downloads ----
    download_rows = run_sql("SELECT day, platform, version, count FROM download_counts ORDER BY day DESC, platform, version;")
    latest = None
    if not args.offline:
        try:
            latest = fetch_json("https://synoptic.page/download/latest.json")
        except Exception as error:
            latest = {"error": str(error)}

    downloads = {"today": 0, "last_7d": 0, "last_30d": 0, "total": 0, "by_platform": {}, "by_version": {}, "today_by_platform": {}, "latest": latest}
    for row in download_rows:
        n = int(row.get("count") or 0)
        day = str(row.get("day") or "")
        platform_code = str(row.get("platform") or "unknown")
        version = str(row.get("version") or "unknown")
        downloads["total"] += n
        if day == today:
            downloads["today"] += n
            downloads["today_by_platform"][platform_code] = downloads["today_by_platform"].get(platform_code, 0) + n
        try:
            age = (dt.date.fromisoformat(today) - dt.date.fromisoformat(day)).days
        except ValueError:
            age = 9999
        if 0 <= age < 7:
            downloads["last_7d"] += n
        if 0 <= age < 30:
            downloads["last_30d"] += n
        pk = f"{platform_code} {version}"
        downloads["by_platform"][platform_code] = downloads["by_platform"].get(platform_code, 0) + n
        downloads["by_version"][pk] = downloads["by_version"].get(pk, 0) + n

    # ---- trials ----
    trial_rows = run_sql(
        "SELECT c.id AS code_id, c.created_at, c.expires_at, c.revoked_at AS code_revoked, "
        "d.bound_at, d.last_seen_at, d.revoked_at AS device_revoked, d.device_name "
        "FROM activation_codes c LEFT JOIN devices d ON d.code_id = c.id WHERE c.note = 'trial';"
    )
    trials = {
        "total": len({r.get("code_id") for r in trial_rows}),
        "active": 0, "expired": 0, "revoked": 0,
        "started_1d": 0, "started_7d": 0, "started_30d": 0,
        "by_platform": {}, "converted_to_paid": 0,
    }
    trial_platform = {}
    for row in trial_rows:
        created = int(row.get("created_at") or 0)
        expires = row.get("expires_at")
        code_revoked = row.get("code_revoked")
        device_revoked = row.get("device_revoked")
        if created >= now - DAY_MS:
            trials["started_1d"] += 1
        if created >= now - 7 * DAY_MS:
            trials["started_7d"] += 1
        if created >= now - 30 * DAY_MS:
            trials["started_30d"] += 1
        if code_revoked is not None or device_revoked is not None:
            trials["revoked"] += 1
        elif expires is not None and int(expires) <= now:
            trials["expired"] += 1
        else:
            trials["active"] += 1
        plat = platform_of(row.get("device_name"))
        trial_platform[plat] = trial_platform.get(plat, 0) + 1
    trials["by_platform"] = trial_platform
    converted = run_sql(
        "SELECT COUNT(DISTINCT td.device_hash) AS n FROM devices td "
        "JOIN activation_codes tc ON tc.id = td.code_id AND tc.note = 'trial' "
        "JOIN devices pd ON pd.device_hash = td.device_hash "
        "JOIN activation_codes pc ON pc.id = pd.code_id AND pc.note != 'trial';"
    )
    trials["converted_to_paid"] = int(converted[0].get("n") or 0) if converted else 0

    # ---- paid activations ----
    paid_rows = run_sql(
        "SELECT c.id AS code_id, c.note, c.plan, c.created_at, c.expires_at, c.revoked_at AS code_revoked, "
        "c.redeem_by, d.id AS device_id, d.bound_at, d.last_seen_at, d.revoked_at AS device_revoked, d.device_name "
        "FROM activation_codes c LEFT JOIN devices d ON d.code_id = c.id WHERE c.note != 'trial';"
    )
    codes = {}
    for row in paid_rows:
        cid = row.get("code_id")
        src = source_of(row.get("note"))
        entry = codes.setdefault(cid, {"source": src, "activated": False, "active_devices": 0, "devices": 0, "expired": False, "revoked": False, "platforms": {}})
        expires = row.get("expires_at")
        if row.get("code_revoked") is not None or (expires is not None and int(expires) <= now):
            entry["expired"] = True if (expires is not None and int(expires) <= now) else entry["expired"]
            entry["revoked"] = True if row.get("code_revoked") is not None else entry["revoked"]
        if row.get("device_id"):
            entry["devices"] += 1
            entry["activated"] = True
            plat = platform_of(row.get("device_name"))
            entry["platforms"][plat] = entry["platforms"].get(plat, 0) + 1
            if row.get("device_revoked") is None and not entry["revoked"] and not entry["expired"]:
                entry["active_devices"] += 1
    activations = {}
    for entry in codes.values():
        src = entry["source"]
        bucket = activations.setdefault(src, {"codes": 0, "activated_codes": 0, "unactivated_codes": 0, "active_codes": 0, "active_devices": 0, "revoked_or_expired_devices": 0, "platforms": {}})
        bucket["codes"] += 1
        if entry["activated"]:
            bucket["activated_codes"] += 1
        else:
            bucket["unactivated_codes"] += 1
        if entry["active_devices"] > 0:
            bucket["active_codes"] += 1
        bucket["active_devices"] += entry["active_devices"]
        bucket["revoked_or_expired_devices"] += max(0, entry["devices"] - entry["active_devices"])
        for plat, n in entry["platforms"].items():
            bucket["platforms"][plat] = bucket["platforms"].get(plat, 0) + n

    # ---- connections ----
    conn_rows = run_sql(
        "SELECT d.last_seen_at, d.revoked_at AS device_revoked, d.device_name, c.expires_at, c.revoked_at AS code_revoked "
        "FROM devices d JOIN activation_codes c ON c.id = d.code_id;"
    )
    connections = {"active_devices": 0, "seen_5m": 0, "seen_35m": 0, "seen_24h": 0, "seen_7d": 0, "recent_by_platform": {}, "active_refresh_tokens": 0}
    for row in conn_rows:
        if row.get("device_revoked") is not None or row.get("code_revoked") is not None:
            continue
        expires = row.get("expires_at")
        if expires is not None and int(expires) <= now:
            continue
        connections["active_devices"] += 1
        seen = int(row.get("last_seen_at") or 0)
        plat = platform_of(row.get("device_name"))
        if seen >= now - 5 * 60_000:
            connections["seen_5m"] += 1
        if seen >= now - 35 * 60_000:
            connections["seen_35m"] += 1
            connections["recent_by_platform"][plat] = connections["recent_by_platform"].get(plat, 0) + 1
        if seen >= now - DAY_MS:
            connections["seen_24h"] += 1
        if seen >= now - 7 * DAY_MS:
            connections["seen_7d"] += 1
    tokens = run_sql(f"SELECT COUNT(*) AS n FROM refresh_tokens WHERE revoked_at IS NULL AND expires_at > {now};")
    connections["active_refresh_tokens"] = int(tokens[0].get("n") or 0) if tokens else 0

    result = {
        "generated_at": utc_time(now),
        "downloads": downloads,
        "trials": trials,
        "activations": activations,
        "connections": connections,
    }

    if args.json:
        print(json.dumps(result, ensure_ascii=False, indent=2))
        return

    print(f"Synoptic Planet 统计 · {result['generated_at']}（北京时间 {dt.datetime.now(dt.timezone(dt.timedelta(hours=8))).strftime('%Y-%m-%d %H:%M:%S')}）")
    print("仅聚合数字，不含邮箱、激活码、设备哈希、IP 或用户代理。\n")

    print("【下载】")
    if latest and not latest.get("error"):
        latest_parts = []
        for key, label in (("android", "Android"), ("mac", "Mac")):
            item = latest.get(key) or {}
            if item.get("version"):
                latest_parts.append(f"{label} {item['version']}")
        if latest_parts:
            print("当前线上: " + " · ".join(latest_parts))
    elif latest and latest.get("error"):
        print("当前线上版本: 暂时查不到")
    if downloads["total"] == 0:
        print("下载计数: 还没有记录（下载计数从本次部署后开始）")
    else:
        print(f"今日: {downloads['today']}（Android {downloads['today_by_platform'].get('android', 0)} / Mac {downloads['today_by_platform'].get('mac', 0)}）")
        print(f"近7天: {downloads['last_7d']} · 近30天: {downloads['last_30d']} · 累计: {downloads['total']}")
        if downloads["by_version"]:
            print("按平台/版本: " + " · ".join(f"{k}: {v}" for k, v in sorted(downloads["by_version"].items())))
    print()

    print("【试用】")
    print(f"累计 {trials['total']} 次 · 近24h +{trials['started_1d']} · 近7天 {trials['started_7d']} · 近30天 {trials['started_30d']}")
    print(f"进行中 {trials['active']} · 已过期 {trials['expired']} · 已吊销 {trials['revoked']}")
    plat_text = " · ".join(f"{k} {v}" for k, v in sorted(trials["by_platform"].items()))
    print(f"设备类型: {plat_text or '-'} · 试用后付费设备: {trials['converted_to_paid']}")
    print()

    print("【激活】")
    if not activations:
        print("没有记录")
    for src in ("Creem", "Afdian", "Direct", "Manual", "Other"):
        b = activations.get(src)
        if not b:
            continue
        plats = " · ".join(f"{k} {v}" for k, v in sorted(b["platforms"].items())) or "-"
        print(f"{src}: 码 {b['codes']}（已激活 {b['activated_codes']} / 待激活 {b['unactivated_codes']}），活跃设备 {b['active_devices']}，失效设备 {b['revoked_or_expired_devices']}，类型 {plats}")
    print()

    print("【连接】")
    print(f"活跃设备 {connections['active_devices']} · 活跃 refresh token {connections['active_refresh_tokens']}")
    print(f"最近连接（按 last_seen 估算）: 5分钟内 {connections['seen_5m']} · 35分钟内 {connections['seen_35m']} · 24小时内 {connections['seen_24h']} · 7天内 {connections['seen_7d']}")
    recent = " · ".join(f"{k} {v}" for k, v in sorted(connections["recent_by_platform"].items())) or "-"
    print(f"35分钟内按类型: {recent}")


if __name__ == "__main__":
    main()
