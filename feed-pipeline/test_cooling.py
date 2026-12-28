import sys
import unittest
from datetime import datetime, timezone
from pathlib import Path
from unittest import mock

import numpy as np

sys.path.insert(0, str(Path(__file__).parent))
import cooling
import pack_feed as pf


def cold_wave(radius_deg, deepest, at=(40, 60), shape=(101, 141)):
    """From 90 E, 10 N: a round fall of temperature."""
    j, i = np.indices(shape)
    return deepest * np.exp(-((j - at[0]) ** 2 + (i - at[1]) ** 2) * cooling.STEP ** 2 / (2 * radius_deg ** 2))


class FindTest(unittest.TestCase):
    def find(self, fall):
        return cooling.find(90.0, 10.0, np.zeros_like(fall), -fall)

    def test_a_cold_wave_gets_three_closed_lines_one_in_the_other(self):
        lines, peaks = self.find(cold_wave(5, 16))
        self.assertEqual([8, 10, 12], [c for c, _ in lines])
        for _, line in lines:
            np.testing.assert_allclose(line[0], line[-1])
            self.assertLess(np.hypot(*(line.mean(axis=0) - (120, 30))), 0.5)
            # The colder side to the left: round the centre against the clock
            x, y = (line - (120, 30)).T
            self.assertGreater((x[:-1] * y[1:] - x[1:] * y[:-1]).sum(), 0)
        lengths = [cooling.length_km(line) for _, line in lines]
        self.assertEqual(lengths, sorted(lengths, reverse=True))
        self.assertEqual(1, len(peaks))
        self.assertEqual((120.0, 30.0), peaks[0][:2])
        self.assertTrue(15 < peaks[0][2] <= 16)

    def test_warming_small_valleys_and_a_little_cooling_are_not_told(self):
        for fall in (-cold_wave(5, 16), cold_wave(0.7, 20), cold_wave(8, 7.5)):
            self.assertEqual(([], []), self.find(fall))

    def test_at_the_edge_of_the_map_the_line_stays_open(self):
        lines, peaks = self.find(cold_wave(5, 16, at=(40, 0)))
        self.assertEqual(3, len(lines))
        self.assertEqual([], peaks, "the greatest fall may be outside")
        self.assertGreater(abs(lines[0][1][0] - lines[0][1][-1]).max(), 5)
        self.assertAlmostEqual(90.0, lines[0][1][0][0])

    def test_two_corners_meeting_do_not_break_the_line(self):
        field = np.zeros((6, 6))
        field[2, 2] = field[3, 3] = 10
        self.assertTrue(all(np.allclose(line[0], line[-1]) for line in cooling.contours(field, 6)))


class LayerTest(unittest.TestCase):
    CYCLE = datetime(2026, 12, 6, 6, tzinfo=timezone.utc)
    NOW = datetime(2026, 12, 6, 10, tzinfo=timezone.utc)

    def pack(self, region="east-asia", existing=None, complete=True):
        self.asked = []
        pf._COOLING_CACHE.clear()

        def fields(cycle, fhr, wanted, domain):
            self.asked.append(fhr)
            j, i = np.indices((361, 720))
            # Tomorrow it is colder around 120 E, 30 N and around 100 W, 45 N
            fall = sum(16 * np.exp(-(((j / 2 - 90 - la) ** 2 + (i / 2 - lo) ** 2) / 50)) for lo, la in ((120, 30), (260, 45)))
            return {"t": 280 - fall * (fhr >= 24)}

        with mock.patch.object(pf, "probe_latest_gfs_cycle", return_value=(self.CYCLE, "", "")), \
                mock.patch.object(pf, "http_head_ok", return_value=complete), \
                mock.patch.object(pf, "fetch_fronts_fields", side_effect=fields):
            first = pf.pack_cooling_layer(self.NOW, existing, Path("."), False, region=region)
            self.again = pf.pack_cooling_layer(self.NOW, existing, Path("."), False, region="europe")
        return first

    def test_every_region_gets_its_own_from_the_same_six_fields(self):
        layer, files, changed = self.pack()
        self.assertTrue(changed and not files)
        self.assertEqual([0, 6, 12, 24, 30, 36], sorted(self.asked))
        self.assertEqual("120.0,30.0", layer["frames"][0]["peaks"][0].rsplit(",", 1)[0])
        self.assertEqual([8, 10, 12], [line["c"] for line in layer["frames"][0]["lines"]])
        self.assertEqual(["2026-12-06T06:00:00Z", "2026-12-06T12:00:00Z", "2026-12-06T18:00:00Z"], [f["validUtc"] for f in layer["frames"]])
        self.assertEqual([], self.again[0]["frames"][0]["lines"])
        # West of the date line the map counts on below -180
        self.assertEqual("-100.0,45.0", self.pack("north-america")[0]["frames"][0]["peaks"][0].rsplit(",", 1)[0])

    def test_nothing_is_done_twice_or_too_early(self):
        have = {"version": "20261206_06Z", "frames": []}
        self.assertEqual((have, [], False), self.pack(existing=have))
        self.assertEqual((None, [], False), self.pack(complete=False))
        self.assertEqual([], self.asked)


if __name__ == "__main__":
    unittest.main()
