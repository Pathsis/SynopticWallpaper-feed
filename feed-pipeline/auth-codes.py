#!/usr/bin/env python3
"""Generate direct-distribution activation codes for SynopticWallpaper.

The SQL (hashes only, safe to apply to Cloudflare D1) goes to stdout; the plaintext codes for
delivery to buyers go to --csv (default: codes.csv). Example:

  python3 auth-codes.py --count 10 --days 365 --max-devices 2 --note "launch batch" \
      --csv launch-codes.csv > launch-codes.sql
  wrangler d1 execute synoptic-auth --file=launch-codes.sql --remote

Codes normalize to uppercase alphanumerics; the hash is SHA-256 of that canonical form.
"""
from __future__ import annotations

import argparse
import csv
import hashlib
import secrets
import sys
import time
import uuid
from datetime import datetime, timezone
from pathlib import Path

ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"


def normalize_code(raw: str) -> str:
    return "".join(ch for ch in raw.upper() if ch.isalnum())


def hash_code(raw: str) -> str:
    return hashlib.sha256(normalize_code(raw).encode("utf-8")).hexdigest()


def generate_code(groups: int = 4, group_len: int = 4) -> str:
    parts = ["".join(secrets.choice(ALPHABET) for _ in range(group_len)) for _ in range(groups)]
    return "SW-" + "-".join(parts)


def sql_escape(text: str) -> str:
    return text.replace("'", "''")


def build_rows(count: int, plan: str, days: int | None, max_devices: int, note: str):
    now_ms = int(time.time() * 1000)
    expires_at = now_ms + days * 86_400_000 if days and days > 0 else None
    rows = []
    for _ in range(count):
        code = generate_code()
        code_id = f"code_{uuid.uuid4().hex}"
        rows.append(
            {
                "code": code,
                "id": code_id,
                "hash": hash_code(code),
                "plan": plan,
                "max_devices": max_devices,
                "expires_at": expires_at,
                "note": note,
                "created_at": now_ms,
            }
        )
    return rows


def to_sql(rows) -> str:
    lines = []
    for row in rows:
        expires = "NULL" if row["expires_at"] is None else str(row["expires_at"])
        note = "NULL" if not row["note"] else "'" + sql_escape(row["note"]) + "'"
        lines.append(
            "INSERT INTO activation_codes "
            "(id, code_hash, plan, max_devices, expires_at, revoked_at, note, created_at) "
            f"VALUES ('{sql_escape(row['id'])}', '{row['hash']}', '{sql_escape(row['plan'])}', "
            f"{row['max_devices']}, {expires}, NULL, {note}, {row['created_at']});"
        )
    return "\n".join(lines) + ("\n" if lines else "")


def write_csv(rows, path: Path) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("w", newline="", encoding="utf-8") as handle:
        writer = csv.writer(handle)
        writer.writerow(["code", "id", "plan", "max_devices", "expires_at", "note"])
        for row in rows:
            expires = (
                datetime.fromtimestamp(row["expires_at"] / 1000, tz=timezone.utc).isoformat()
                if row["expires_at"] is not None
                else "never"
            )
            writer.writerow(
                [row["code"], row["id"], row["plan"], row["max_devices"], expires, row["note"]]
            )


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--count", type=int, default=1)
    parser.add_argument("--plan", default="direct")
    parser.add_argument("--days", type=int, default=0, help="0 = never expires")
    parser.add_argument("--max-devices", type=int, default=2)
    parser.add_argument("--note", default="")
    parser.add_argument("--csv", type=Path, default=Path("codes.csv"))
    args = parser.parse_args(argv)
    if args.count < 1 or args.count > 100000:
        parser.error("--count must be between 1 and 100000")
    if args.max_devices < 1 or args.max_devices > 20:
        parser.error("--max-devices must be between 1 and 20")
    rows = build_rows(args.count, args.plan, args.days, args.max_devices, args.note)
    write_csv(rows, args.csv)
    sys.stdout.write(to_sql(rows))
    print(f"wrote {len(rows)} plaintext codes to {args.csv}", file=sys.stderr)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
