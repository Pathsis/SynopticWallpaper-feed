#!/usr/bin/env python3
"""Synoptic Planet 本地统计工具：下载 / 试用 / 购买发码 / 激活绑定 / 设备活跃。

只输出聚合数字和匿名短设备码；不输出邮箱、激活码、完整设备哈希、IP 或 UA。
数据来自 D1 (synoptic-auth) 和官网公开的下载版本信息。

用法:
  python3 stats.py                # 概览 + 最近记录
  python3 stats.py --recent 30    # 最近 30 条记录
  python3 stats.py --json         # JSON
  python3 stats.py --offline      # 不请求官网版本
"""
import argparse
import datetime as dt
import hashlib
import json
import os
import subprocess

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
        return "—"
    return dt.datetime.fromtimestamp(ms / 1000, dt.timezone.utc).strftime("%Y-%m-%d %H:%M:%S")


def fetch_json(url, timeout=10):
    # curl uses the Mac's system roots; Python here has no default CA bundle.
    proc = subprocess.run(
        ["curl", "-fsSL", "--max-time", str(timeout), "-A", "synoptic-stats/1.0", url],
        text=True, capture_output=True,
    )
    if proc.returncode != 0:
        raise RuntimeError(proc.stderr.strip().splitlines()[-1] if proc.stderr.strip() else f"curl {proc.returncode}")
    return json.loads(proc.stdout)


# As downloads are counted (site-downloads.js), and as people call them
PLATFORMS = (("android", "Android"), ("mac", "Mac"), ("windows", "Windows"), ("linux", "Linux"))


def platform_of(device_name):
    name = str(device_name or "")
    if name.startswith("Mac"):
        return "Mac"
    if name in ("Windows", "Linux"):
        return name
    if name:
        return "Android"
    return "Unknown"


