import json
import sys
import tempfile
import time
import unittest
from pathlib import Path
from unittest import mock

import planet_typhoons as typhoons

DATA = Path(__file__).parent / "testdata"
LIST, INFA = ((DATA / f"typhoon_{n}.txt").read_text(encoding="utf-8") for n in ("list", "infa"))


class PlanetTyphoons(unittest.TestCase):
    def test_a_quiet_day_is_empty_and_no_list_is_an_error(self):
        self.assertEqual(typhoons.active(LIST), [])
        self.assertEqual(typhoons.active(LIST.replace('"stop"', '"start"', 2)), ["3382203", "3368875"])
        with self.assertRaises(ValueError):
            typhoons.active("<html>busy</html>")
        self.assertEqual(typhoons.active('x({"typhoonList":[["../a","","","",null,null,null,"start"],[7,"","","",null,null,null,"START"]]})'), ["7"])

    def test_reads_a_storm(self):
        t = typhoons.storm(INFA)
        self.assertEqual((t["zh"], t["en"], t["past"][0]), ("烟花", "IN-FA", [166.7, 10.4, "TS"]))
        self.assertGreater(len(t["past"]), 20)
        self.assertIn("SUPERTY", [p[2].replace("SUPER TY", "SUPERTY") for p in t["past"]])
        hours = [a[3] for a in t["ahead"]]
        self.assertEqual(hours, sorted(set(hours)))
        with self.assertRaises(Exception):
            typhoons.storm('x({"typhoon":[1,"a"]})')

    def test_one_that_fails_fails_all(self):
        def get(url):
            if url.endswith("list_default"):
                return LIST.replace('"stop"', '"start"', 2)
            if url.endswith("3368875"):
                return INFA
            raise RuntimeError("404")
        with self.assertRaises(RuntimeError):
            typhoons.everything(get)

    def test_they_are_asked_once_in_half_an_hour(self):
        with tempfile.TemporaryDirectory() as d:
            last = Path(d) / "last.json"
            for age, asked in ((600, 0), (1800, 1)):
                last.write_text(json.dumps({"version": 1, "made": int(time.time()) - age, "storms": []}))
                with mock.patch.object(typhoons.feed, "http_get_bytes", return_value=LIST.encode()) as get, mock.patch.object(sys, "argv", ["x", d, str(last)]):
                    self.assertEqual(typhoons.main(), 0)
                self.assertEqual(get.call_count, asked)
                self.assertEqual((Path(d) / "planet/typhoons.json").exists(), bool(asked))


if __name__ == "__main__":
    unittest.main()
