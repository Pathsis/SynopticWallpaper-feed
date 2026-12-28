import hashlib
import json
import sys
import tempfile
import unittest
from datetime import datetime, timezone
from pathlib import Path
from unittest import mock

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent))
import pack_feed as pf


class ManifestMergeTest(unittest.TestCase):
    def test_region_merge_preserves_other_layers(self):
        remote = {"schemaVersion": 2, "generatedAt": "old", "layers": {"gfs": {"v": 1}, "radar": {"v": 1}}}
        local = {"schemaVersion": 2, "generatedAt": "new", "layers": {"gfs": {"v": 1}, "radar": {"v": 2}}}
        merged = pf.merge_manifest_for_upload(local, remote, {"kind": "region", "layer_keys": ["radar"]})
        self.assertEqual({"v": 1}, merged["layers"]["gfs"])
        self.assertEqual({"v": 2}, merged["layers"]["radar"])
        self.assertEqual("new", merged["generatedAt"])

    def test_root_merge_unions_regions_and_changed_layers(self):
        remote = {"schemaVersion": 2, "regions": {"a": {"id": "a"}}, "layers": {"gfs": {"v": 1}, "radar": {"v": 1}}}
        local = {
            "schemaVersion": 2,
            "regions": {"a": {"id": "a"}, "b": {"id": "b"}},
            "layers": {"gfs": {"v": 2}, "radar": {"v": 1}},
        }
        merged = pf.merge_manifest_for_upload(local, remote, {"kind": "root", "layer_keys": ["gfs"]})
        self.assertEqual({"v": 2}, merged["layers"]["gfs"])
        self.assertEqual({"v": 1}, merged["layers"]["radar"])
        self.assertIn("b", merged["regions"])


    def test_root_merge_without_layer_keys_preserves_remote_layers(self):
        remote = {"schemaVersion": 2, "regions": {"a": {"id": "a"}}, "layers": {"gfs": {"v": "remote"}}}
        local = {"schemaVersion": 2, "regions": {"a": {"id": "a"}, "b": {"id": "b"}}, "layers": {"gfs": {"v": "stale"}}}
        merged = pf.merge_manifest_for_upload(local, remote, {"kind": "root", "layer_keys": []})
        self.assertEqual({"v": "remote"}, merged["layers"]["gfs"])
        self.assertIn("b", merged["regions"])


class RemovalMergeTest(unittest.TestCase):
    def test_region_merge_can_remove_retired_layer(self):
        remote = {"schemaVersion": 2, "layers": {"radar": {"v": 1}, "gfs": {"v": 1}}}
        local = {"schemaVersion": 2, "layers": {"gfs": {"v": 1}}}
        merged = pf.merge_manifest_for_upload(local, remote, {"kind": "region", "layer_keys": ["radar"]})
        self.assertNotIn("radar", merged["layers"])
        self.assertIn("gfs", merged["layers"])


class GeometryTest(unittest.TestCase):
    def test_equirect_rows_warp_keeps_endpoints_and_shape(self):
        src = np.arange(10, dtype=np.float32)[:, None] * np.ones((1, 3), dtype=np.float32)
        warped = pf.warp_equirect_rows_to_mercator(src, 50.0, 25.0, 7)
        self.assertEqual((7, 3), warped.shape)
        self.assertAlmostEqual(0.0, float(warped[0, 0]), places=4)
        self.assertAlmostEqual(9.0, float(warped[-1, 0]), places=4)

    def test_hrrr_wind_rotation_preserves_speed_and_zero_at_central_meridian(self):
        u = np.array([[10.0, 10.0]], dtype=np.float32)
        v = np.array([[0.0, 0.0]], dtype=np.float32)
        ue, ve = pf.rotate_hrrr_winds_to_earth(u, v, np.array([pf.HRRR_LOV, -74.006], dtype=np.float32))
        self.assertAlmostEqual(10.0, float(ue[0, 0]), places=3)
        self.assertAlmostEqual(0.0, float(ve[0, 0]), places=3)
        self.assertAlmostEqual(10.0, float(np.hypot(ue[0, 1], ve[0, 1])), places=3)


