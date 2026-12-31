"""The typhoons under way for the new app, as the National Meteorological Center of China has them (typhoon.nmc.cn), asked for here once for everybody: a question
every half an hour, and one more for each storm. planet_typhoons.py OUT [LAST] writes OUT/planet/typhoons.json, but not when LAST is younger than that.

{"version": 1, "made": seconds, "storms": [{"zh": "烟花", "en": "IN-FA", "hpa": 955, "wind": 42, "reach": [km of force 7, km of force 10],
"past": [[lon, lat, "STY"], ...], "ahead": [[lon, lat, "TY", hours], ...]}]}
Only what is on their list is a typhoon. Half a list is worse than an old one: where one storm cannot be had nothing is written, and the app goes by `made`.
"""
from __future__ import annotations

import json
import re
import sys
import time
from pathlib import Path
from typing import Any, Callable

import pack_feed as feed

OLD = 28 * 60  # the job runs every ten minutes
MOST = 4


def inside(text: str) -> dict[str, Any]:
    """The answers are calls of a function; what counts is in the brackets."""
    v = json.loads(text[text.index("{"):text.rindex("}") + 1])
    if not isinstance(v, dict):
        raise ValueError("not a list")
    return v


def active(text: str) -> list[str]:
    """The numbers of the storms under way."""
    under_way = [str(t[0]) for t in inside(text)["typhoonList"] if len(t) > 7 and str(t[7]).lower() == "start"]
    return [i for i in under_way if re.fullmatch(r"[A-Za-z0-9_-]+", i)][:MOST]


def number(v: Any, other: float | None = None) -> float | None:
    try:
        return float(v)
    except (TypeError, ValueError):
        return other


def place(p: list, i: int) -> list[float] | None:
    lon, lat = (number(p[k]) if len(p) > k else None for k in (i, i + 1))
    return [lon, lat] if lon is not None and lat is not None and abs(lon) <= 360 and abs(lat) <= 90 else None


def grade(v: Any, other: str) -> str:
    return v.upper() if isinstance(v, str) and v else other


def storm(text: str) -> dict[str, Any]:
    t = inside(text)["typhoon"]
    out: dict[str, Any] = {"zh": str(t[2] or "").strip(), "en": str(t[1] or "").strip(), "hpa": 995, "wind": 20, "reach": [200, 70], "past": [], "ahead": []}
    for p in t[8]:
        at = place(p, 4)
        if not at:
            continue
        g = grade(p[3], "TS")
        out["past"].append(at + [g])
        out["hpa"], out["wind"] = round(number(p[6] if len(p) > 6 else None, 995)), round(number(p[7] if len(p) > 7 else None, 20))
        for ring in (p[10] if len(p) > 10 else None) or []:
            mean = sum(number(v, 0.0) for v in ring[1:5]) / 4
            for k, name in enumerate(("30", "50")):
                if mean > 0 and str(ring[0]).startswith(name):
                    out["reach"][k] = round(mean)
        # The forecast that came with the newest place that has one
        told = p[11] if len(p) > 11 and isinstance(p[11], dict) else {}
        ahead = []
        for q in told.get("BABJ") or next(iter(told.values()), None) or []:
            to, hours = place(q, 2), number(q[0])
            if to and hours and hours > 0:
                ahead.append(to + [grade(q[7] if len(q) > 7 else None, g), round(hours)])
        if ahead:
            out["ahead"] = sorted(ahead, key=lambda a: a[3])
    if not out["past"]:
        raise ValueError("a storm without a place")
    return out


def everything(get: Callable[[str], str]) -> list[dict[str, Any]]:
    return [storm(get(feed.NMC_TYPHOON_VIEW + i)) for i in active(get(feed.NMC_TYPHOON_LIST))]


def main() -> int:
    out, now = Path(sys.argv[1]) / "planet/typhoons.json", int(time.time())
    try:
        last = json.loads(Path(sys.argv[2]).read_text()) if len(sys.argv) > 2 else {}
    except (OSError, ValueError):
        last = {}
    if last.get("version") == 1 and 0 <= now - last.get("made", 0) < OLD:
        print("typhoons: asked for a short while ago")
        return 0
    storms = everything(lambda url: feed.http_get_bytes(url, timeout=15).decode("utf-8", "replace"))
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(json.dumps({"version": 1, "made": now, "storms": storms}, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    print("typhoons:", [f"{s['zh']} {s['en']}, {len(s['past'])} places, {len(s['ahead'])} ahead" for s in storms] or "none", out.stat().st_size, "bytes")
    return 0


if __name__ == "__main__":
    sys.exit(main())
