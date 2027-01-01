"""One radar picture of the whole Earth for the new app: NOAA MRMS (USA), DWD (Germany and around) and, in a second one, RainViewer beneath them.

planet_radar.py OUT PLANET_PACK writes OUT/planet/1/radar-{open,all}-<time>.syn and OUT/planet/radar.json. A cell of 0.05 degrees, from 75 N to 60 S and from 180 W on, is a byte:
0 no radar sees it, DRY it is seen and dry, less than that (from FAINT on) dry but far from the radars, and above WET how much falls, on the scale of `wet` in the app's models.rs. The app shows the model's rain where nothing is seen.
The list also names the pictures of the last two hours, for the film ("past", the oldest first; its third argument is the list of last time,
its fourth how many missing ones to make up for).
RainViewer is only in "all": it can be taken out again by dropping that one.
"""
from __future__ import annotations

import concurrent.futures
import gzip
import io
import json
import math
import subprocess
import sys
import tarfile
import time
from datetime import datetime, timezone
from pathlib import Path

import numpy as np
from PIL import Image

import pack_feed as feed

STEP, NORTH, SOUTH = 0.05, 75.0, -60.0
NX, NY = 7200, 2700
DRY, WET = 40, 60
FAINT, SURE = 6, 34  # between them the app believes that it is dry by halves
HALVES = 7
FAR = 230.0  # km from the edge of what is seen on which a dry cell is believed
LEVELS = 26  # steps between the least and the most rain; more cannot be told apart
OLD = 45 * 60
PAST = 2 * 3600 + 600
FILL = 4  # so many pictures the film lacks are made up for at each run
APART = 8 * 60  # at least so long from one picture of the film to the next

LON = (np.arange(NX) + 0.5) * STEP - 180.0
LAT = NORTH - (np.arange(NY) + 0.5) * STEP


def rate(dbz: np.ndarray) -> np.ndarray:
    """Millimetres an hour (Marshall and Palmer); nothing below 12 dBZ, which seldom reaches the ground."""
    return np.where(dbz < 12.0, 0.0, (10.0 ** (np.clip(dbz, -30, 60) / 10.0) / 200.0) ** (1.0 / 1.6)).astype(np.float32)