class GfsCacheTest(unittest.TestCase):
    def test_fields_downloaded_once_per_fhr(self):
        idx = "\n".join([
            "1:0:d=2026121900:PRMSL:mean sea level:0 hour fcst:",
            "2:10:d=2026121900:REFC:entire atmosphere:0 hour fcst:",
            "3:20:d=2026121900:TMP:2 m above ground:0 hour fcst:",
            "4:30:d=2026121900:UGRD:10 m above ground:0 hour fcst:",
            "5:40:d=2026121900:VGRD:10 m above ground:0 hour fcst:",
            "6:50:d=2026121900:PRATE:surface:0 hour fcst:",
        ]).encode()
        deps = {
            "PRMSL:mean sea level",
            "REFC:entire atmosphere",
            "TMP:2 m above ground",
            "UGRD:10 m above ground",
            "VGRD:10 m above ground",
            "PRATE:surface",
        }
        calls = {"n": 0}
        grid = np.zeros((4, 4), dtype=np.float32)

        def fake_get(url, byte_range=None, timeout=30):
            if url.endswith(".idx"):
                return idx
            calls["n"] += 1
            return b"grib"

        def fake_decode(raw):
            return grid, 2.0, 0.0, 1.0, 1.0, 4, 4

        pf._GFS_FIELDS_CACHE.clear()
        try:
            with mock.patch.object(pf, "http_get_bytes", fake_get), mock.patch.object(pf, "decode_grib2_message", fake_decode):
                a = pf.fetch_gfs_fields_for_fhr("20261219", "00", 0, deps)
                b = pf.fetch_gfs_fields_for_fhr("20261219", "00", 0, deps)
            self.assertEqual(6, calls["n"])
            self.assertEqual(set(deps), set(a.keys()))
            self.assertIs(a, b)
        finally:
            pf._GFS_FIELDS_CACHE.clear()


class RadarSlotGeometryTest(unittest.TestCase):
    def test_north_america_north_slot_matches_alaska_canada_bounds(self):
        slot = next(s for s in pf.RADAR_REGIONS["north-america"] if s["id"] == "north-america-north")
        self.assertEqual((3, 0, 2, 1, 2), (slot["zoom"], slot["xMin"], slot["xMax"], slot["yMin"], slot["yMax"]))
        # z=3, x=0..2, y=1..2 spans 40.98-79.17N and 180-45W.
        self.assertAlmostEqual(40.979898, slot["bounds"]["latMin"], places=5)
        self.assertAlmostEqual(79.171335, slot["bounds"]["latMax"], places=5)
        self.assertAlmostEqual(-180.0, slot["bounds"]["lonMin"], places=5)
        self.assertAlmostEqual(-45.0, slot["bounds"]["lonMax"], places=5)

    def test_every_radar_slot_bounds_match_mercator_tiles(self):
        import math
        def tile_lat(z, y):
            n = 2 ** z
            return math.degrees(math.atan(math.sinh(math.pi * (1 - 2 * y / n))))
        def tile_lon(z, x):
            return x / (2 ** z) * 360.0 - 180.0

        for region, slots in pf.RADAR_REGIONS.items():
            for slot in slots:
                z = slot["zoom"]
                b = slot["bounds"]
                self.assertAlmostEqual(tile_lon(z, slot["xMin"]), b["lonMin"], places=4, msg=f"{region}/{slot['id']} lonMin")
                self.assertAlmostEqual(tile_lon(z, slot["xMax"] + 1), b["lonMax"], places=4, msg=f"{region}/{slot['id']} lonMax")
                self.assertAlmostEqual(tile_lat(z, slot["yMax"] + 1), b["latMin"], places=4, msg=f"{region}/{slot['id']} latMin")
                self.assertAlmostEqual(tile_lat(z, slot["yMin"]), b["latMax"], places=4, msg=f"{region}/{slot['id']} latMax")


