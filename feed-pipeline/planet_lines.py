"""Lines for the new app, of the whole Earth: where it will be much colder at the same hour tomorrow (cooling.py), and in its season the stationary front of
East Asia (stationary_fronts.py, which was checked nowhere else). planet_lines.py OUT [LAST] writes OUT/planet/lines.json if there is a newer run than in LAST.

{"version": 1, "cycle": seconds, "frames": [{"valid": seconds, "cooling": [{"c": 8, "line": [lon, lat, lon, lat, ...]}], "peaks": [[lon, lat, degrees]], "stationary": [[lon, lat, ...]]}]}
All numbers are tenths of a degree but for `c`. Along a line of cooling it gets colder to the left; a closed one ends where it starts.
"""
from __future__ import annotations

import concurrent.futures
import json
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path

import numpy as np

import cooling
import pack_feed as feed
import stationary_fronts

HOURS = (0, 6, 12)
NORTH, SOUTH = 72.0, -56.0  # beyond are ice and night, where such falls are nothing special
OVER = 30.0  # degrees that the grid goes on beyond 180, either way, so that no line ends there
MOST_PEAKS = 40


def tenths(line: np.ndarray) -> list[int]:
    lon = (line[:, 0] + 180.0) % 360.0 - 180.0
    return np.rint(np.column_stack([lon, line[:, 1]]) * 10).astype(int).ravel().tolist()


def round_the_earth(field: np.ndarray) -> np.ndarray:
    """From 0 to 359.5 E, south first, to 180 + OVER W to 180 + OVER E within the latitudes."""
    n = int(OVER / cooling.STEP)
    a = np.roll(field, field.shape[1] // 2, axis=1)
    a = np.hstack([a[:, -n:], a, a[:, :n]])
    return a[int((SOUTH + 90) / cooling.STEP):int((NORTH + 90) / cooling.STEP) + 1]


def colder(now: np.ndarray, later: np.ndarray) -> tuple[list[dict], list[list[int]]]:
    lines, peaks = cooling.find(-180.0 - OVER, SOUTH, round_the_earth(now), round_the_earth(later))
    # What lies beyond 180 is there twice: it belongs to the side its middle is on
    here = lambda lon: -180.0 <= lon < 180.0
    kept = [{"c": int(c), "line": tenths(cooling.thin(line))} for c, line in lines if here(float(line[:, 0].mean()))]
    return kept, [[round(((lon + 180) % 360 - 180) * 10), round(lat * 10), round(fall)] for lon, lat, fall in peaks if here(lon)][:MOST_PEAKS]


def stationary(cycle: datetime, fhr: int) -> list[list[int]]:
    valid = cycle + timedelta(hours=fhr)
    if not feed.fronts_in_season(valid):
        return []
    here = feed.fetch_fronts_fields(cycle, fhr, feed.FRONTS_FIELDS)
    before = feed.fetch_fronts_fields(valid - timedelta(hours=12), 0, feed.FRONTS_FIELDS)
    rain = feed.fetch_fronts_fields(cycle, fhr + 6, {f"APCP:surface:{fhr}-{fhr + 6} hour acc fcst": "rain"})["rain"]
    found = (stationary_fronts.clip_west(f) for f in stationary_fronts.find(feed.FRONTS_DOMAIN[0], feed.FRONTS_DOMAIN[2], here, before, rain))
    return [tenths(f) for f in found if f is not None]


def main() -> int:
    out = Path(sys.argv[1])
    now = datetime.now(timezone.utc)
    last = json.loads(Path(sys.argv[2]).read_text()) if len(sys.argv) > 2 and Path(sys.argv[2]).exists() else {}
    picked = feed.probe_latest_gfs_cycle(now)
    if picked is None:
        print("lines: no run of the model")
        return 0
    cycle = picked[0]
    if last.get("cycle", 0) >= int(cycle.timestamp()) and last.get("version") == 1:
        print("lines: nothing newer")
        return 0
    if not feed.http_head_ok(feed.gfs_half_degree_url(cycle, HOURS[-1] + 24) + ".idx"):
        print("lines: the run is not complete yet")
        return 0
    wanted = sorted({h + d for h in HOURS for d in (0, 24)})
    with concurrent.futures.ThreadPoolExecutor(6) as pool:
        list(pool.map(lambda h: feed.temperature_of_the_globe(cycle, h), wanted))
    frames = []
    for h in HOURS:
        lines, peaks = colder(feed.temperature_of_the_globe(cycle, h), feed.temperature_of_the_globe(cycle, h + 24))
        try:
            fronts = stationary(cycle, h)
        except Exception as e:  # one may be missing without the other
            print(f"stationary fronts: {type(e).__name__}: {e}")
            fronts = []
        frames.append({"valid": int((cycle + timedelta(hours=h)).timestamp()), "cooling": lines, "peaks": peaks, "stationary": fronts})
        print(f"lines for {cycle + timedelta(hours=h):%d. %H}: {len(lines)} of cooling, {len(peaks)} peaks, {len(fronts)} stationary")
    (out / "planet").mkdir(parents=True, exist_ok=True)
    text = json.dumps({"version": 1, "cycle": int(cycle.timestamp()), "frames": frames}, separators=(",", ":"))
    (out / "planet/lines.json").write_text(text)
    print(f"lines.json: {len(text) // 1000} KB")
    return 0


if __name__ == "__main__":
    sys.exit(main())
