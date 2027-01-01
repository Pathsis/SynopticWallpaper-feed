import unittest
from datetime import datetime, timezone
from pathlib import Path
from unittest import mock

import numpy as np

import planet_radar as radar


class PlanetRadar(unittest.TestCase):
    def test_bytes_tell_unseen_dry_and_rain_apart(self):
        b = radar.byte(np.array([0.0, 0.0, 0.5, 50.0, 90.0]), np.array([False, True, True, True, True]))
        self.assertEqual((int(b[0]), int(b[1])), (0, radar.DRY))
        self.assertTrue(radar.WET < b[2] < b[3] == b[4] == 255)

    def test_rate_grows_and_clutter_is_dry(self):
        r = radar.rate(np.array([-99.0, 5.0, 11.9, 20.0, 40.0]))
        self.assertTrue((r[:3] == 0).all() and 0.4 < r[3] < 1.0 and 9 < r[4] < 14)

    def test_every_shade_of_the_table_means_one_strength(self):
        s = radar.shades()
        self.assertEqual(s[0x00A3E0FF], 20)
        self.assertEqual(s[0xFFAA00FF], 40)
        self.assertTrue(all(k & 0xFF for k in s))

    def test_the_film_keeps_its_order_and_finds_its_gaps(self):
        pic = lambda at: {"file": f"f{at}", "at": at, "bytes": 1, "from": []}
        past: list = []
        for at in (100000, 100600, 101200):
            past = radar.with_new(past, pic(at), at)
        self.assertEqual([p["at"] for p in past], [100000, 100600, 101200])
        # A second one of nearly the same time takes the place of the first; old ones go
        self.assertEqual([p["at"] for p in radar.with_new(past, pic(101300), 101300)], [100000, 100600, 101300])
        self.assertEqual([p["at"] for p in radar.with_new(past, pic(108500), 108500)], [101200, 108500])
        self.assertEqual(radar.gaps(past, 101200)[0], 99400)
        self.assertEqual(len(radar.gaps([], 200000)), 12)

    def test_the_satellites_fill_what_no_radar_sees(self):
        b = np.zeros((radar.NY, radar.NX), np.uint8)
        mm, known = np.zeros((2600, radar.NX), np.float32), np.ones((2600, radar.NX), bool)
        cell = lambda lon, lat: (int((70 - lat) / 0.05), int((lon + 180) / 0.05))
        at = lambda a, lon, lat: a[cell(lon, lat)[0] + 100, cell(lon, lat)[1]]
        b[int((75 - 35) / 0.05) - 20:int((75 - 35) / 0.05) + 20, 2000:2040] = radar.DRY  # a radar that sees nothing falling at 35 N, 79 W
        for lon, lat in ((114, 30), (-79, 35), (114, -50)):
            y, x = cell(lon, lat); mm[y - 3:y + 4, x - 3:x + 4] = 10
        july, january = (int(datetime(2026, m, 5, tzinfo=timezone.utc).timestamp()) for m in (7, 1))
        a = radar.sky(b, july, mm, known)
        rain = radar.byte(np.array([[10.0]]), np.array([[True]]))[0, 0]
        self.assertLessEqual(abs(int(at(a, 114, 30)) - int(rain)), 8)
        self.assertEqual(at(a, -79, 35), radar.DRY)
        # Near rain of theirs the model is left alone; far from it a dry place is believed by six tenths, as the app reckons
        self.assertEqual(at(a, 114, 30.25), 0)
        t = (int(at(a, 114, 20)) - radar.FAINT) / (radar.SURE - radar.FAINT)
        self.assertAlmostEqual(t * t * (3 - 2 * t), 0.6, delta=0.03)
        # Not in winter, and nothing beyond what they see
        self.assertEqual((at(a, 114, -45), at(radar.sky(b, january, mm, known), 114, 45), a[:100].max()), (0, 0, 0))
        self.assertEqual(b.max(), radar.DRY)  # the radars' own stays as it was

    def test_without_the_satellites_there_are_still_the_radars(self):
        with mock.patch.object(radar, "satellites", side_effect=RuntimeError("404")):
            self.assertIsNone(radar.with_satellites(1_800_000_000, None, Path("."), "none"))


if __name__ == "__main__":
    unittest.main()