class TyphoonLayerRetentionTest(unittest.TestCase):
    def setUp(self):
        pf._TYPHOON_FETCH_CACHE = None

    def _list_payload(self):
        return json.dumps({"typhoonList": []}).encode("utf-8")

    def _digest(self):
        return hashlib.sha256(json.dumps([], separators=(",", ":")).encode()).hexdigest()[:12]

    def test_same_day_unchanged_payload_skips_upload(self):
        now = datetime(2026, 12, 22, 16, 32, tzinfo=timezone.utc)
        digest = self._digest()
        existing = {
            "version": digest,
            "activeCount": 0,
            "publishedAt": "2026-12-22T00:00:00Z",
            "nextExpectedAt": "2026-12-22T03:00:00Z",
            "file": f"typhoons/20261222/{digest}.json",
        }
        with tempfile.TemporaryDirectory() as tmp, mock.patch.object(
            pf, "http_get_bytes", return_value=self._list_payload()
        ):
            layer, files, changed = pf.pack_typhoons_layer(now, existing, Path(tmp), False)
        self.assertFalse(changed)
        self.assertEqual([], files)
        self.assertEqual(existing, layer)

    def test_next_utc_day_republishes_new_dated_path(self):
        digest = self._digest()
        existing = {
            "version": digest,
            "activeCount": 0,
            "publishedAt": "2026-12-22T16:32:00Z",
            "nextExpectedAt": "2026-12-22T19:32:00Z",
            "file": f"typhoons/20261222/{digest}.json",
        }
        now = datetime(2026, 12, 23, 0, 5, tzinfo=timezone.utc)
        with tempfile.TemporaryDirectory() as tmp, mock.patch.object(
            pf, "http_get_bytes", return_value=self._list_payload()
        ):
            layer, files, changed = pf.pack_typhoons_layer(now, existing, Path(tmp), False)
            self.assertTrue(changed)
            self.assertEqual(1, len(files))
            self.assertEqual(f"typhoons/20261223/{digest}.json", layer["file"])
            self.assertEqual(digest, layer["version"])
            self.assertTrue(files[0].is_file())
            self.assertEqual(b"[]", files[0].read_bytes())

    def test_legacy_undated_path_is_migrated_immediately(self):
        digest = self._digest()
        existing = {
            "version": digest,
            "activeCount": 0,
            "publishedAt": "2026-12-19T16:32:00Z",
            "nextExpectedAt": "2026-12-19T19:32:00Z",
            "file": f"typhoons/{digest}.json",
        }
        now = datetime(2026, 12, 22, 16, 40, tzinfo=timezone.utc)
        with tempfile.TemporaryDirectory() as tmp, mock.patch.object(
            pf, "http_get_bytes", return_value=self._list_payload()
        ):
            layer, files, changed = pf.pack_typhoons_layer(now, existing, Path(tmp), False)
        self.assertTrue(changed)
        self.assertEqual(1, len(files))
        self.assertEqual(f"typhoons/20261222/{digest}.json", layer["file"])

    def test_missing_typhoon_list_key_keeps_existing_layer(self):
        existing = {
            "version": "keep-me",
            "activeCount": 0,
            "publishedAt": "2026-12-22T00:00:00Z",
            "nextExpectedAt": "2026-12-22T03:00:00Z",
            "file": "typhoons/20261222/keep-me.json",
        }
        now = datetime(2026, 12, 22, 16, 32, tzinfo=timezone.utc)
        with tempfile.TemporaryDirectory() as tmp, mock.patch.object(
            pf, "http_get_bytes", return_value=b"{}"
        ):
            layer, files, changed = pf.pack_typhoons_layer(now, existing, Path(tmp), False)
        self.assertFalse(changed)
        self.assertEqual([], files)
        self.assertEqual(existing, layer)

    def test_prefixed_cdn_url_is_recognized_as_same_day_path(self):
        now = datetime(2026, 12, 22, 16, 32, tzinfo=timezone.utc)
        digest = self._digest()
        existing = {
            "version": digest,
            "activeCount": 0,
            "publishedAt": "2026-12-22T00:00:00Z",
            "nextExpectedAt": "2026-12-22T03:00:00Z",
            "file": f"https://cdn.example.test/feed/typhoons/20261222/{digest}.json",
        }
        with tempfile.TemporaryDirectory() as tmp, mock.patch.object(
            pf, "http_get_bytes", return_value=self._list_payload()
        ):
            layer, files, changed = pf.pack_typhoons_layer(now, existing, Path(tmp), False)
        self.assertFalse(changed)
        self.assertEqual([], files)
        self.assertEqual(existing, layer)


