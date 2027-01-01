import gzip
import json
import sys
import tempfile
import time
import unittest
from pathlib import Path
from unittest import mock

import planet_typhoons as typhoons

# The agency's own samples (https://xml.kishou.go.jp/tec_material.html)
SAMPLES = {k: v.encode() for k, v in json.loads(gzip.decompress((Path(__file__).parent / "testdata/typhoon_telegrams.json.gz").read_bytes())).items()}
TALIM = ["10_04_01", "10_04_02", "10_04_04", "10_04_06", "10_04_07", "10_04_08"]
QUIET = b"<feed><entry><id>https://www.data.jma.go.jp/developer/xml/data/20270101085823_0_VPWW54_100000.xml</id></entry></feed>"


def stamp(k: int) -> str:
    return f"2017091{k}120000_0_VPTW60_010000"


class Agency:
    """Its index and its telegrams, the first `n` of TALIM's."""
    def __init__(self, n: int, other: dict | None = None):
        self.l, self.asked = {stamp(k): SAMPLES[s] for k, s in enumerate(TALIM[:n])} | (other or {}), []

    def __call__(self, url: str) -> bytes:
        if url.endswith(("extra.xml", "extra_l.xml")):
            return QUIET.replace(b"</feed>", "".join(f"<entry><id>https://www.data.jma.go.jp/developer/xml/data/{n}.xml</id></entry>" for n in self.l).encode() + b"</feed>")
        self.asked.append(url)
        return self.l[url.rsplit("/", 1)[1][:-4]]


class PlanetTyphoons(unittest.TestCase):
    NOW = typhoons.seconds("2017-09-14T01:00:00+09:00")

    def test_a_telegram(self):
        t = typhoons.telegram(SAMPLES["10_04_03"])
        self.assertEqual((t["en"], t["zh"], t["at"], t["over"]), ("TALIM", "泰利", t["at"][:2] + ["STY"], False))
        self.assertEqual(t["reach"], [390, 150])
        self.assertTrue(120 < t["at"][0] < 130 and 20 < t["at"][1] < 30 and 900 < t["hpa"] < 980 and 40 < t["wind"] < 60)
        # What is guessed for an hour on is no forecast; those of three hours each are
        self.assertEqual([a[3] for a in t["ahead"]], [3, 6, 9, 12, 15, 18, 21, 24, 48, 72, 96, 120][:len(t["ahead"])])
        self.assertEqual((t["ahead"][0][4], t["ahead"][-1][2]), (30, "LOW"))

    def test_every_sample_can_be_read(self):
        said = {k: typhoons.telegram(v) for k, v in SAMPLES.items()}
        self.assertEqual(sorted(k for k, t in said.items() if t["over"]), ["10_04_08", "10_05_05"])
        self.assertEqual([a[2] for a in said["10_05_09"]["ahead"]], ["TD", "TS", "STY", "SUPERTY", "SUPERTY", "SUPERTY"])
        self.assertEqual([a[3] for a in said["10_05_04"]["ahead"]], [12, 24, 45, 69, 93, 117])
        self.assertEqual((said["10_05_01"]["zh"], said["10_05_01"]["en"], said["10_05_01"]["reach"]), ("", "", [0, 0]))

    def test_an_exercise_and_a_page_that_is_none(self):
        self.assertIsNone(typhoons.telegram(SAMPLES["10_04_03"].replace("<Status>通常".encode(), "<Status>訓練".encode())))
        for odd in (b"<html>busy</html>", b"busy", SAMPLES["10_04_03"].replace("台風(TY)".encode(), "台風(?)".encode())):
            with self.assertRaises(Exception):
                typhoons.telegram(odd)

    def test_the_track_is_put_together_and_goes_on(self):
        a = Agency(3)
        one = typhoons.everything(a, {}, self.NOW)
        s = one["storms"][0]
        self.assertEqual(([p[2] for p in s["past"]], s["en"], len(s["times"]), len(a.asked)), (["TD", "TS", "STY"], "TALIM", 3, 3))
        b = Agency(4)
        two = typhoons.everything(b, json.loads(json.dumps(one)), self.NOW)
        self.assertEqual((len(two["storms"][0]["past"]), b.asked), (4, [f"{typhoons.INDEX[:-5]}data/{stamp(3)}.xml"]))
        # Nothing new: it stays as it is, and nothing is asked for
        c = Agency(4)
        self.assertEqual((typhoons.everything(c, two, self.NOW)["storms"], c.asked), (two["storms"], []))
        # Over, and it does not come again
        three = typhoons.everything(Agency(6), two, self.NOW)
        self.assertEqual(three["storms"], [])
        self.assertEqual(typhoons.everything(Agency(6), three, self.NOW)["storms"], [])

    def test_a_correction_and_one_called_off(self):
        storms: dict = {}
        for k in ("10_05_01", "10_05_02"):
            typhoons.put(storms, typhoons.telegram(SAMPLES[k]))
        self.assertEqual(len(storms["TC2001"]["past"]), 1)
        typhoons.put(storms, typhoons.telegram(SAMPLES["10_05_02"].replace("訂正".encode(), "取消".encode())))
        self.assertEqual(storms, {})

    def test_one_of_which_nothing_is_heard(self):
        self.assertEqual(typhoons.everything(Agency(3), {}, self.NOW + typhoons.SILENT)["storms"], [])

    def test_one_that_fails_fails_all(self):
        a = Agency(3, {stamp(7): b"busy"})
        with self.assertRaises(Exception):
            typhoons.everything(a, {}, self.NOW)
        with self.assertRaises(ValueError):
            typhoons.everything(lambda url: b"<html>busy</html>", {}, self.NOW)

    def test_it_is_asked_once_in_half_an_hour_and_an_older_source_is_forgotten(self):
        with tempfile.TemporaryDirectory() as d:
            last, out = Path(d) / "last.json", Path(d) / "planet/typhoons.json"
            for had, asked in (({"upto": "", "made": int(time.time()) - 600}, 0), ({"upto": "", "made": int(time.time()) - 1800}, 2), ({"made": int(time.time()) - 60}, 2)):
                last.write_text(json.dumps({"version": 1, "storms": [{"zh": "x", "past": [[1, 2, "TS"]], "ahead": []}]} | had))
                with mock.patch.object(typhoons.feed, "http_get_bytes", return_value=QUIET) as get, mock.patch.object(sys, "argv", ["x", d, str(last)]):
                    self.assertEqual(typhoons.main(), 0)
                self.assertEqual(get.call_count, asked)
                if asked:
                    self.assertEqual(json.loads(out.read_text())["storms"], [])


if __name__ == "__main__":
    unittest.main()
