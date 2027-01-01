"""One radar picture of the whole Earth for the new app: NOAA MRMS (USA), EUMETNET OPERA (Europe), the Japan Meteorological Agency,
DWD (Germany and around) and, in a second one for apps before 1.0.41, RainViewer beneath MRMS and DWD.

planet_radar.py OUT PLANET_PACK writes OUT/planet/1/radar-{open,all}-<time>.syn and OUT/planet/radar.json. A cell of 0.05 degrees, from 75 N to 60 S and from 180 W on, is a byte:
0 no radar sees it, DRY it is seen and dry, less than that (from FAINT on) dry but far from the radars, and above WET how much falls, on the scale of `wet` in the app's models.rs. The app shows the model's rain where nothing is seen.
In "sky", for apps from 1.0.44 on, the satellites' rain is where no radar looks: NOAA's Enterprise Rain Rate, of GOES, Himawari and Meteosat, free for everybody.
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
import re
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

SATELLITES = "https://noaa-enterprise-rainrate-pds.s3.amazonaws.com/"
CLOUDBURST = 0.7  # mm an hour: what the satellites have to see in a cell to be believed
HALF = 0.6  # how far a dry place of theirs is, at most

LON = (np.arange(NX) + 0.5) * STEP - 180.0
LAT = NORTH - (np.arange(NY) + 0.5) * STEP


def rate(dbz: np.ndarray, least: float = 12.0) -> np.ndarray:
    """Millimetres an hour (Marshall and Palmer); nothing below `least`, which seldom reaches the ground."""
    return np.where(dbz < least, 0.0, (10.0 ** (np.clip(dbz, -30, 60) / 10.0) / 200.0) ** (1.0 / 1.6)).astype(np.float32)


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


OPERA = "https://s3.r1.cloud.eumetsat.int/openradar-24h"
OPERA_LEAST = 7.0


def opera(clock: int) -> tuple[int, np.ndarray, np.ndarray, slice, slice]:
    """Europe: the composite of EUMETNET OPERA (CC BY 4.0), the most of every column, every kilometre and five minutes, out after some twelve.
    Against 385 airports over a day (31 December 2026, 1830 pairs, 400 of them wet): from 7 dBZ on it finds 63 in 100 of the rain and 61 in 100 of what it says is true; from 12 on
    some 52 and 64, from 0 on 70 and 55. Its mark of quality does not tell rain from clutter."""
    import h5py
    import pyproj
    for back in range(1, 9):
        t = datetime.fromtimestamp(clock // 300 * 300 - back * 300, timezone.utc)
        url = f"{OPERA}/{t:%Y/%m/%d}/OPERA/COMP/OPERA%40{t:%Y%m%dT%H%M}%400%40DBZH.h5"
        if feed.http_head_ok(url):
            break
    else:
        raise RuntimeError("no picture")
    with h5py.File(io.BytesIO(feed.http_get_bytes(url, timeout=60)), "r") as f:
        data, what, where = f["dataset1/data1/data"][()], f["dataset1/data1/what"].attrs, f["where"].attrs
        gone, dry = data == float(what["nodata"]), data == float(what["undetect"])
        z = np.where(gone | dry, 0.0, 10.0 ** ((data * float(what["gain"]) + float(what["offset"])).clip(-30, 70) / 10.0)).astype(np.float32)
        p = pyproj.Proj(where["projdef"].decode() if isinstance(where["projdef"], bytes) else where["projdef"])
        x0, y0 = p(float(where["UL_lon"]), float(where["UL_lat"]))
        step = float(where["xscale"])
    # The mean of nine, for a cell of ours is some five kilometres wide, and only where five of them have any: what stands alone is mostly a mast or a wind farm
    around = lambda a: sum(a[1 + j:a.shape[0] - 1 + j, 1 + i:a.shape[1] - 1 + i] for j in (-1, 0, 1) for i in (-1, 0, 1))
    z = np.where(around(np.pad(z > 3.0, 1).astype(np.uint8)) >= 5, around(np.pad(z, 1)) / 9.0, 0.0)
    r, c = slice(int((NORTH - 72.0) / STEP), int((NORTH - 31.0) / STEP)), slice(int((180.0 - 35.0) / STEP), int((180.0 + 50.0) / STEP))
    lon, lat = np.meshgrid(LON[c], LAT[r])
    x, y = p(lon, lat)
    i, j = np.floor((x - x0) / step).astype(int), np.floor((y0 - y) / step).astype(int)
    ok = (i >= 0) & (i < z.shape[1]) & (j >= 0) & (j < z.shape[0])
    i, j = np.where(ok, i, 0), np.where(ok, j, 0)
    return int(t.timestamp()), rate(10.0 * np.log10(np.maximum(z[j, i], 1e-3)), OPERA_LEAST), ok & ~gone[j, i], r, c


JMA = "https://www.jma.go.jp/bosai/jmatile/data/nowc"
# The middle of what its colours stand for, mm an hour
JMA_SHADES = {(242, 242, 255): 0.4, (160, 210, 255): 2.5, (33, 140, 255): 7.0, (0, 65, 255): 14.0, (250, 245, 0): 24.0, (255, 153, 0): 38.0, (255, 40, 0): 62.0, (180, 0, 104): 90.0}
# Its radars, north first: what none of them sees within JMA_REACH is not said by the pictures themselves
JMA_RADARS = ((43.14, 141.01), (42.96, 144.52), (41.93, 140.78), (39.72, 140.10), (38.26, 140.90), (37.72, 138.82), (35.86, 139.96), (36.10, 138.20), (34.74, 138.13), (36.24, 136.14),
              (35.17, 136.97), (34.62, 135.66), (35.54, 133.10), (34.27, 132.59), (33.25, 134.18), (33.44, 130.36), (30.64, 130.98), (28.39, 129.55), (26.15, 127.77), (24.43, 124.18))
JMA_REACH = 300.0


def jma(clock: int) -> tuple[int, np.ndarray, np.ndarray, slice, slice]:
    """Japan: the map of rain of the Japan Meteorological Agency (Public Data License 1.0, compatible with CC BY 4.0), every five minutes. It is made for their web page and no
    interface that is promised to stay: where it changes, the model takes its place."""
    times = [x for x in json.loads(feed.http_get_bytes(f"{JMA}/targetTimes_N1.json", timeout=15)) if x["basetime"] == x["validtime"]]
    at = lambda x: int(datetime.strptime(x["validtime"], "%Y%m%d%H%M%S").replace(tzinfo=timezone.utc).timestamp())
    last = max((x for x in times if at(x) <= clock), key=at)
    r, c = slice(int((NORTH - 48.0) / STEP), int((NORTH - 21.0) / STEP)), slice(int((180.0 + 120.0) / STEP), int((180.0 + 149.0) / STEP))
    lon, lat = np.meshgrid(LON[c], LAT[r])
    seen = np.zeros(lon.shape, bool)
    for a, o in JMA_RADARS:
        seen |= np.hypot((lat - a) * 111.2, (lon - o) * 111.2 * np.cos(np.radians((lat + a) / 2))) < JMA_REACH
    zoom, size = 6, 256
    x = (lon + 180.0) / 360.0 * (size << zoom)
    y = (1.0 - np.log(np.tan(np.pi / 4 + np.radians(lat) / 2)) / np.pi) / 2.0 * (size << zoom)
    i, j = x.astype(int), y.astype(int)
    wanted = sorted({(int(a), int(b)) for a, b in zip((i[seen] // size).tolist(), (j[seen] // size).tolist())})
    get = lambda t: np.asarray(Image.open(io.BytesIO(feed.http_get_bytes(f"{JMA}/{last['basetime']}/none/{last['validtime']}/surf/hrpns/{zoom}/{t[0]}/{t[1]}.png", timeout=20))).convert("RGBA"))
    with concurrent.futures.ThreadPoolExecutor(4) as pool:
        tiles = dict(zip(wanted, pool.map(get, wanted)))
    mm = np.zeros(lon.shape, np.float32)
    odd = 0
    for (a, b), t in tiles.items():
        rain = np.zeros((size, size), np.float32)
        left = t[..., 3] > 0
        for (red, green, blue), v in JMA_SHADES.items():
            hit = left & (t[..., 0] == red) & (t[..., 1] == green) & (t[..., 2] == blue)
            rain[hit] = v
            left &= ~hit
        odd += int(left.sum())
        here = (i // size == a) & (j // size == b)
        mm[here] = rain[j[here] % size, i[here] % size]
    if odd > 0.01 * len(tiles) * size * size:
        raise RuntimeError("Japan's colours have changed")
    return at(last), np.where(seen, mm, 0.0).astype(np.float32), seen, r, c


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
    # Germany's own after Europe's, which it goes over
    for name, get in (("MRMS", lambda: mrms(datetime.fromtimestamp(clock, timezone.utc))), ("OPERA", lambda: opera(clock)), ("JMA", lambda: jma(clock)), ("DWD", lambda: dwd(clock))):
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
        # Apps before 1.0.41 may still ask for the one with RainViewer. It stays as it was, and goes when they have gone
        used = [(n, p) for n, p in zip(who, parts) if kind == "open" or n not in ("OPERA", "JMA")]
        if not used and base is None:
            continue
        mm = base[1].copy() if base else np.zeros((NY, NX), np.float32)
        seen = base[2].copy() if base else np.zeros((NY, NX), bool)
        for _, (_, m, s, r, c) in used:
            mm[r, c] = np.where(s, m, mm[r, c]); seen[r, c] |= s
        b = byte(mm, seen, believed(seen))
        at = max([p[0] for _, p in used] + ([base[0]] if base else []))
        raw, name = out / f"{kind}.raw", f"planet/1/radar-{kind}-{at}.syn"
        raw.write_bytes(b.tobytes())
        subprocess.run([packer, "plane", str(raw), str(out / name), str(NX), str(NY), str(at)], check=True)
        size = (out / name).stat().st_size
        print(f"{name}: {size // 1000} KB, seen {seen.mean():.1%}, rain on {(b > WET).mean():.2%}")
        made[kind] = {"file": name, "at": at, "bytes": size, "from": [n for n, _ in used] + (["RainViewer"] if base else [])}
    return made


def satellites(clock: int) -> tuple[int, np.ndarray, np.ndarray]:
    """What NOAA makes of the geostationary satellites every ten minutes, some twenty minutes later, from 70 N to 60 S at 0.02 degrees: mm an hour in our cells from 70 N on, and where it knows.
    Of the files of one time only GLB-5 has all five of them."""
    import h5py
    found: list[tuple[str, str]] = []
    for hour in (clock, clock - 3600):
        listed = feed.http_get_bytes(SATELLITES + time.strftime("?list-type=2&prefix=BLEND/RainRate-Blend-INST/%Y/%m/%d/%H/", time.gmtime(hour)), timeout=20).decode()
        found += re.findall(r"<Key>([^<]+GLB-5[^<]*_s(\d{12})[^<]+\.nc)</Key>", listed)
        if found:
            break
    key, stamp = max(found, key=lambda k: k[1])
    at = int(datetime.strptime(stamp, "%Y%m%d%H%M").replace(tzinfo=timezone.utc).timestamp())
    with h5py.File(io.BytesIO(feed.http_get_bytes(SATELLITES + key, timeout=60)), "r") as f:
        data = f["RRQPE"][:6500, :18000]
    # Five of its cells are two of ours, either way
    share = np.array([[1, 1, 0.5, 0, 0], [0, 0, 0.5, 1, 1]], np.float32)
    ours = lambda v: np.einsum("kj,ilj->ilk", share, np.einsum("kj,ijl->ikl", share, v.reshape(1300, 5, 18000)).reshape(2600, 3600, 5)).reshape(2600, NX)
    known = ours((data >= 0).astype(np.float32))
    return at, ours(np.where(data >= 0, data * np.float32(0.1), 0).astype(np.float32)) / np.maximum(known, 1e-3), known > 3


def sky(radars: np.ndarray, at: int, mm: np.ndarray, known: np.ndarray) -> np.ndarray:
    """The radars' picture with the satellites' rain where none of them looks, or only from afar. Where they see none within some 25 km a place is dry by a little more than half: weak rain of
    the model goes, strong rain stays, for they look at the tops of the clouds and miss what falls from low ones; so less towards the winter, and nothing in the depth of it.
    Chosen by the reports of 50 airports outside of the radars, on one half of the days of July and December 2026, and looked at on the other and in April and October: of what the app shows 50
    in 100 were true instead of 34 (4,599 pairs), and 59 of 100 rains were shown instead of 62; better in every region and month, in China in December the same."""
    top = int(round((NORTH - 70.0) / STEP))
    b = radars.copy()
    part = b[top:top + len(mm)]
    # Four of our cells together: finer than that they tell nothing more, and it would be three times as much to fetch
    mm = mm.reshape(len(mm) // 2, 2, NX // 2, 2).mean(axis=(1, 3)).repeat(2, 0).repeat(2, 1)
    wet = known & (mm >= CLOUDBURST)
    n = 2  # cells to either side
    sums = np.pad(mm, ((n, n), (0, 0)), mode="edge")
    sums = np.hstack([sums[:, -n:], sums, sums[:, :n]])
    sums = np.pad(np.cumsum(np.cumsum(sums, 0, dtype=np.float64), 1), ((1, 0), (1, 0)))
    w = 2 * n + 1
    about = (sums[w:, w:] - sums[:-w, w:] - sums[w:, :-w] + sums[:-w, :-w]) / (w * w)
    sun = 23.4 * math.sin(2 * math.pi * (datetime.fromtimestamp(at, timezone.utc).timetuple().tm_yday - 81) / 365)
    trust = HALF * np.clip((50.0 - np.abs(LAT[top:top + len(mm)] - sun)) / 15.0, 0.0, 1.0)
    # The byte of which the app makes that trust: smoothstep(FAINT, SURE, byte) in soft.wgsl
    steps = np.linspace(0, 1, 200)
    dry = np.rint(FAINT + (SURE - FAINT) * np.interp(trust, steps * steps * (3 - 2 * steps), steps)).astype(np.uint8)
    dry = np.where(trust > 0, FAINT + (dry - FAINT + 2) // 4 * 4, 0)
    dry = np.broadcast_to(np.where(trust > 0, dry, 0)[:, None], part.shape)
    low = part < SURE
    coarse = (WET + (byte(mm, known, 0).astype(int) - WET + 7) // 15 * 15).clip(WET, 255).astype(np.uint8)  # every second step
    part[...] = np.where(low & wet, coarse, np.where(low & known & ~wet & (about < 0.02), np.maximum(part, dry), part))
    return b


def with_satellites(clock: int, radars: dict | None, out: Path, packer: str) -> dict | None:
    """The picture of now with them in it, packed, and what the list says of it."""
    try:
        at, mm, known = satellites(clock)
        if clock - at > 75 * 60:
            raise RuntimeError(f"{(clock - at) // 60} minutes old")
        b = np.frombuffer((out / "open.raw").read_bytes(), np.uint8).reshape(NY, NX) if radars else np.zeros((NY, NX), np.uint8)
        b = sky(b, at, mm, known)
        newest = radars["at"] if radars else at
        # Called as the radars' own, a second later, for the gateway knows no other name
        raw, name = out / "sky.raw", f"planet/1/radar-open-{newest + 1}.syn"
        raw.write_bytes(b.tobytes())
        subprocess.run([packer, "plane", str(raw), str(out / name), str(NX), str(NY), str(newest)], check=True)
    except Exception as e:  # without them there are still the radars
        print(f"satellites: {type(e).__name__}: {e}")
        return None
    size = (out / name).stat().st_size
    print(f"{name}: {size // 1000} KB, the satellites of {(clock - at) // 60} minutes ago, rain on {(b > WET).mean():.2%}")
    return {"file": name, "at": newest, "bytes": size, "satellites": at, "from": (radars["from"] if radars else []) + ["NOAA Enterprise Rain Rate"]}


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
    above = with_satellites(clock, now.get("open"), out, packer)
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
    made = {"version": 1, "made": clock, "west": -180, "north": NORTH, "step": STEP, "nx": NX, "ny": NY, **now, **({"sky": above} if above else {})}
    (out / "planet/radar.json").write_text(json.dumps(made, indent=1))
    (out / "new-radar.txt").write_text("".join(n + "\n" for n in names + ([above["file"]] if above else [])))
    print("film:", {k: len(m["past"]) for k, m in now.items()})
    return 0


if __name__ == "__main__":
    sys.exit(main())
