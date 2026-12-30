"""The temperature 2 m above the USA, every 3 km, for the new app: NOAA's HRRR, a new run every hour. planet_hrrr.py OUT PLANET_PACK [LAST] writes
OUT/planet/1/fine-<hour>-<run>.syn and OUT/planet/fine.json if there is a newer run than in LAST: the hour that has begun and the two that follow.

A cell of 0.04 degrees, from 125 W and 50 N on, is a byte pair in two planes one below the other (NY rows each): how many fifths of a degree above -80 C, high byte first; 0
where the model does not reach.
"""
from __future__ import annotations

import concurrent.futures
import json
import subprocess
import sys
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path

import numpy as np

import pack_feed as feed

STEP, WEST, NORTH = 0.04, -125.0, 50.0
NX, NY = 1476, 652  # both a multiple of four
HOURS = 3


def cells() -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    """Of the middle of every cell of ours the column and the row in the model's grid, and whether it is inside."""
    lon, lat = np.meshgrid(WEST + (np.arange(NX) + 0.5) * STEP, NORTH - (np.arange(NY) + 0.5) * STEP)
    x, y = feed._hrrr_xy(lon, lat)
    x0, y0 = feed._hrrr_xy(np.array([feed.HRRR_LON1]), np.array([feed.HRRR_LAT1]))
    c, r = (x - float(x0[0])) / feed.HRRR_DX, (y - float(y0[0])) / feed.HRRR_DX
    return c, r, (c >= 1) & (c <= feed.HRRR_NX - 2) & (r >= 1) & (r <= feed.HRRR_NY - 2)


def planes(celsius: np.ndarray, inside: np.ndarray) -> np.ndarray:
    v = np.where(inside, np.clip(np.rint((celsius + 80.0) * 5.0), 1, 1000), 0).astype(np.uint16)
    return np.vstack([(v >> 8).astype(np.uint8), (v & 255).astype(np.uint8)])


def temperature(run: datetime, fhr: int) -> np.ndarray:
    url = f"{feed.HRRR_BUCKET}/hrrr.{run:%Y%m%d}/conus/hrrr.t{run:%H}z.wrfsfcf{fhr:02d}.grib2"
    where = feed.locate_hrrr_idx_fields(feed.http_get_bytes(url + ".idx", timeout=12).decode("utf-8", errors="replace"))["TMP:2 m above ground"]
    v, ni, nj = feed.decode_grib2_raw_values(feed.http_get_bytes(url, byte_range=where, timeout=30))
    if (ni, nj) != (feed.HRRR_NX, feed.HRRR_NY):
        raise RuntimeError(f"another grid: {ni} x {nj}")
    return v - 273.15


def newest(now: datetime) -> datetime | None:
    """The newest run that reaches the last hour wanted."""
    begun = now.replace(minute=0, second=0, microsecond=0)
    for back in range(1, 8):
        run = begun - timedelta(hours=back)
        if feed.http_head_ok(f"{feed.HRRR_BUCKET}/hrrr.{run:%Y%m%d}/conus/hrrr.t{run:%H}z.wrfsfcf{back + HOURS - 1:02d}.grib2.idx"):
            return run
    return None


def main() -> int:
    out, packer = Path(sys.argv[1]), sys.argv[2]
    now = datetime.now(timezone.utc)
    try:
        last = json.loads(Path(sys.argv[3]).read_text()) if len(sys.argv) > 3 else {}
    except (OSError, ValueError):
        last = {}
    run = newest(now)
    if run is None:
        print("fine: no run of the model")
        return 0
    if last.get("run", 0) >= int(run.timestamp()) and last.get("version") == 1:
        print("fine: nothing newer")
        return 0
    first = int((now.replace(minute=0, second=0, microsecond=0) - run).total_seconds()) // 3600
    c, r, inside = cells()
    with concurrent.futures.ThreadPoolExecutor(HOURS) as pool:
        fields = list(pool.map(lambda h: temperature(run, h), range(first, first + HOURS)))
    (out / "planet/1").mkdir(parents=True, exist_ok=True)
    frames = []
    for h, t in zip(range(first, first + HOURS), fields):
        valid = int((run + timedelta(hours=h)).timestamp())
        raw, name = out / "fine.raw", f"planet/1/fine-{valid}-{int(run.timestamp())}.syn"
        raw.write_bytes(planes(feed._hrrr_sample(t, c, r), inside).tobytes())
        subprocess.run([packer, "plane", str(raw), str(out / name), str(NX), str(2 * NY), str(valid)], check=True)
        frames.append({"valid": valid, "file": name, "bytes": (out / name).stat().st_size})
        print(f"{name}: {frames[-1]['bytes'] // 1000} KB, {t.min():.0f} to {t.max():.0f} degrees")
    (out / "planet/fine.json").write_text(json.dumps({"version": 1, "made": int(time.time()), "run": int(run.timestamp()), "west": WEST, "north": NORTH, "step": STEP, "nx": NX, "ny": NY, "frames": frames}, indent=1))
    (out / "new-fine.txt").write_text("".join(f["file"] + "\n" for f in frames))
    return 0


if __name__ == "__main__":
    sys.exit(main())