class HttpDownloadDeadlineTest(unittest.TestCase):
    def test_slow_trickle_download_hits_total_deadline(self):
        class SlowResponse:
            status_code = 200
            def __enter__(self): return self
            def __exit__(self, *args): return False
            def iter_content(self, chunk_size=1):
                yield b"a" * 16
                yield b"b" * 16
        with mock.patch.object(pf.SESSION, "get", return_value=SlowResponse()), \
             mock.patch.object(pf.time, "monotonic", side_effect=[0.0, 0.2, 2.0]):
            with self.assertRaises(Exception):
                pf.http_get_bytes("https://example.test/slow", timeout=1)


class RadarStitchBudgetTest(unittest.TestCase):
    def test_exhausted_stitch_budget_returns_none_without_network(self):
        slot = {"zoom": 4, "xMin": 0, "xMax": 0, "yMin": 0, "yMax": 0}
        previous = pf._RADAR_STITCH_DEADLINE
        pf._RADAR_STITCH_DEADLINE = pf.time.monotonic() - 1
        try:
            with mock.patch.object(pf.SESSION, "get", side_effect=AssertionError("network call")):
                with mock.patch("requests.Session.get", side_effect=AssertionError("network call")):
                    out = pf.stitch_rainviewer_frame("https://example.test", "/v2/radar/0", slot)
            self.assertIsNone(out)
        finally:
            pf._RADAR_STITCH_DEADLINE = previous


class MrmsMidnightTest(unittest.TestCase):
    def test_early_utc_uses_previous_day_frames(self):
        now = datetime(2026, 12, 20, 0, 5, tzinfo=timezone.utc)
        keys = []
        for day, hhmm_list in [
            ("20261219", ["2350", "2340", "2330", "2320"]),
            ("20261220", ["0000"]),
        ]:
            for hhmm in hhmm_list:
                keys.append(f"<Key>CONUS/MergedReflectivityQCComposite_00.50/{day}/MRMS_MergedReflectivityQCComposite_00.50_{day}-{hhmm}00.grib2.gz</Key>")
        xml = "<ListBucketResult>" + "".join(keys) + "</ListBucketResult>"

        with mock.patch.object(pf, "http_get_bytes", return_value=xml.encode()):
            recent = pf.mrms_list_recent(now)
        self.assertEqual(4, len(recent))
        times = [datetime.fromtimestamp(ts, tz=timezone.utc) for ts, _ in recent]
        self.assertEqual(["2026-12-19T23:30", "2026-12-19T23:40", "2026-12-19T23:50", "2026-12-20T00:00"],
                         [t.strftime("%Y-%m-%dT%H:%M") for t in times])


class AntimeridianCropTest(unittest.TestCase):
    def test_crop_domain_wraps_north_america_and_oceania(self):
        # Global 1-degree north-first grid: value = lat * 1000 + lon (in 0..359)
        ny, nx = 181, 360
        lats = np.linspace(90.0, -90.0, ny)[:, None]
        for lon1 in (0.0, -180.0):
            lons = np.array([((lon1 + i + 360.0) % 360.0) for i in range(nx)])[None, :]
            grid = lats * 1000.0 + lons
            # North America widened: -205..-45, 5..80 (155E..315E)
            na = pf.crop_domain(grid, 90.0, lon1, 1.0, 1.0, pf.region_bounds_tuple("north-america"))
            self.assertEqual((76, 161), na.shape)
            self.assertAlmostEqual(80 * 1000.0 + 155.0, float(na[0, 0]), places=3)
            self.assertAlmostEqual(80 * 1000.0 + 180.0, float(na[0, 25]), places=3)
            self.assertAlmostEqual(5 * 1000.0 + 315.0, float(na[-1, -1]), places=3)
            # Oceania widened: 92..190, -55..0 (92E..170W)
            oc = pf.crop_domain(grid, 90.0, lon1, 1.0, 1.0, pf.region_bounds_tuple("oceania"))
            self.assertEqual((56, 99), oc.shape)
            self.assertAlmostEqual(0 * 1000.0 + 92.0, float(oc[0, 0]), places=3)
            self.assertAlmostEqual(-55 * 1000.0 + 190.0, float(oc[-1, -1]), places=3)