def display_device(device_hash):
    """A stable short code for one device, derived from device_hash; the full hash is never printed."""
    if not device_hash:
        return "—"
    return "D-" + hashlib.sha256(("synoptic-display:" + str(device_hash)).encode()).hexdigest()[:8].upper()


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
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--json", action="store_true", help="JSON output")
    parser.add_argument("--offline", action="store_true", help="skip live website version lookup")
    parser.add_argument("--recent", type=int, default=15, help="how many recent records/download rows to show (default 15)")
    args = parser.parse_args()

    now = int(dt.datetime.now(dt.timezone.utc).timestamp() * 1000)
    today = dt.datetime.now(dt.timezone.utc).strftime("%Y-%m-%d")
    day_ms = 24 * 60 * 60 * 1000

    # ---- downloads (hourly aggregate only) ----
    download_rows = run_sql("SELECT hour, platform, version, count FROM download_counts ORDER BY hour DESC, platform, version;")
    latest = None
    if not args.offline:
        try:
            latest = fetch_json("https://synoptic.page/download/latest.json")
        except Exception as error:
            latest = {"error": str(error)}
    downloads = {
        "today": 0, "last_7d": 0, "last_30d": 0, "total": 0,
        "by_platform": {}, "by_version": {}, "today_by_platform": {}, "latest": latest,
        "recent": [],
    }
    for row in download_rows:
        n = int(row.get("count") or 0)
        hour = str(row.get("hour") or "")
        day = hour[:10]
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
        if len(downloads["recent"]) < args.recent:
            downloads["recent"].append({"hour": hour, "platform": platform_code, "version": version, "count": n})

    # ---- trials ----
    trial_rows = run_sql(
        "SELECT c.id AS code_id, c.created_at, c.expires_at, c.revoked_at AS code_revoked, "
        "d.bound_at, d.last_seen_at, d.revoked_at AS device_revoked, d.device_name, d.device_hash "
        "FROM activation_codes c LEFT JOIN devices d ON d.code_id = c.id WHERE c.note = 'trial';"
    )
    trials = {
        "total": len({r.get("code_id") for r in trial_rows}),
        "active": 0, "expired": 0, "revoked": 0,
        "started_1d": 0, "started_7d": 0, "started_30d": 0,
        "by_platform": {}, "converted_to_paid": 0,
    }
    records = []
    for row in trial_rows:
        created = int(row.get("created_at") or 0)
        expires = row.get("expires_at")
        code_revoked = row.get("code_revoked")
        device_revoked = row.get("device_revoked")
        if created >= now - day_ms:
            trials["started_1d"] += 1
        if created >= now - 7 * day_ms:
            trials["started_7d"] += 1
        if created >= now - 30 * day_ms:
            trials["started_30d"] += 1
        if code_revoked is not None or device_revoked is not None:
            status = "已吊销"
            trials["revoked"] += 1
        elif expires is not None and int(expires) <= now:
            status = "已过期"
            trials["expired"] += 1
        else:
            status = "进行中"
            trials["active"] += 1
        device_name = row.get("device_name")
        plat = platform_of(device_name)
        trials["by_platform"][plat] = trials["by_platform"].get(plat, 0) + 1
        records.append({
            "kind": "Trial", "status": status, "device_code": display_device(row.get("device_hash")),
            "device_name": device_name or "—", "purchase_at": None, "sent_at": None,
            "code_created_at": created, "bound_at": row.get("bound_at"), "last_seen_at": row.get("last_seen_at"),
            "expires_at": expires, "is_trial": True,
        })
    converted = run_sql(
        "SELECT COUNT(DISTINCT td.device_hash) AS n FROM devices td "
        "JOIN activation_codes tc ON tc.id = td.code_id AND tc.note = 'trial' "
        "JOIN devices pd ON pd.device_hash = td.device_hash "
        "JOIN activation_codes pc ON pc.id = pd.code_id AND pc.note != 'trial';"
    )
    trials["converted_to_paid"] = int(converted[0].get("n") or 0) if converted else 0

    # ---- paid activations + Afdian orders ----
    paid_rows = run_sql(
        "SELECT c.id AS code_id, c.note, c.plan, c.created_at, c.expires_at, c.revoked_at AS code_revoked, "
        "c.redeem_by, d.id AS device_id, d.bound_at, d.last_seen_at, d.revoked_at AS device_revoked, "
        "d.device_name, d.device_hash "
        "FROM activation_codes c LEFT JOIN devices d ON d.code_id = c.id WHERE c.note != 'trial';"
    )
    order_rows = run_sql(
        "SELECT code_id, status, error, created_at, message_sent_at FROM afdian_orders ORDER BY created_at DESC;"
    )
    orders_by_code = {r.get("code_id"): r for r in order_rows if r.get("code_id")}
    codes = {}
    for row in paid_rows:
        cid = row.get("code_id")
        entry = codes.setdefault(cid, {
            "source": source_of(row.get("note")), "note": str(row.get("note") or ""),
            "created_at": int(row.get("created_at") or 0), "expires_at": row.get("expires_at"),
            "code_revoked": row.get("code_revoked"), "redeem_by": row.get("redeem_by"), "devices": [],
        })
        if row.get("device_id"):
            entry["devices"].append({
                "device_id": row.get("device_id"), "device_code": display_device(row.get("device_hash")),
                "device_name": row.get("device_name") or "—", "bound_at": row.get("bound_at"),
                "last_seen_at": row.get("last_seen_at"), "device_revoked": row.get("device_revoked"),
            })
    activations = {}
    for cid, entry in codes.items():
        order = orders_by_code.get(cid)
        purchase_at = int(order.get("created_at")) if order and order.get("created_at") is not None else None
        sent_at = int(order.get("message_sent_at")) if order and order.get("message_sent_at") is not None else None
        src = entry["source"]
        bucket = activations.setdefault(src, {"codes": 0, "activated_codes": 0, "unactivated_codes": 0, "active_codes": 0, "active_devices": 0, "revoked_or_expired_devices": 0, "platforms": {}})
        bucket["codes"] += 1
        expired = entry["expires_at"] is not None and int(entry["expires_at"]) <= now
        revoked = entry["code_revoked"] is not None
        if entry["devices"]:
            bucket["activated_codes"] += 1
            active_on_code = 0
            for dev in entry["devices"]:
                plat = platform_of(dev["device_name"])
                bucket["platforms"][plat] = bucket["platforms"].get(plat, 0) + 1
                active = dev["device_revoked"] is None and not expired and not revoked
                if active:
                    active_on_code += 1
                    bucket["active_devices"] += 1
                    status = "活跃"
                elif dev["device_revoked"] is not None:
                    status = "已解绑"
                elif revoked or expired:
                    status = "已失效"
                else:
                    status = "未知"
                records.append({
                    "kind": src, "status": status, "device_code": dev["device_code"], "device_name": dev["device_name"],
                    "purchase_at": purchase_at, "sent_at": sent_at, "code_created_at": entry["created_at"],
                    "bound_at": dev["bound_at"], "last_seen_at": dev["last_seen_at"], "expires_at": entry["expires_at"], "is_trial": False,
                })
            if active_on_code:
                bucket["active_codes"] += 1
            bucket["revoked_or_expired_devices"] += len(entry["devices"]) - active_on_code
        else:
            bucket["unactivated_codes"] += 1
            pending_expired = entry["redeem_by"] is not None and int(entry["redeem_by"]) <= now
            status = "待激活(已过期)" if pending_expired else "待激活"
            if revoked or expired:
                status = "已失效"
            records.append({
                "kind": src, "status": status, "device_code": "—", "device_name": "—",
                "purchase_at": purchase_at, "sent_at": sent_at, "code_created_at": entry["created_at"],
                "bound_at": None, "last_seen_at": None, "expires_at": entry["expires_at"], "is_trial": False,
            })

    records.sort(key=lambda r: max(x for x in (r["purchase_at"], r["sent_at"], r["bound_at"], r["last_seen_at"], r["code_created_at"]) if x is not None), reverse=True)
    records = records[: args.recent]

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
        if seen >= now - day_ms:
            connections["seen_24h"] += 1
        if seen >= now - 7 * day_ms:
            connections["seen_7d"] += 1
    tokens = run_sql(f"SELECT COUNT(*) AS n FROM refresh_tokens WHERE revoked_at IS NULL AND expires_at > {now};")
    connections["active_refresh_tokens"] = int(tokens[0].get("n") or 0) if tokens else 0

    result = {"generated_at": utc_time(now), "downloads": downloads, "records": records, "trials": trials, "activations": activations, "connections": connections}
    if args.json:
        print(json.dumps(result, ensure_ascii=False, indent=2))
        return

    print(f"Synoptic Planet 统计 · {result['generated_at']} UTC（北京时间 {dt.datetime.now(dt.timezone(dt.timedelta(hours=8))).strftime('%Y-%m-%d %H:%M:%S')}）")
    print("仅聚合/匿名信息，不含邮箱、激活码、完整设备哈希、IP 或 UA。\n")

    print("【下载】")
    if latest and not latest.get("error"):
        parts = []
        for key, label in PLATFORMS:
            item = latest.get(key) or {}
            if item.get("version"):
                parts.append(f"{label} {item['version']}")
        if parts:
            print("当前线上: " + " · ".join(parts))
    if downloads["total"] == 0:
        print("下载计数: 还没有记录（按小时聚合，计数从部署后开始）")
    else:
        print(f"今日 {downloads['today']}（{' / '.join(f"{label} {downloads['today_by_platform'].get(key, 0)}" for key, label in PLATFORMS)}） · 近7天 {downloads['last_7d']} · 近30天 {downloads['last_30d']} · 累计 {downloads['total']}")
        print("按平台/版本: " + " · ".join(f"{k}: {v}" for k, v in sorted(downloads["by_version"].items())))
    if downloads["recent"]:
        print("最近下载（UTC 小时 · 平台 · 版本 · 次数）:")
        for row in downloads["recent"]:
            print(f"  {row['hour']}  {row['platform']:<8} {row['version']:<8} {row['count']}")
    else:
        print("最近下载: 暂无")
    print()

    print("【最近记录】")
    print(f"{'设备码':<10} {'设备':<26} {'来源':<6} {'状态':<10} {'购买事件(UTC)':<20} {'发码事件(UTC)':<20} {'建码事件(UTC)':<20} {'绑定事件(UTC)':<20} {'活跃事件(UTC)':<20}")
    for r in records:
        print(f"{r['device_code']:<10} {str(r['device_name'])[:26]:<26} {r['kind']:<6} {r['status']:<10} {utc_time(r['purchase_at']):<20} {utc_time(r['sent_at']):<20} {utc_time(r['code_created_at']):<20} {utc_time(r['bound_at']):<20} {utc_time(r['last_seen_at']):<20}")
    print("注: 设备码由 device_hash 衍生的短码，同一设备在试用/购买/绑定时一致；Creem 的购买时间和发码时间不在 D1（发码由 Creem 邮件发送，首次激活才建码）；Direct/Manual 无购买/发码时间。\n")

    print("【试用】")
    print(f"累计 {trials['total']} 次 · 近24h +{trials['started_1d']} · 近7天 {trials['started_7d']} · 近30天 {trials['started_30d']}")
    print(f"进行中 {trials['active']} · 已过期 {trials['expired']} · 已吊销 {trials['revoked']}")
    print("设备类型: " + (" · ".join(f"{k} {v}" for k, v in sorted(trials["by_platform"].items())) or "-") + f" · 试用后付费设备: {trials['converted_to_paid']}")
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
    print("35分钟内按类型: " + (" · ".join(f"{k} {v}" for k, v in sorted(connections["recent_by_platform"].items())) or "-"))


if __name__ == "__main__":
    main()
