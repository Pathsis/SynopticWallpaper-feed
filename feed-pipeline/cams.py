"""PM2.5 and PM10 of the Copernicus Atmosphere Monitoring Service (CAMS), by the interface of its Atmosphere Data Store, and what of them is blown sand.

Licence: CC BY 4.0. To be said where it is shown: "Contains modified Copernicus Atmosphere Monitoring Service information", and that neither the European Commission nor
ECMWF is responsible for any use made of it.
"""
from __future__ import annotations

import calendar
import json
import time
import urllib.error
import urllib.request
from typing import Any

import numpy as np

ROOT = "https://ads.atmosphere.copernicus.eu/api/retrieve/v1"
FINE, COARSE = 210073, 210074  # PM2.5 and PM10 in the table of its parameters
NX, NY = 720, 361  # of ours: half a degree, north first, from 180 W on


class NotYet(Exception):
    """The run has not been published."""


def ask(key: str, path: str, body: dict[str, Any] | None = None) -> dict[str, Any]:
    url = path if path.startswith(ROOT) else ROOT + path
    for again in range(3):
        try:
            r = urllib.request.Request(url, data=json.dumps(body).encode() if body else None, headers={"PRIVATE-TOKEN": key, "Content-Type": "application/json"})
            with urllib.request.urlopen(r, timeout=30) as a:
                return json.load(a)
        except urllib.error.HTTPError as e:
            said = e.read(2000).decode("utf-8", "replace")
            if e.code == 400 and "valid combination" in said:
                raise NotYet from None
            # Never the request: it has the key in it
            if e.code < 500 or again == 2:
                raise RuntimeError(f"the data store says {e.code}: {said[:200]}") from None
        except (urllib.error.URLError, TimeoutError) as e:
            if again == 2:
                raise RuntimeError(f"the data store does not answer: {e}") from None
        time.sleep(3)
    raise AssertionError


def fetch(key: str, day: str, hour: int, leads: list[int], patience: float) -> bytes:
    """One run as it comes, all its fields one after the other. The store makes it ready on demand, which takes from a quarter of a minute to several."""
    began = time.monotonic()
    wanted = {"variable": ["particulate_matter_2.5um", "particulate_matter_10um"], "date": [f"{day}/{day}"], "time": [f"{hour:02d}:00"],
              "leadtime_hour": [str(h) for h in leads], "type": ["forecast"], "data_format": "grib"}
    job = ask(key, "/processes/cams-global-atmospheric-composition-forecasts/execution", {"inputs": wanted})["jobID"]
    while (status := ask(key, f"/jobs/{job}")["status"]) in ("accepted", "running"):
        if time.monotonic() - began > patience:
            raise TimeoutError("the data store is still at it")
        time.sleep(5)
    if status != "successful":
        raise RuntimeError(f"the data store: {status}")
    import pack_feed as feed
    return feed.http_get_bytes(ask(key, f"/jobs/{job}/results")["asset"]["value"]["href"], timeout=90)


def fields(grib: bytes) -> dict[int, dict[int, np.ndarray]]:
    """By the hour (seconds) and the parameter: micrograms a cubic metre, every 0.4 degrees, north first, from 0 E on."""
    import eccodes
    out: dict[int, dict[int, np.ndarray]] = {}
    at = 0
    while (at := grib.find(b"GRIB", at)) >= 0:
        m = eccodes.codes_new_from_message(grib[at:])
        try:
            get = lambda k: eccodes.codes_get(m, k)
            if (get("Ni"), get("Nj"), get("jScansPositively"), get("latitudeOfFirstGridPointInDegrees")) != (900, 451, 0, 90.0) or get("longitudeOfFirstGridPointInDegrees") % 360 != 0:
                raise ValueError("another grid")
            d, t = str(get("validityDate")), int(get("validityTime"))
            valid = calendar.timegm((int(d[:4]), int(d[4:6]), int(d[6:]), t // 100, t % 100, 0))
            out.setdefault(valid, {})[int(get("paramId"))] = eccodes.codes_get_values(m).reshape(451, 900).astype(np.float32) * 1e9
            at += int(get("totalLength"))
        finally:
            eccodes.codes_release(m)
    return out


def sand(fine: np.ndarray, coarse: np.ndarray) -> np.ndarray:
    """PM10 where the coarse is well ahead of the fine, and else nothing: haze has nearly as much of both."""
    led = np.clip((coarse / np.maximum(fine, 1.0) - 1.6) / 0.6, 0.0, 1.0)
    return np.where(coarse > 60.0, coarse * led, 0.0)


def halves(a: np.ndarray) -> np.ndarray:
    """From 0.4 degrees to our half ones."""
    y = np.arange(NY) * 1.25
    x = ((np.arange(NX) + NX // 2) % NX) * 1.25
    y0 = np.minimum(y.astype(int), 449)
    x0 = x.astype(int)
    my, mx = (y - y0)[:, None], (x - x0)[None, :]
    x1 = (x0 + 1) % 900
    top = a[y0][:, x0] * (1 - mx) + a[y0][:, x1] * mx
    foot = a[y0 + 1][:, x0] * (1 - mx) + a[y0 + 1][:, x1] * mx
    return top * (1 - my) + foot * my


def as_bytes(a: np.ndarray) -> np.ndarray:
    """A byte for the logarithm, up to 6000 (`amount` in sand.rs of the app)."""
    return np.rint(np.clip(np.log1p(np.maximum(a, 0.0)) / np.log(6001.0), 0.0, 1.0) * 255.0).astype(np.uint8)
