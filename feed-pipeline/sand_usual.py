"""How much blown sand is usual at every place: sand_usual.py OUT.gz A.grib [B.grib ...], from fields of CAMS of whole days spread over a year (here every eighth day of 2026,
every three hours: with 0 and 12 UTC alone the thick of the day was missed, and Riyadh had its sand drawn on 128 days of the year).

Of every day the most is taken. Around the Sahara and the Gulf people are used to it: there only the tenth of the days that has the most counts, and the worst of the nine cells
round a place. In China and Mongolia it is the fifth, as it was checked against the stations of 76 cities in the spring of 2026: with the tenth, of the hours with 250 micrograms and
more only 34 in 100 would be told instead of 50, and what is told would hardly be truer (49 in 100 instead of 44).
Made once, and kept beside this file, as `as_bytes` of cams.py has it."""
from __future__ import annotations

import gzip
import sys
from pathlib import Path

import numpy as np

import cams


def quiet(a: np.ndarray) -> np.ndarray:
    b = np.vstack([a[:1], a, a[-1:]])
    b = np.hstack([b[:, -1:], b, b[:, :1]])
    return sum(b[1 + j:b.shape[0] - 1 + j or None, 1 + i:b.shape[1] - 1 + i or None] for j in (-1, 0, 1) for i in (-1, 0, 1)) / 9.0


def worst(a: np.ndarray) -> np.ndarray:
    b = np.vstack([a[:1], a, a[-1:]])
    b = np.hstack([b[:, -1:], b, b[:, :1]])
    return np.maximum.reduce([b[1 + j:b.shape[0] - 1 + j or None, 1 + i:b.shape[1] - 1 + i or None] for j in (-1, 0, 1) for i in (-1, 0, 1)])


def main() -> int:
    days: dict[int, np.ndarray] = {}
    for p in sys.argv[2:]:
        for t, f in cams.fields(Path(p).read_bytes()).items():
            b = cams.as_bytes(cams.halves(cams.sand(f[cams.FINE], f[cams.COARSE])))
            days[t // 86400] = np.maximum(days[t // 86400], b) if t // 86400 in days else b
    hours = np.stack(list(days.values()))
    amount = lambda share: np.expm1(np.percentile(hours, share, axis=0) / 255.0 * np.log(6001.0))
    lat, lon = (90 - np.arange(cams.NY) / 2)[:, None], (np.arange(cams.NX) / 2 - 180)[None, :]
    b = cams.as_bytes(np.where((lat > 30) & (lon > 73), quiet(amount(80)), worst(amount(90))))
    Path(sys.argv[1]).write_bytes(gzip.compress(b.tobytes(), 9, mtime=0))
    print(len(hours), "days,", Path(sys.argv[1]).stat().st_size, "bytes")
    for name, lat, lon in (("Kuwait", 29.37, 47.98), ("Riyadh", 24.64, 46.77), ("Baghdad", 33.31, 44.37), ("Cairo", 30.04, 31.24), ("N'Djamena", 12.12, 15.05), ("Niamey", 13.52, 2.11), ("Kashgar", 39.47, 75.99), ("Beijing", 39.9, 116.4), ("Hohhot", 40.84, 111.75), ("Delhi", 28.61, 77.21)):
        print(name, round(float(np.expm1(b[round((90 - lat) * 2), round((lon + 180) * 2)] / 255 * np.log(6001)))))
    return 0


if __name__ == "__main__":
    sys.exit(main())