def believed(seen: np.ndarray) -> np.ndarray:
    """What a dry cell is written as: DRY well inside of what the radars see, and less and less towards the edge of it, FAINT, where the app goes by the model (`veil` in
    soft.wgsl). There the beam is kilometres above the ground and passes over low clouds: on 1 January 2027 the satellite saw snow clouds all over the Sea of Japan, and beyond
    some hundred kilometres from the coast the radars nothing."""
    n = 5  # quarter degrees are enough
    gone = ~seen.reshape(NY // n, n, NX // n, n).all(axis=(1, 3))
    tall, wide = gone.shape
    lat = LAT.reshape(-1, n).mean(axis=1)
    cell = STEP * n * 111.2
    # So many unseen cells from the left edge on, the row three times side by side, for the Earth is round
    sums = np.hstack([np.zeros((tall, 1), np.int32), np.cumsum(np.hstack([gone] * 3), axis=1, dtype=np.int32)])
    steps = int(FAR // cell)
    near = np.zeros(gone.shape, np.float32)  # in how many of the circles round it there is an unseen one
    x = np.arange(wide) + wide
    for r in range(1, steps + 1):
        hit = np.zeros(gone.shape, bool)
        for dy in range(-r, r + 1):
            rows = np.arange(tall) + dy
            ok = (rows >= 0) & (rows < tall)
            half = np.minimum((math.sqrt(r * r - dy * dy) / np.cos(np.radians(lat))).astype(int), wide // 2)[ok]
            row = rows[ok]
            hit[ok] |= np.take_along_axis(sums[row], x[None, :] + half[:, None] + 1, 1) > np.take_along_axis(sums[row], x[None, :] - half[:, None], 1)
        near += hit
    far = 1.0 - near / steps
    # Without the steps of its cells
    at = lambda m: (np.arange(m * n) + 0.5) / n - 0.5
    y, xx = np.clip(at(tall), 0, tall - 1), at(wide)
    y0, x0 = np.minimum(y.astype(int), tall - 2), np.floor(xx).astype(int)
    fy, fx = (y - y0).astype(np.float32)[:, None], (xx - x0).astype(np.float32)[None, :]
    across = lambda a: a[:, x0 % wide] * (1 - fx) + a[:, (x0 + 1) % wide] * fx
    f = across(far[y0]) * (1 - fy) + across(far[y0 + 1]) * fy
    # In a few steps, which the card smooths: with all of them the file would be twice as large
    return np.where(f >= 0.999, DRY, FAINT + np.rint(f * HALVES) * (SURE - FAINT) // HALVES)


def byte(mm: np.ndarray, seen: np.ndarray, dry: np.ndarray | int = DRY) -> np.ndarray:
    k = np.log1p(np.clip(mm, 0.0, 50.0) * 10.0) / math.log(501.0)
    k = np.rint(k * LEVELS) / LEVELS
    return np.where(~seen, 0, np.where(k <= 0.0, dry, WET + np.rint(k * (255 - WET)))).astype(np.uint8)


def mrms(now: datetime) -> tuple[int, np.ndarray, np.ndarray, slice, slice]:
    at, key = feed.mrms_list_recent(now)[-1]
    vals, north, lon1, di, dj, ni, nj = feed.decode_grib2_message(gzip.decompress(feed.http_get_bytes(f"{feed.MRMS_BUCKET}/{key}", timeout=40)))
    west = lon1 - 360.0 if lon1 > 180.0 else lon1
    n = int(round(STEP / di))  # five of its cells in one of ours, either way
    top, left = NORTH, -180.0
    r0, c0 = int(math.ceil((top - (north + dj / 2)) / STEP - 1e-6)), int(math.ceil((west - di / 2 - left) / STEP - 1e-6))
    sr, sc = int(round((north + dj / 2 - (top - r0 * STEP)) / dj)), int(round((left + c0 * STEP - (west - di / 2)) / di))
    rows, cols = (nj - sr) // n, (ni - sc) // n
    v = vals[sr:sr + rows * n, sc:sc + cols * n].astype(np.float32).reshape(rows, n, cols, n)
    seen = (v > -900.0).mean(axis=(1, 3)) > 0.5
    return at, rate(v).mean(axis=(1, 3)), seen, slice(r0, r0 + rows), slice(c0, c0 + cols)


def dwd(before: int) -> tuple[int, np.ndarray, np.ndarray, slice, slice]:
    import h5py
    from pyproj import Transformer
    at, name = [e for e in feed.dwd_list_recent_tars(60) if e[0] <= before][-1]
    with tarfile.open(fileobj=io.BytesIO(feed.http_get_bytes(f"{feed.DWD_RV_BASE}/{name}", timeout=40)), mode="r:*") as tf:
        raw = tf.extractfile(next(m for m in tf.getmembers() if m.name.endswith("_000-hd5"))).read()
    with h5py.File(io.BytesIO(raw), "r") as f:
        data = f["dataset1/data1/data"][:]
        what, where = dict(f["dataset1/data1/what"].attrs), dict(f["where"].attrs)
    none, dry = float(what.get("nodata", 65535)), float(what.get("undetect", 0))
    mm = rate(np.where((data == none) | (data == dry), -99.0, data.astype(np.float32) * float(what["gain"]) + float(what["offset"])))
    tr = Transformer.from_crs("EPSG:4326", where["projdef"].decode(), always_xy=True)
    (x0, y0), (x1, y1), (_, y2) = (tr.transform(float(where[c + "_lon"]), float(where[c + "_lat"])) for c in ("UL", "LR", "LL"))
    b = feed.DWD_BOUNDS
    rows, cols = slice(int((NORTH - b["latMax"]) / STEP), int((NORTH - b["latMin"]) / STEP)), slice(int((b["lonMin"] + 180) / STEP), int((b["lonMax"] + 180) / STEP))
    sums, seen = 0.0, 0.0
    # The middle of nine points in each cell
    for dy in (-1, 0, 1):
        for dx in (-1, 0, 1):
            lon, lat = np.meshgrid(LON[cols] + dx * STEP / 3, LAT[rows] + dy * STEP / 3)
            x, y = tr.transform(lon, lat)
            c, r = np.rint((x - x0) / (x1 - x0) * (data.shape[1] - 1)).astype(int), np.rint((y - y0) / (y2 - y0) * (data.shape[0] - 1)).astype(int)
            ok = (c >= 0) & (c < data.shape[1]) & (r >= 0) & (r < data.shape[0])
            r, c = np.clip(r, 0, data.shape[0] - 1), np.clip(c, 0, data.shape[1] - 1)
            ok &= data[r, c] != none
            sums, seen = sums + np.where(ok, mm[r, c], 0.0), seen + ok
    return at, (sums / np.maximum(seen, 1)).astype(np.float32), seen > 4, rows, cols


def shades() -> dict[int, float]:
    """RainViewer's one colour scale ("Universal Blue") back into dBZ, from its published table (rainviewer_colors.csv)."""
    out: dict[int, list[int]] = {}
    for line in (Path(__file__).parent / "rainviewer_colors.csv").read_text().splitlines()[1:]:
        dbz, colour = line.split(",")
        out.setdefault(int(colour[1:], 16), []).append(int(dbz))
    return {k: sum(v) / len(v) for k, v in out.items() if k & 0xFF}


def rainviewer(meta: dict, last: dict, zoom: int = 4) -> tuple[int, np.ndarray, np.ndarray]:
    base, n = f"{meta['host']}{last['path']}/512", 1 << zoom
    get = lambda url: np.asarray(Image.open(io.BytesIO(feed.http_get_bytes(url, timeout=20))).convert("RGBA"))
    with concurrent.futures.ThreadPoolExecutor(6) as pool:
        cover = list(pool.map(lambda k: get(f"{meta['host']}/v2/coverage/0/512/2/{k % 4}/{k // 4}/0/0_0.png")[..., 3] < 64, range(16)))
        seen = np.vstack([np.hstack(cover[r * 4:r * 4 + 4]) for r in range(4)])  # 2048 pixels round the Earth
        s = 2048 // n
        wanted = [(x, y) for y in range(n) for x in range(n) if seen[y * s:(y + 1) * s, x * s:(x + 1) * s].any()]
        tiles = list(pool.map(lambda t: get(f"{base}/{zoom}/{t[0]}/{t[1]}/2/0_0.png"), wanted))
    table = shades()
    keys = np.array(sorted(table), dtype=np.uint32)
    values = np.array([table[int(k)] for k in keys], dtype=np.float32)
    world = np.zeros((n * 512, n * 512), dtype=np.float32)
    odd = 0
    for (x, y), a in zip(wanted, tiles):
        code = (a[..., 0].astype(np.uint32) << 24) | (a[..., 1].astype(np.uint32) << 16) | (a[..., 2].astype(np.uint32) << 8) | a[..., 3]
        i = np.clip(np.searchsorted(keys, code), 0, len(keys) - 1)
        hit = keys[i] == code
        odd += int(((code & 0xFF) > 0).sum() - hit.sum())
        world[y * 512:(y + 1) * 512, x * 512:(x + 1) * 512] = np.where(hit, rate(values[i]), 0.0)
    print(f"rainviewer: {len(wanted)} tiles, {odd} pixels of unknown colours")
    if odd > 0.01 * len(wanted) * 512 * 512:
        raise RuntimeError("RainViewer's colours have changed")
    size = world.shape[0]
    x = (LON + 180.0) / 360.0 * size - 0.5
    y = (1.0 - np.log(np.tan(np.pi / 4 + np.radians(LAT) / 2)) / np.pi) / 2.0 * size - 0.5
    x0, y0 = np.floor(x).astype(int), np.floor(y).astype(int)
    fx, fy = (x - x0).astype(np.float32)[None, :], (y - y0).astype(np.float32)[:, None]
    at = lambda r, c: world[np.clip(r, 0, size - 1)[:, None], (c % size)[None, :]]
    mm = (at(y0, x0) * (1 - fx) + at(y0, x0 + 1) * fx) * (1 - fy) + (at(y0 + 1, x0) * (1 - fx) + at(y0 + 1, x0 + 1) * fx) * fy
    f = 2048 / size
    cover = seen[np.clip(((y + 0.5) * f).astype(int), 0, 2047)[:, None], np.clip(((x + 0.5) * f).astype(int), 0, 2047)[None, :]]
    return int(last["time"]), mm, cover


def pictures(clock: int, meta: dict | None, frame: dict | None, out: Path, packer: str) -> dict[str, dict]:
    """The one or two pictures of a time, packed: kind -> what the list says of it. `frame` is RainViewer's of that time."""
    parts, times, who = [], [], []
    for name, get in (("MRMS", lambda: mrms(datetime.fromtimestamp(clock, timezone.utc))), ("DWD", lambda: dwd(clock))):
        try:
            p = get()
            if clock - p[0] > OLD:
                raise RuntimeError(f"{(clock - p[0]) // 60} minutes old")
            parts.append(p); times.append(p[0]); who.append(name)
        except Exception as e:  # one of them may be missing
            print(f"{name}: {type(e).__name__}: {e}")
    beneath = None
    if meta and frame:
        try:
            beneath = rainviewer(meta, frame)
            if clock - beneath[0] > OLD:
                raise RuntimeError("RainViewer's last picture is old")
        except Exception as e:
            print(f"RainViewer: {type(e).__name__}: {e}")
            beneath = None
    made = {}
    for kind, base in (("open", None), ("all", beneath)):
        if kind == "all" and base is None or not parts and base is None:
            continue
        mm = base[1].copy() if base else np.zeros((NY, NX), np.float32)
        seen = base[2].copy() if base else np.zeros((NY, NX), bool)
        for _, m, s, r, c in parts:
            mm[r, c] = np.where(s, m, mm[r, c]); seen[r, c] |= s
        b = byte(mm, seen, believed(seen))
        at = max(times + ([base[0]] if base else []))
        raw, name = out / f"{kind}.raw", f"planet/1/radar-{kind}-{at}.syn"
        raw.write_bytes(b.tobytes())
        subprocess.run([packer, "plane", str(raw), str(out / name), str(NX), str(NY), str(at)], check=True)
        size = (out / name).stat().st_size
        print(f"{name}: {size // 1000} KB, seen {seen.mean():.1%}, rain on {(b > WET).mean():.2%}")
        made[kind] = {"file": name, "at": at, "bytes": size, "from": who + (["RainViewer"] if base else [])}
    return made


def with_new(past: list[dict], new: dict, latest: int) -> list[dict]:
    """The film's pictures with one more: in order, none older than PAST, and none so close to another that it would stutter."""
    kept = [p for p in past if latest - PAST <= p["at"] <= latest and abs(p["at"] - new["at"]) >= APART]
    return sorted(kept + [{k: new[k] for k in ("file", "at", "bytes")}], key=lambda p: p["at"])


def gaps(past: list[dict], latest: int) -> list[int]:
    """Times of which the film has no picture, the latest first."""
    return [t for t in range(latest - 600, latest - PAST, -600) if all(abs(p["at"] - t) >= APART for p in past)]


def main() -> int:
    out, packer = Path(sys.argv[1]), sys.argv[2]
    (out / "planet/1").mkdir(parents=True, exist_ok=True)
    clock = int(time.time())
    try:
        last = json.loads(Path(sys.argv[3]).read_text()) if len(sys.argv) > 3 else {}
    except (OSError, ValueError):
        last = {}
    try:
        meta = json.loads(feed.http_get_bytes(feed.RAINVIEWER_META, timeout=15).decode())
        frames = meta["radar"]["past"]
    except Exception as e:
        print(f"RainViewer: {type(e).__name__}: {e}")
        meta, frames = None, []
    now = pictures(clock, meta, frames[-1] if frames else None, out, packer)
    if not now:
        return 1
    names = [m["file"] for m in now.values()]
    for kind, m in now.items():
        m["past"] = with_new((last.get(kind) or {}).get("past", []), m, m["at"])
    # What the film lacks, after a stop or at the very beginning, is made up for, a few at each run
    longest = now.get("all") or now["open"]
    missing = [] if len(sys.argv) > 4 and sys.argv[4] == "0" else gaps(longest["past"], longest["at"])[:int(sys.argv[4]) if len(sys.argv) > 4 else FILL]
    for t in missing:
        if time.time() - clock > 200:
            break
        frame = min(frames, key=lambda f: abs(f["time"] - t), default=None)
        if frame and abs(frame["time"] - t) > 300:
            frame = None
        for kind, m in pictures(t, meta, frame, out, packer).items():
            if kind in now and abs(m["at"] - t) < 600:
                now[kind]["past"] = with_new(now[kind]["past"], m, now[kind]["at"])
                names.append(m["file"])
    made = {"version": 1, "made": clock, "west": -180, "north": NORTH, "step": STEP, "nx": NX, "ny": NY, **now}
    (out / "planet/radar.json").write_text(json.dumps(made, indent=1))
    (out / "new-radar.txt").write_text("".join(n + "\n" for n in names))
    print("film:", {k: len(m["past"]) for k, m in now.items()})
    return 0


if __name__ == "__main__":
    sys.exit(main())
