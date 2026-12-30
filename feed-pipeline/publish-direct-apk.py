#!/usr/bin/env python3
"""Publish a signed direct-distribution APK to R2 and update the in-app update manifest.

Uploads:
  1. synoptic-downloads/synopticwallpaper-direct.apk
  2. synoptic-downloads/latest.json  (versionCode/versionName/sha256/size/notes/apkUrl)

Usage:
  python3 publish-direct-apk.py --apk ../../SynopticWallpaper/app/build/outputs/apk/direct/release/app-direct-release.apk \
      --version-code 303 --version-name 2.3.0 --notes "更新内容"
"""
from __future__ import annotations

import argparse
import datetime
import hashlib
import json
import subprocess
import sys
import tempfile
from pathlib import Path

APK_KEY = "synopticwallpaper-direct.apk"
MANIFEST_KEY = "latest.json"
APK_URL = "https://api.synoptic.pathos.page/download/direct/latest"
# The new app, Synoptic Planet, beside the former one (download-service.js)
PLANET = ("planet/synoptic-planet.apk", "planet/latest.json", "https://api.synoptic.pathos.page/download/planet/latest")


def own_keys_in(apk: Path) -> bool:
    """Whether a package of the new app was built with its owner's keys (`-Pown`): such a one is never published."""
    import zipfile
    planet = Path(__file__).resolve().parents[2] / "SynopticPlanet/android/local.properties"
    named = [line.split("=", 1)[1].strip() for line in planet.read_text().splitlines() if line.startswith("own.keys=")] if planet.exists() else []
    values = [v.strip().encode() for f in named if Path(f).exists() for v in (x.split("=", 1)[1] for x in Path(f).read_text().splitlines() if "=" in x) if len(v.strip()) > 15]
    with zipfile.ZipFile(apk) as z:
        return any(v in z.read(n) for n in z.namelist() if n.endswith(".dex") for v in values)


def run(cmd: list[str]) -> None:
    env = dict(**__import__("os").environ)
    env["WRANGLER_HIDE_BANNER"] = "true"
    proc = subprocess.run(cmd, env=env, text=True, capture_output=True)
    if proc.returncode != 0:
        sys.stderr.write(proc.stdout)
        sys.stderr.write(proc.stderr)
        raise SystemExit(proc.returncode)


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--apk", required=True, type=Path)
    parser.add_argument("--version-code", required=True, type=int)
    parser.add_argument("--version-name", required=True)
    parser.add_argument("--notes", default="")
    parser.add_argument("--bucket", default="synoptic-downloads")
    parser.add_argument("--config", default="wrangler.toml")
    parser.add_argument("--manifest-only", action="store_true", help="update latest.json without re-uploading the APK")
    parser.add_argument("--product", choices=["direct", "planet"], default="direct")
    args = parser.parse_args(argv)
    apk_key, manifest_key, apk_url = PLANET if args.product == "planet" else (APK_KEY, MANIFEST_KEY, APK_URL)

    apk = args.apk.resolve()
    if not apk.is_file():
        parser.error(f"APK not found: {apk}")
    if args.product == "planet" and own_keys_in(apk):
        parser.error("this package carries its owner's keys; build it without -Pown")
    data = apk.read_bytes()
    sha = hashlib.sha256(data).hexdigest()
    manifest = {
        "versionCode": args.version_code,
        "versionName": args.version_name,
        "sha256": sha,
        "size": len(data),
        "notes": args.notes,
        "publishedAt": datetime.datetime.now(datetime.timezone.utc).isoformat().replace("+00:00", "Z"),
        "apkUrl": apk_url,
    }
    if not args.manifest_only:
        run([
            "wrangler", "r2", "object", "put", f"{args.bucket}/{apk_key}",
            f"--file={apk}", "--content-type=application/vnd.android.package-archive",
            "--remote", "-c", args.config,
        ])
    with tempfile.TemporaryDirectory() as tmp:
        manifest_path = Path(tmp) / MANIFEST_KEY
        manifest_path.write_text(json.dumps(manifest, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        run([
            "wrangler", "r2", "object", "put", f"{args.bucket}/{manifest_key}",
            f"--file={manifest_path}", "--content-type=application/json",
            "--remote", "-c", args.config,
        ])
    print(json.dumps(manifest, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
