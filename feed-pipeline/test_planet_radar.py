import unittest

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


if __name__ == "__main__":
    unittest.main()
