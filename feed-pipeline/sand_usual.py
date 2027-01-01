"""How much blown sand is usual at every place: sand_usual.py OUT.gz A.grib [B.grib ...], from fields of CAMS spread over a year (here every sixth day of 2026, at 0 and 12 UTC).
Writes for every half degree what it has in the tenth of them that has the most, quieted a little, as `as_bytes` of cams.py has it. Made once, and kept beside this file.
"""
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


def main() -> int:
    hours = [cams.as_bytes(cams.halves(cams.sand(f[cams.FINE], f[cams.COARSE]))) for p in sys.argv[2:] for f in cams.fields(Path(p).read_bytes()).values()]
    most = np.percentile(np.stack(hours), 90, axis=0)
    b = cams.as_bytes(quiet(np.expm1(most / 255.0 * np.log(6001.0))))
    Path(sys.argv[1]).write_bytes(gzip.compress(b.tobytes(), 9, mtime=0))
    print(len(hours), "hours,", Path(sys.argv[1]).stat().st_size, "bytes")
    for name, lat, lon in (("Kuwait", 29.37, 47.98), ("Riyadh", 24.64, 46.77), ("Baghdad", 33.31, 44.37), ("Cairo", 30.04, 31.24), ("N'Djamena", 12.12, 15.05), ("Niamey", 13.52, 2.11), ("Kashgar", 39.47, 75.99), ("Beijing", 39.9, 116.4), ("Hohhot", 40.84, 111.75), ("Delhi", 28.61, 77.21)):
        print(name, round(float(np.expm1(b[round((90 - lat) * 2), round((lon + 180) * 2)] / 255 * np.log(6001)))))
    return 0


if __name__ == "__main__":
    sys.exit(main())