class GfsLayerTest(unittest.TestCase):
    def _fields(self):
        shape = (2, 3)
        keys = [
            "PRMSL:mean sea level", "REFC:entire atmosphere", "TMP:2 m above ground",
            "UGRD:10 m above ground", "VGRD:10 m above ground", "PRATE:surface",
        ]
        vals = {k: np.full(shape, 1.0, dtype=np.float32) for k in keys}
        vals["TMP:2 m above ground"] = np.full(shape, 278.15, dtype=np.float32)
        vals["PRMSL:mean sea level"] = np.full(shape, 101325.0, dtype=np.float32)
        return {k: (vals[k], 90.0, 0.0, 1.0, 1.0, 3, 2) for k in keys}

    def test_pm25_availability_recorded_and_same_cycle_repairs(self):
        now = datetime(2026, 12, 19, 6, tzinfo=timezone.utc)
        cycle = datetime(2026, 12, 19, 0, tzinfo=timezone.utc)
        with tempfile.TemporaryDirectory() as tmp:
            with mock.patch.object(pf, "probe_latest_gfs_cycle", return_value=(cycle, "20261219", "00")), \
                 mock.patch.object(pf, "fetch_gfs_fields_for_fhr", return_value=self._fields()), \
                 mock.patch.object(pf, "crop_domain", side_effect=lambda vals, *args: vals), \
                 mock.patch.object(pf, "encode_gfs_3panel_png", return_value=b"PNGDATA"), \
                 mock.patch.object(pf, "fetch_gefs_pm25_slice", return_value=None):
                layer, files, changed = pf.pack_gfs_layer(now, None, Path(tmp), False, region="east-asia")
            self.assertTrue(changed)
            self.assertFalse(layer["pm25Available"])
            self.assertEqual(pf.region_bounds("east-asia"), layer["bounds"])
            self.assertEqual(5, len([f for f in files if f.suffix == ".png"]))
            self.assertTrue(all(f.is_file() for f in files))
            self.assertEqual("gfs/east-asia/20261219_00Z/f000.png", layer["frames"][0]["file"])

            # Same cycle, PM2.5 still unavailable: keep existing without redownloading GFS.
            with tempfile.TemporaryDirectory() as tmp2:
                with mock.patch.object(pf, "probe_latest_gfs_cycle", return_value=(cycle, "20261219", "00")), \
                     mock.patch.object(pf, "fetch_gefs_pm25_slice", return_value=None) as pm, \
                     mock.patch.object(pf, "fetch_gfs_fields_for_fhr", side_effect=AssertionError("should skip")):
                    same, files2, changed2 = pf.pack_gfs_layer(now, layer, Path(tmp2), False, region="east-asia")
                self.assertFalse(changed2)
                self.assertIs(same, layer)
                self.assertEqual([], files2)
                pm.assert_called_once()

            # Same cycle, PM2.5 is back: repack and mark pm25Available true.
            pm25 = np.full((2, 3), 12.0, dtype=np.float32)
            with tempfile.TemporaryDirectory() as tmp3:
                with mock.patch.object(pf, "probe_latest_gfs_cycle", return_value=(cycle, "20261219", "00")), \
                     mock.patch.object(pf, "fetch_gfs_fields_for_fhr", return_value=self._fields()) as fields_mock, \
                     mock.patch.object(pf, "crop_domain", side_effect=lambda vals, *args: vals), \
                     mock.patch.object(pf, "encode_gfs_3panel_png", return_value=b"PNGDATA"), \
                     mock.patch.object(pf, "fetch_gefs_pm25_slice", return_value=pm25):
                    repaired, files3, changed3 = pf.pack_gfs_layer(now, layer, Path(tmp3), False, region="east-asia")
                self.assertTrue(changed3)
                self.assertTrue(repaired["pm25Available"])
                self.assertEqual(5, fields_mock.call_count)
                self.assertTrue(any(f.name == "f000.png" for f in files3))

    def test_bounds_mismatch_forces_repack_even_with_pm25(self):
        now = datetime(2026, 12, 19, 6, tzinfo=timezone.utc)
        cycle = datetime(2026, 12, 19, 0, tzinfo=timezone.utc)
        existing = {
            "version": "20261219_00Z",
            "bounds": {"lonMin": 45.0, "lonMax": 150.0, "latMin": 0.0, "latMax": 70.0},
            "pm25Available": True,
            "frames": [{"fhr": h} for h in pf.GFS_FHRS],
        }
        with tempfile.TemporaryDirectory() as tmp:
            with mock.patch.object(pf, "probe_latest_gfs_cycle", return_value=(cycle, "20261219", "00")), \
                 mock.patch.object(pf, "fetch_gfs_fields_for_fhr", return_value=self._fields()) as fields_mock, \
                 mock.patch.object(pf, "crop_domain", side_effect=lambda vals, *args: vals), \
                 mock.patch.object(pf, "encode_gfs_3panel_png", return_value=b"PNGDATA"), \
                 mock.patch.object(pf, "fetch_gefs_pm25_slice", return_value=np.zeros((2, 3), dtype=np.float32)):
                layer, _files, changed = pf.pack_gfs_layer(now, existing, Path(tmp), False, region="east-asia")
        self.assertTrue(changed)
        self.assertEqual(5, fields_mock.call_count)
        self.assertEqual(pf.region_bounds("east-asia"), layer["bounds"])
        self.assertTrue(layer["pm25Available"])


