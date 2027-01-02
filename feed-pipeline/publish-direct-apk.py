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
PLANET = ("planet/synoptic-planet.apk", "planet/latest.json", "https://api.synoptic.page/download/planet/latest")


# The same for Macs. The version code is that of `update::number`: 1.0.13 is 1000013
MAC = ("planet/synoptic-planet.dmg", "planet/latest-mac.json", "https://api.synoptic.page/download/mac/latest")

# And for Windows: the installer that GitHub has built (desktop.yml), never one from somebody's own computer
WINDOWS = ("planet/synoptic-planet-setup.exe", "planet/latest-windows.json", "https://api.synoptic.page/download/windows/latest")


def wrong_with_setup(setup: Path, name: str) -> str | None:
    """Why an installer is not to be published. What is packed in it was looked at where it was made."""
    b = setup.read_bytes()
    if b[:2] != b"MZ" or "Synoptic Planet Setup".encode("utf-16-le") not in b:
        return "it is not the installer"
    if f"ProductVersion\0\0{name}\0".encode("utf-16-le") not in b and f"ProductVersion\0{name}\0".encode("utf-16-le") not in b:
        return f"it is not version {name}"
    return None


def number(name: str) -> int:
    n = 0
    for p in name.split(".")[:3]:
        n = n * 1000 + int(p)
    return n


def wrong_with_image(image: Path, name: str) -> str | None:
    """Why a disk image is not to be published."""
    import plistlib
    import tempfile
    with tempfile.TemporaryDirectory() as at:
        if subprocess.run(["hdiutil", "attach", "-quiet", "-nobrowse", "-readonly", "-noautoopen", "-mountpoint", at, str(image)]).returncode:
            return "it cannot be opened"
        try:
            app = Path(at) / "Synoptic Planet.app"
            info = plistlib.loads((app / "Contents/Info.plist").read_bytes())
            said = (info.get("CFBundleIdentifier"), info.get("CFBundleShortVersionString"))
            if said != ("page.pathos.synoptic.planet", name):
                return f"it is {said}, not version {name}"
            core = (app / "Contents/MacOS/synoptic-planet").read_bytes()
            if b"https://api.synoptic.page" not in core or b"http://localhost" in core:
                return "it speaks to another server"
            if str(Path.home()).encode() in core:
                return "the name of a folder of this Mac is in it"
            if subprocess.run(["codesign", "--verify", "--deep", "--strict", str(app)], capture_output=True).returncode:
                return "its signature does not hold"
        finally:
            subprocess.run(["hdiutil", "detach", "-quiet", "-force", at])
    return None


# Who signs the new app: the key of the former one
SIGNER = "72110188c1864677cacf4b0e907bf3fb5948bce581ce56575e633ac4a996e3ca"


def wrong_with(apk: Path, code: int, name: str) -> str | None:
    """Why a package of the new app is not to be published; what cannot be found out counts as wrong."""
    import os
    import re
    import zipfile
    with zipfile.ZipFile(apk) as z:
        code_files = b"".join(z.read(n) for n in z.namelist() if n.endswith(".dex"))
        core = b"".join(z.read(n) for n in z.namelist() if n.endswith("libsynoptic_planet.so"))
    # So the keys of a package for its owner only are written in it (build type `own`)
    if b"qweather=" in code_files or b"qweather_host=" in code_files:
        return "it carries its owner's keys: publish app-release.apk, not app-own.apk"
    if b"https://api.synoptic.page" not in core:
        return "it speaks to another server"
    sdk = Path(os.environ.get("ANDROID_HOME") or Path.home() / "Library/Android/sdk") / "build-tools"
    tools = sorted((d for d in sdk.glob("*") if (d / "aapt2").exists() and (d / "apksigner").exists()), key=lambda d: [int(x) for x in re.findall(r"\d+", d.name)])
    if not tools:
        return "aapt2 and apksigner are not there to look into it"
    ask = lambda *cmd: subprocess.run([str(c) for c in cmd], text=True, capture_output=True, check=True).stdout
    try:
        said = re.search(r"package: name='([^']+)' versionCode='(\d+)' versionName='([^']+)'", ask(tools[-1] / "aapt2", "dump", "badging", apk))
        signers = re.findall(r"certificate SHA-256 digest: ([0-9a-f]{64})", ask(tools[-1] / "apksigner", "verify", "--print-certs", apk))
    except subprocess.CalledProcessError as e:
        return f"it cannot be read: {e.stderr.strip()[:200]}"
    if not said or said.groups() != ("page.pathos.synoptic.planet", str(code), name):
        return f"it is {said.groups() if said else 'nothing known'}, not version {name} ({code})"
    if set(signers) != {SIGNER}:
        return "it is signed by somebody else"
    return None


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
    parser.add_argument("--version-code", type=int, help="not for a Mac, where it follows from the name")
    parser.add_argument("--version-name", required=True)
    parser.add_argument("--notes", default="")
    parser.add_argument("--bucket", default="synoptic-downloads")
    parser.add_argument("--config", default="wrangler.toml")
    parser.add_argument("--manifest-only", action="store_true", help="update latest.json without re-uploading the APK")
    parser.add_argument("--product", choices=["direct", "planet", "mac", "windows"], default="direct")
    args = parser.parse_args(argv)
    apk_key, manifest_key, apk_url = {"planet": PLANET, "mac": MAC, "windows": WINDOWS}.get(args.product, (APK_KEY, MANIFEST_KEY, APK_URL))
    if args.product in ("mac", "windows"):
        args.version_code = number(args.version_name)
    elif args.version_code is None:
        parser.error("--version-code is missing")

    apk = args.apk.resolve()
    if not apk.is_file():
        parser.error(f"APK not found: {apk}")
    if args.product == "planet" and (why := wrong_with(apk, args.version_code, args.version_name)):
        parser.error(why)
    if args.product == "mac" and (why := wrong_with_image(apk, args.version_name)):
        parser.error(why)
    if args.product == "windows" and (why := wrong_with_setup(apk, args.version_name)):
        parser.error(why)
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
            f"--file={apk}", "--content-type=" + ({"mac": "application/x-apple-diskimage", "windows": "application/vnd.microsoft.portable-executable"}.get(args.product, "application/vnd.android.package-archive")),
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
