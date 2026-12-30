import unittest

import numpy as np

import planet_lines as lines


class PlanetLines(unittest.TestCase):
    def field(self, lon, lat):
        """Ten degrees and more of fall around a place, on the globe of the model: from 0 E, south first."""
        y, x = np.mgrid[-90:90.5:0.5, 0:360:0.5]
        away = np.minimum(np.abs(x - lon % 360), 360 - np.abs(x - lon % 360))
        return 20.0 * np.exp(-((away * np.cos(np.radians(lat))) ** 2 + (y - lat) ** 2) / 60.0)

    def test_a_fall_is_found_once_wherever_it_is(self):
        for lon, lat in ((100, 50), (-100, 45), (179.5, 50), (-179.5, -40)):
            found, peaks = lines.colder(self.field(lon, lat), np.zeros((361, 720)))
            self.assertEqual([f["c"] for f in found], [8, 10, 12], (lon, lat))
            self.assertEqual(len(peaks), 1)
            self.assertLess(abs(((peaks[0][0] / 10 - lon) + 180) % 360 - 180), 1.0)
            self.assertAlmostEqual(peaks[0][1] / 10, lat, delta=0.6)

    def test_nothing_near_the_poles(self):
        found, peaks = lines.colder(self.field(30, 86), np.zeros((361, 720)))
        self.assertEqual((found, peaks), ([], []))


if __name__ == "__main__":
    unittest.main()