class RadarSkipMismatchTest(unittest.TestCase):
    def test_mrms_missing_times_are_packed_even_when_latest_matches(self):
        now = datetime(2026, 12, 20, 0, 5, tzinfo=timezone.utc)
        recent = [(1000, "k1"), (2000, "k2"), (3000, "k3"), (4000, "k4")]
        existing = {
            "version": "4000",
            "regions": [{"id": "north-america-us", "frames": [
                {"time": 4000, "file": "radar/north-america-us/4000.png", "bytes": 10}
            ]}],
        }
        with tempfile.TemporaryDirectory() as tmp, \
             mock.patch.object(pf, "mrms_list_recent", return_value=recent), \
             mock.patch.object(pf, "http_get_bytes", return_value=b"raw") as http, \
             mock.patch.object(pf, "pack_mrms_frame_png", return_value=b"PNGDATA"):
            layer, files, changed = pf.pack_radar_mrms_layer(now, existing, Path(tmp), False, region="north-america")
        self.assertTrue(changed)
        self.assertEqual(3, len(files))
        self.assertEqual(3, http.call_count)
        self.assertEqual([1000, 2000, 3000, 4000], [f["time"] for f in layer["regions"][0]["frames"]])

    def test_dwd_missing_times_are_packed_even_when_latest_matches(self):
        now = datetime(2026, 12, 20, 0, 5, tzinfo=timezone.utc)
        recent = [(1000, "a.tar"), (2000, "b.tar"), (3000, "c.tar"), (4000, "d.tar")]
        existing = {
            "version": "4000",
            "regions": [{"id": "europe-dwd", "frames": [
                {"time": 4000, "file": "radar/europe-dwd/4000.png", "bytes": 10}
            ]}],
        }
        with tempfile.TemporaryDirectory() as tmp, \
             mock.patch.object(pf, "dwd_list_recent_tars", return_value=recent), \
             mock.patch.object(pf, "http_get_bytes", return_value=b"tar") as http, \
             mock.patch.object(pf, "pack_dwd_rv_frame_png", return_value=b"PNGDATA"):
            layer, files, changed = pf.pack_radar_dwd_layer(now, existing, Path(tmp), False, region="europe")
        self.assertTrue(changed)
        self.assertEqual(3, len(files))
        self.assertEqual(3, http.call_count)
        self.assertEqual([1000, 2000, 3000, 4000], [f["time"] for f in layer["regions"][0]["frames"]])