def test_dry_is_believed_less_towards_the_edge_of_the_radars():
    lat, lon = np.meshgrid(radar.LAT, radar.LON, indexing="ij")
    # One that sees 400 km round 180 E and 40 N, over the date line
    east = (lon - 180.0 + 180.0) % 360.0 - 180.0
    far = np.hypot((lat - 40.0) * 111.2, east * 111.2 * np.cos(np.radians(40.0)))
    seen = far < 400.0
    mm = np.where(far < 30.0, 5.0, 0.0)
    b = radar.byte(mm, seen, radar.believed(seen))
    at = lambda km: int(b[np.argmin(np.abs(radar.LAT - 40.0 - km / 111.2)), -1])
    assert at(0) > radar.WET and at(100) == radar.DRY and at(600) == 0
    edge = [at(km) for km in (150, 200, 250, 300, 350, 395)]
    assert edge == sorted(edge, reverse=True) and edge[0] >= 34 and 14 <= at(290) <= 26 and edge[-1] <= 10
    # The same to the west and the east of the date line, and never so much that it were rain
    row = np.argmin(np.abs(radar.LAT - 40.0))
    assert abs(int(b[row, -60]) - int(b[row, 59])) <= 4
    assert b[seen & (mm == 0)].max() == radar.DRY and b[~seen].max() == 0


def test_europe_by_its_own_grid(tmp_path, monkeypatch):
    import h5py
    proj = "+proj=laea +lat_0=55.0 +lon_0=10.0 +x_0=1950000.0 +y_0=-2100000.0 +units=m +ellps=WGS84"
    import pyproj
    p = pyproj.Proj(proj)
    x0, y0 = p(8.0, 52.0)
    lon, lat = p(x0, y0, inverse=True)
    data = np.full((300, 300), -8888000.0)
    data[:, 150:] = 30.0  # rain in the east
    data[:20] = -9999000.0  # not seen in the north
    data[100, 50] = 60.0  # a mast
    with h5py.File(tmp_path / "a.h5", "w") as f:
        f["dataset1/data1/data"] = data
        f.create_group("dataset1/data1/what").attrs.update({"gain": 1.0, "offset": 0.0, "nodata": -9999000.0, "undetect": -8888000.0})
        f.create_group("where").attrs.update({"projdef": np.bytes_(proj), "UL_lon": lon, "UL_lat": lat, "xscale": 1000.0})
    asked = []
    monkeypatch.setattr(radar.feed, "http_head_ok", lambda url: asked.append(url) or len(asked) == 3)
    monkeypatch.setattr(radar.feed, "http_get_bytes", lambda url, timeout=0: (tmp_path / "a.h5").read_bytes())
    at, mm, seen, r, c = radar.opera(1_798_792_620)
    assert at == 1_798_792_500 - 3 * 300 and asked[2].endswith("OPERA%4020270101T0820%400%40DBZH.h5")
    def there(x, y):
        o, a = p(x0 + x * 1000, y0 - y * 1000, inverse=True)
        k = int((radar.NORTH - a) / radar.STEP) - r.start, int((o + 180) / radar.STEP) - c.start
        return float(mm[k]), bool(seen[k])
    assert there(220, 150)[1] and abs(there(220, 150)[0] - 2.73) < 0.1
    assert there(50, 100) == (0.0, True) and there(100, 200) == (0.0, True) and not there(100, 8)[1] and not there(600, 100)[1]


def test_japan_by_its_colours(monkeypatch):
    import io, json
    from PIL import Image
    tile = np.zeros((256, 256, 4), np.uint8)
    tile[:, 128:] = (33, 140, 255, 255)
    b = io.BytesIO(); Image.fromarray(tile).save(b, "PNG")
    lists = json.dumps([{"basetime": "20270101083500", "validtime": "20270101083500"}, {"basetime": "20270101083000", "validtime": "20270101083000"}, {"basetime": "20270101083000", "validtime": "20270101083500"}]).encode()
    monkeypatch.setattr(radar.feed, "http_get_bytes", lambda url, timeout=0: lists if url.endswith("json") else b.getvalue())
    at, mm, seen, r, c = radar.jma(1_798_792_300)
    assert at == 1_798_792_200
    k = lambda la, lo: (int((radar.NORTH - la) / radar.STEP) - r.start, int((lo + 180) / radar.STEP) - c.start)
    # A tile is 5.625 degrees wide: dry in its western half
    assert mm[k(36.0, 136.0)] == 0.0 and mm[k(36.0, 139.5)] == 7.0 and seen[k(36.0, 139.5)] and not seen[k(46.0, 130.0)] and mm[k(46.0, 130.0)] == 0.0
    tile[:] = (1, 2, 3, 255)
    b2 = io.BytesIO(); Image.fromarray(tile).save(b2, "PNG")
    monkeypatch.setattr(radar.feed, "http_get_bytes", lambda url, timeout=0: lists if url.endswith("json") else b2.getvalue())
    try:
        radar.jma(1_798_792_300)
    except RuntimeError as e:
        assert "colours" in str(e)
    else:
        raise AssertionError("other colours were taken for none")
