"""Blown sand for the new app, of the whole Earth, every three hours: two runs a day of CAMS (cams.py), out some ten hours after they begin.
planet_sand.py OUT PLANET_PACK [LAST] writes OUT/planet/1/sand-<hour>-<run>.syn and OUT/planet/pro/sand.json if there is a newer run than in LAST; OUT/new-sand.txt names the files.
The key of the data store is in CAMS_KEY.

{"version": 1, "run": seconds, "frames": [{"valid": seconds, "file": "planet/1/sand-....syn"}]}

Where sand is in the air for half of the year it is nothing to speak of: only what is well above the usual of a place counts (sand_usual.gz, by sand_usual.py), and never less
than SOME. The rest is nothing, so that no app has to know of it.
"""
from __future__ import annotations

import gzip
import json
import os
import subprocess
import sys
import time
from datetime import datetime, timezone
from pathlib import Path

import numpy as np

import cams

HOUR = 3600
RUN = 12 * HOUR
OUT_AFTER = 9 * HOUR + 1800  # before that it is not asked for
LEADS = range(0, 46, 3)  # as far as the run after the next one comes out, and twelve hours
PAST = 27 * HOUR
SOME = 300.0  # as in sand.rs of the app, where it is told why
PATIENCE = 200.0


def usual() -> np.ndarray:
    """Micrograms from which on it is more than usual, half degrees."""
    b = np.frombuffer(gzip.decompress((Path(__file__).parent / "sand_usual.gz").read_bytes()), np.uint8).reshape(cams.NY, cams.NX)
    return np.maximum(np.expm1(b / 255.0 * np.log(6001.0)), SOME)


def special(sand: np.ndarray, from_: np.ndarray) -> np.ndarray:
    """What is above the usual, and as much as there is; fading out just below it."""
    return sand * np.clip((sand / from_ - 0.85) / 0.15, 0.0, 1.0)


def kept(last: dict, now: float) -> dict[int, str]:
    """Of the runs before, what is not yet a day old."""
    return {int(f["valid"]): f["file"] for f in last.get("frames", []) if int(f["valid"]) >= now - PAST} if last.get("version") == 1 else {}


def due(last: dict, now: float) -> int | None:
    """The newest run that may be out, if it is not the last one."""
    run = int((now - OUT_AFTER) // RUN * RUN)
    return run if last.get("version") != 1 or last.get("run", 0) < run else None


def main() -> int:
    out, packer, now = Path(sys.argv[1]), sys.argv[2], time.time()
    try:
        last = json.loads(Path(sys.argv[3]).read_text()) if len(sys.argv) > 3 else {}
    except (OSError, ValueError):
        last = {}
    run = due(last, now)
    if run is None:
        print("sand: nothing newer")
        return 0
    key = os.environ.get("CAMS_KEY", "").strip()
    if not key:
        print("sand: no key")
        return 1
    grib = None
    # The one before it, if there is nothing at all yet
    for r in [run] if last.get("version") == 1 else [run, run - RUN]:
        at = datetime.fromtimestamp(r, timezone.utc)
        try:
            grib = cams.fetch(key, f"{at:%Y-%m-%d}", at.hour, list(LEADS), PATIENCE)
            run = r
            break
        except cams.NotYet:
            print(f"sand: the run of {at:%d %H} UTC is not out yet")
    if grib is None:
        return 0
    hours = cams.fields(grib)
    if sorted(hours) != [run + h * HOUR for h in LEADS] or any(set(f) != {cams.FINE, cams.COARSE} for f in hours.values()):
        raise RuntimeError("not what was asked for")
    from_ = usual()
    frames = kept(last, now)
    (out / "planet/1").mkdir(parents=True, exist_ok=True)
    (out / "planet/pro").mkdir(parents=True, exist_ok=True)
    new = []
    for valid, f in sorted(hours.items()):
        if valid < now - PAST:
            continue
        name = f"planet/1/sand-{valid}-{run}.syn"
        raw = out / "sand.raw"
        raw.write_bytes(cams.as_bytes(special(cams.halves(cams.sand(f[cams.FINE], f[cams.COARSE])), from_)).tobytes())
        subprocess.run([packer, "plane", str(raw), str(out / name), str(cams.NX), str(cams.NY), str(valid)], check=True)
        raw.unlink()
        frames[valid] = name
        new.append(name)
    (out / "new-sand.txt").write_text("".join(n + "\n" for n in new))
    (out / "planet/pro/sand.json").write_text(json.dumps({"version": 1, "run": run, "frames": [{"valid": v, "file": n} for v, n in sorted(frames.items())]}, separators=(",", ":")))
    print(f"sand: the run of {datetime.fromtimestamp(run, timezone.utc):%d %H} UTC, {len(new)} hours, {sum((out / n).stat().st_size for n in new) // 1000} KB")
    return 0


if __name__ == "__main__":
    sys.exit(main())