class RainViewerSkipMismatchTest(unittest.TestCase):
    def test_rainviewer_all_window_frames_required_before_skip(self):
        now = datetime(2026, 12, 20, 0, 5, tzinfo=timezone.utc)
        meta = {"host": "https://tilecache.rainviewer.com", "radar": {"past": [
            {"time": 1000 + i * 100, "path": f"/v2/radar/p{i}"} for i in range(4)
        ]}}
        existing = {"version": "1300", "regions": [{"id": "east-asia", "frames": [
            {"time": 1300, "file": "radar/east-asia/1300.png"}
        ]}]}
        previous = pf._RADAR_STITCH_DEADLINE
        pf._RADAR_STITCH_DEADLINE = None
        try:
            with tempfile.TemporaryDirectory() as tmp, \
                 mock.patch.object(pf, "http_get_bytes", return_value=json.dumps(meta).encode()), \
                 mock.patch.object(pf, "remote_immutable_asset_bytes", return_value=None), \
                 mock.patch.object(pf, "stitch_rainviewer_frame", return_value=b"PNGDATA") as stitch:
                layer, files, changed = pf.pack_radar_layer(now, existing, Path(tmp), False, region="east-asia")
            self.assertTrue(changed)
            self.assertEqual([1000, 1100, 1200, 1300], [f["time"] for f in layer["frames"]])
            self.assertEqual(3, stitch.call_count)
            self.assertEqual("1300", layer["version"])

            with tempfile.TemporaryDirectory() as tmp2, \
                 mock.patch.object(pf, "http_get_bytes", return_value=json.dumps(meta).encode()), \
                 mock.patch.object(pf, "stitch_rainviewer_frame", side_effect=AssertionError("skip")) as stitch2:
                same, files2, changed2 = pf.pack_radar_layer(now, layer, Path(tmp2), False, region="east-asia")
            self.assertFalse(changed2)
            self.assertIs(same, layer)
            self.assertEqual([], files2)
            self.assertEqual(0, stitch2.call_count)
        finally:
            pf._RADAR_STITCH_DEADLINE = previous


class _FakeStreamResponse:
    def __init__(self, status=200, body=b"", headers=None):
        self.status_code = status
        self._body = body
        self.headers = headers or {}

    def __enter__(self):
        return self

    def __exit__(self, *args):
        return False

    def iter_content(self, chunk_size=1):
        if self._body:
            yield self._body


class EcmwfFetchTest(unittest.TestCase):
    def setUp(self):
        pf._ECMWF_PARAM_FIELD_CACHE.clear()
        pf._ECMWF_INDEX_TEXT_CACHE.clear()

    def test_retry_after_is_preserved_after_later_mirror_404(self):
        responses = [
            _FakeStreamResponse(503, headers={"Retry-After": "7"}),
            _FakeStreamResponse(404),
            _FakeStreamResponse(200, b"payload"),
        ]
        with mock.patch.object(pf.SESSION, "get", side_effect=responses), \
             mock.patch.object(pf.time, "sleep") as sleep:
            out = pf.fetch_ecmwf_with_fallback("20261219/00z/bundle", max_attempts=2, request_timeout=5)
        self.assertEqual(b"payload", out)
        sleep.assert_called_once_with(7.0)

    def test_larger_retry_after_wins_across_mirrors(self):
        responses = [
            _FakeStreamResponse(503, headers={"Retry-After": "3"}),
            _FakeStreamResponse(503, headers={"Retry-After": "9"}),
            _FakeStreamResponse(200, b"ok"),
        ]
        with mock.patch.object(pf.SESSION, "get", side_effect=responses), \
             mock.patch.object(pf.time, "sleep") as sleep:
            out = pf.fetch_ecmwf_with_fallback("20261219/00z/bundle", max_attempts=2, request_timeout=5)
        self.assertEqual(b"ok", out)
        sleep.assert_called_once_with(9.0)

    def test_ecmwf_temp_and_model_share_the_2t_param_cache(self):
        run = datetime(2026, 12, 19, 0, tzinfo=timezone.utc)
        idx = '{"param":"2t","levtype":"sfc","type":"fc","_offset":0,"_length":10}\n'
        decoded = (np.zeros((2, 2), dtype=np.float32), 90.0, 0.0, 1.0, 1.0, 2, 2)
        with mock.patch.object(pf, "fetch_ecmwf_index_text", return_value=idx), \
             mock.patch.object(pf, "fetch_ecmwf_with_fallback", return_value=b"grib") as fetch, \
             mock.patch.object(pf, "decode_grib2_message", return_value=decoded) as decode:
            a = pf.fetch_ecmwf_2t_global(run, 0)
            b = pf.fetch_ecmwf_param_global(run, 0, "2t")
            c = pf.fetch_ecmwf_2t_global(run, 0)
        self.assertEqual(1, fetch.call_count)
        self.assertEqual(1, decode.call_count)
        self.assertIs(decoded, a)
        self.assertIs(a, b)
        self.assertIs(a, c)
        self.assertFalse(hasattr(pf, "_ECMWF_2T_FIELD_CACHE"))


