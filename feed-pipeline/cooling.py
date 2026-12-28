"""
Where it will be much colder at the same hour tomorrow: lines of 8, 10 and 12 degrees of fall within 24 hours.

The two temperatures are 24 hours apart, so that day and night do not count. Half-degree fields are fine
enough for a cold wave and leave single valleys out; what is smaller than about 300 by 300 km is not told.
"""
from __future__ import annotations

import math

import numpy as np

STEP = 0.5
LEVELS = (8, 10, 12)
SMOOTHING = 5
MIN_AREA_KM2 = 90_000
MIN_LENGTH_KM = 500
KM_PER_DEG = 111.2


def smooth(field: np.ndarray, times: int) -> np.ndarray:
    for _ in range(times):
        p = np.pad(field, 1, mode="edge")
        field = (p[:-2, 1:-1] + p[2:, 1:-1] + p[1:-1, :-2] + p[1:-1, 2:] + 4 * p[1:-1, 1:-1]) / 8
    return field


def _areas(mask: np.ndarray) -> list[tuple[np.ndarray, np.ndarray]]:
    """The connected parts of [mask], as rows and columns."""
    left = mask.copy()
    found = []
    for start in zip(*np.nonzero(mask)):
        if not left[start]:
            continue
        left[start] = False
        todo, cells = [start], []
        while todo:
            j, i = todo.pop()
            cells.append((j, i))
            for a, b in ((j - 1, i), (j + 1, i), (j, i - 1), (j, i + 1)):
                if 0 <= a < mask.shape[0] and 0 <= b < mask.shape[1] and left[a, b]:
                    left[a, b] = False
                    todo.append((a, b))
        rows, cols = np.array(cells).T
        found.append((rows, cols))
    return found


def contours(field: np.ndarray, level: float) -> list[np.ndarray]:
    """Marching squares: lines of column and row, closed ones with the first point again at the end."""
    above = field >= level
    ends: dict[tuple, list[tuple]] = {}

    def link(a: tuple, b: tuple) -> None:
        ends.setdefault(a, []).append(b)
        ends.setdefault(b, []).append(a)

    mixed = above[:-1, :-1].astype(int) + above[1:, :-1] + above[:-1, 1:] + above[1:, 1:]
    for j, i in zip(*np.nonzero((mixed > 0) & (mixed < 4))):
        j, i = int(j), int(i)
        # An edge is named by its lower left point and its direction: along the row (0) or up the column (1)
        south, north, west, east = (j, i, 0), (j + 1, i, 0), (j, i, 1), (j, i + 1, 1)
        a, b, c, d = above[j, i], above[j, i + 1], above[j + 1, i + 1], above[j + 1, i]
        cut = [e for e, on in ((south, a != b), (east, b != c), (north, c != d), (west, d != a)) if on]
        if len(cut) == 2:
            link(*cut)
        else:
            # A saddle: the middle decides which corners belong together
            middle = field[j:j + 2, i:i + 2].mean() >= level
            pairs = ((south, east), (north, west)) if middle == a else ((south, west), (north, east))
            for pair in pairs:
                link(*pair)

    def place(edge: tuple) -> tuple[float, float]:
        j, i, up = edge
        v0, v1 = field[j, i], field[j + up, i + 1 - up]
        t = (level - v0) / (v1 - v0)
        return (i, j + t) if up else (i + t, j)

    lines = []
    seen: set[tuple] = set()
    for start in [e for e, n in ends.items() if len(n) == 1] + list(ends):
        if start in seen:
            continue
        line, here = [start], start
        seen.add(start)
        while True:
            onward = next((n for n in ends[here] if n not in seen), None)
            if onward is None:
                break
            seen.add(onward)
            line.append(onward)
            here = onward
        if len(line) > 2 and len(ends[start]) == 2:
            line.append(start)
        lines.append(np.array([place(e) for e in line]))
    return lines


def colder_on_the_left(line: np.ndarray, field: np.ndarray) -> np.ndarray:
    """[line] of column and row, turned round if need be: going along it, the greater fall is to the left."""
    middle = (line[1:] + line[:-1]) / 2
    way = np.diff(line, axis=0)
    left = np.column_stack([-way[:, 1], way[:, 0]]) / np.maximum(np.hypot(way[:, 0], way[:, 1]), 1e-9)[:, None]

    def at(points: np.ndarray) -> np.ndarray:
        i = np.clip(points[:, 0], 0, field.shape[1] - 1.001)
        j = np.clip(points[:, 1], 0, field.shape[0] - 1.001)
        i0, j0 = i.astype(int), j.astype(int)
        u, v = i - i0, j - j0
        return (field[j0, i0] * (1 - u) + field[j0, i0 + 1] * u) * (1 - v) + (field[j0 + 1, i0] * (1 - u) + field[j0 + 1, i0 + 1] * u) * v

    return line if (at(middle + left / 2) - at(middle - left / 2)).sum() >= 0 else line[::-1]


def length_km(line: np.ndarray) -> float:
    """[line] of longitude and latitude."""
    d = np.diff(line, axis=0)
    return float(np.hypot(d[:, 0] * np.cos(np.radians(line[1:, 1])), d[:, 1]).sum() * KM_PER_DEG)


def find(lon_min: float, lat_min: float, now: np.ndarray, later: np.ndarray, allowed: np.ndarray | None = None):
    """
    [now] and [later] are 24 hours apart, south row first. Returns the lines as (level, points), the colder
    side to the left, and, for every area, the place of the greatest fall as (longitude, latitude, degrees), the greatest first.
    """
    fall = smooth(np.asarray(now, float) - np.asarray(later, float), SMOOTHING)
    if allowed is not None:
        fall = np.where(allowed, fall, np.minimum(fall, LEVELS[0] - 0.01))
    lat = lat_min + np.arange(fall.shape[0]) * STEP
    cell_km2 = (STEP * KM_PER_DEG) ** 2 * np.cos(np.radians(lat))
    peaks = []
    for rows, cols in _areas(fall >= LEVELS[0]):
        if cell_km2[rows].sum() < MIN_AREA_KM2:
            fall[rows, cols] = LEVELS[0] - 0.01
            continue
        k = int(fall[rows, cols].argmax())
        if rows[k] in (0, fall.shape[0] - 1) or cols[k] in (0, fall.shape[1] - 1):
            continue  # The greatest fall is somewhere outside
        peaks.append((lon_min + int(cols[k]) * STEP, lat_min + int(rows[k]) * STEP, float(fall[rows[k], cols[k]])))
    lines = []
    for level in LEVELS:
        for line in contours(fall, level):
            line = np.array([lon_min, lat_min]) + colder_on_the_left(line, fall) * STEP
            if length_km(line) >= MIN_LENGTH_KM:
                lines.append((level, line))
    return lines, sorted(peaks, key=lambda p: -p[2])


def thin(line: np.ndarray, every: int = 3) -> np.ndarray:
    """About a point every third of a degree is more than a line needs that the phone rounds off."""
    return np.vstack([line[:-1:every], line[-1:]]) if math.ceil(len(line) / every) >= 6 else line
