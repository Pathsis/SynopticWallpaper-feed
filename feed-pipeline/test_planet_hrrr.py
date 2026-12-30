import unittest

import numpy as np

import planet_hrrr as fine


class Fine(unittest.TestCase):
    def test_two_planes_hold_the_temperature(self):
        t, inside = np.array([[-41.3, 0.0, 38.7, 12.0]]), np.array([[True, True, True, False]])
        p = fine.planes(t, inside).astype(int)
        v = p[0] * 256 + p[1]
        self.assertEqual(int(v[3]), 0)
        self.assertTrue(np.allclose(v[:3] / 5 - 80, t[0, :3], atol=0.11))

    def test_denver_lies_inside_and_the_corner_does_not(self):
        c, r, inside = fine.cells()
        at = lambda lon, lat: (int((fine.NORTH - lat) / fine.STEP), int((lon - fine.WEST) / fine.STEP))
        self.assertTrue(inside[at(-105.0, 39.7)])
        self.assertTrue(inside[at(-81.0, 26.0)])
        self.assertFalse(inside[at(-124.9, 24.1)])
        # The model's middle: 38.5 N, 97.5 W
        k = at(-97.5, 38.5)
        self.assertLess(abs(c[k] - 899), 2)
        self.assertLess(abs(r[k] - 529), 2)


if __name__ == "__main__":
    unittest.main()