class MainIncrementalUploadTest(unittest.TestCase):
    def test_fast_layers_upload_before_slow_ecmwf_failure(self):
        calls = []

        def fake_gfs(now, existing, out_dir, force, region):
            rel = Path("gfs/east-asia/20261219_00Z/f000.png")
            path = out_dir / rel
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(b"gfs")
            return {"version": "20261219_00Z", "frames": [{"fhr": 0, "file": rel.as_posix()}]}, [path], True

        def fake_ecmwf(*_args, **_kwargs):
            raise RuntimeError("503 slow down")

        def fake_upload(out_dir, files, manifest_plan=None):
            calls.append([Path(f).resolve() for f in files])

        with tempfile.TemporaryDirectory() as tmp:
            out = Path(tmp) / "dist"
            with mock.patch.object(sys, "argv", [
                    "pack_feed.py", "--layers", "gfs,ecmwf", "--regions", "east-asia",
                    "--out-dir", str(out), "--upload",
                ]), \
                 mock.patch.object(pf, "load_existing_manifest", return_value=(None, False)), \
                 mock.patch.object(pf, "load_existing_region_manifest", return_value=(None, False)), \
                 mock.patch.object(pf, "pack_gfs_layer", side_effect=fake_gfs), \
                 mock.patch.object(pf, "pack_ecmwf_layer", side_effect=fake_ecmwf), \
                 mock.patch.object(pf, "upload_to_r2", side_effect=fake_upload):
                rc = pf.main()
        self.assertEqual(0, rc)
        self.assertTrue(calls)
        first_call = [str(p) for p in calls[0]]
        self.assertTrue(any(p.endswith("gfs/east-asia/20261219_00Z/f000.png") for p in first_call))
        self.assertTrue(any(p.endswith("regions/east-asia/manifest.json") for p in first_call))
        self.assertTrue(any(p.endswith("manifest.json") for p in first_call))

    def test_what_the_other_workflow_published_meanwhile_is_kept(self):
        """The radar run read the manifests before the models run published a new GFS, and publishes after it."""
        def manifest(gfs, radar):
            return {"schemaVersion": 2, "defaultRegion": "east-asia", "region": "east-asia", "regions": {},
                    "layers": {"gfs": {"version": gfs, "frames": []}, "radar": {"version": radar, "frames": []}}}

        bucket = {"manifest.json": manifest("NEW", "r1"), "regions/east-asia/manifest.json": manifest("NEW", "r1")}

        def fake_radar(now, existing, out_dir, force, region):
            self.assertEqual("r1", existing["version"])
            return {"version": "r2", "frames": []}, [], True

        def fake_upload(out_dir, files, manifest_plan=None):
            for f in files:
                key = Path(f).resolve().relative_to(out_dir.resolve()).as_posix()
                if key in (manifest_plan or {}):
                    bucket[key] = pf.merge_manifest_for_upload(json.loads(Path(f).read_text()), bucket[key], manifest_plan[key])

        with tempfile.TemporaryDirectory() as tmp, \
             mock.patch.object(sys, "argv", ["pack_feed.py", "--layers", "radar", "--regions", "east-asia",
                                             "--out-dir", str(Path(tmp) / "dist"), "--upload"]), \
             mock.patch.object(pf, "load_existing_manifest", return_value=(manifest("OLD", "r1"), True)), \
             mock.patch.object(pf, "load_existing_region_manifest", return_value=(manifest("OLD", "r1"), True)), \
             mock.patch.object(pf, "pack_radar_layer", side_effect=fake_radar), \
             mock.patch.object(pf, "upload_to_r2", side_effect=fake_upload):
            self.assertEqual(0, pf.main())
        for key, m in bucket.items():
            self.assertEqual({"gfs": "NEW", "radar": "r2"}, {k: v["version"] for k, v in m["layers"].items()}, key)


if __name__ == "__main__":
    unittest.main()
