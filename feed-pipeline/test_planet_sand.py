import json
import subprocess
import sys

import numpy as np

import cams
import planet_sand as sand


def test_haze_is_no_sand():
    fine, coarse = np.array([[139.0, 107.0, 66.0, 5.0]]), np.array([[196.0, 652.0, 120.0, 40.0]])
    s = cams.sand(fine, coarse)[0]
    assert s[0] == 0 and s[1] == 652 and 0 < s[2] < 60 and s[3] == 0


def test_half_degrees_from_180_west():
    lat, lon = 90 - np.arange(451) * 0.4, np.arange(900) * 0.4
    a = np.outer(np.cos(np.radians(lat)), np.cos(np.radians(lon))) * 100 + 200
    h = cams.halves(a)
    want = np.outer(np.cos(np.radians(90 - np.arange(361) / 2)), np.cos(np.radians(np.arange(720) / 2 - 180))) * 100 + 200
    assert h.shape == (361, 720) and np.abs(h - want).max() < 0.1


def test_bytes_go_back():
    b = cams.as_bytes(np.array([0.0, 300.0, 1000.0, 9e9, -1.0]))
    assert b[0] == 0 and b[3] == 255 and b[4] == 0 and abs(np.expm1(b[1] / 255 * np.log(6001)) - 300) < 6


def test_only_what_is_more_than_usual():
    usual = np.array([300.0, 300.0, 900.0, 900.0])
    assert sand.special(np.array([250.0, 400.0, 700.0, 1500.0]), usual).tolist() == [0.0, 400.0, 0.0, 1500.0]
    u = sand.usual()
    assert u.shape == (cams.NY, cams.NX) and u.min() == sand.SOME and u[round((90 - 39.9) * 2), round((116.4 + 180) * 2)] == sand.SOME


def test_when_a_run_is_asked_for():
    day = 1_798_761_600  # 0 UTC
    assert sand.due({}, day + 9 * 3600) == day - 12 * 3600
    assert sand.due({"version": 1, "run": day - 12 * 3600}, day + 9 * 3600) is None
    assert sand.due({"version": 1, "run": day - 12 * 3600}, day + 10 * 3600) == day
    # Out to where the run after it has come, with twelve hours to spare
    assert max(sand.LEADS) * 3600 >= 12 * 3600 + sand.OUT_AFTER + 3600 + 12 * 3600
    assert sand.kept({"version": 1, "frames": [{"valid": 100, "file": "a"}, {"valid": 200_000, "file": "b"}]}, 250_000) == {200_000: "b"}


def test_the_whole_of_it(tmp_path, monkeypatch):
    day = 1_798_761_600
    monkeypatch.setenv("CAMS_KEY", "k")
    monkeypatch.setattr(sand.time, "time", lambda: day + 11 * 3600.0)
    monkeypatch.setattr(cams, "fetch", lambda key, d, hour, leads, patience: b"")
    monkeypatch.setattr(cams, "fields", lambda b: {day + h * 3600: {cams.FINE: np.full((451, 900), 10.0), cams.COARSE: np.full((451, 900), 700.0)} for h in sand.LEADS})
    packer = tmp_path / "pack"
    packer.write_text("#!/bin/sh\ncp \"$2\" \"$3\"\n")
    packer.chmod(0o755)
    last = tmp_path / "last.json"
    last.write_text(json.dumps({"version": 1, "run": day - 43200, "frames": [{"valid": day - 3600 * 9, "file": "planet/1/sand-old.syn"}, {"valid": day, "file": "planet/1/older.syn"}]}))
    monkeypatch.setattr(sys, "argv", ["x", str(tmp_path / "out"), str(packer), str(last)])
    assert sand.main() == 0
    l = json.loads((tmp_path / "out/planet/pro/sand.json").read_text())
    assert l["run"] == day and len(l["frames"]) == len(sand.LEADS) + 1 and l["frames"][0]["file"] == "planet/1/sand-old.syn"
    assert l["frames"][1]["file"] == f"planet/1/sand-{day}-{day}.syn"
    assert len((tmp_path / "out/new-sand.txt").read_text().split()) == len(sand.LEADS)


def test_not_out_yet(tmp_path, monkeypatch):
    def no(*a):
        raise cams.NotYet
    monkeypatch.setenv("CAMS_KEY", "k")
    monkeypatch.setattr(cams, "fetch", no)
    monkeypatch.setattr(sys, "argv", ["x", str(tmp_path), "p"])
    assert sand.main() == 0 and not (tmp_path / "planet").exists()
