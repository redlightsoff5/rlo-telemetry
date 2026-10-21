"""OpenF1 as a fallback data source for sessions F1's own timing CDN no longer serves.

Formula 1's static timing server now answers 401 to anonymous requests, so any
session this app has not already stored on disk stops loading. OpenF1
(https://openf1.org) publishes the same lap, tyre, pit, weather, race-control and
car telemetry data for 2023 onwards, free and without an account.

The rest of the app reads a FastF1 ``Session``: ``session.laps``, ``car_data``,
``results``, ``get_circuit_info()`` and so on, with FastF1's own column names.
Rewriting every analysis around a second shape would be a rewrite of the app, so
this module does the opposite: it fills the SAME Session object FastF1 would have
filled, using FastF1's own classes (``Laps``, ``Telemetry``) and its own helpers
for track status, deleted laps and lap accuracy. Everything downstream is
unchanged and cannot tell which source the data came from.

What this source cannot give, and the app therefore reports as absent rather than
inventing: the finish-line speed trap (``SpeedFL``), and anything before 2023.
"""

from __future__ import annotations

import gzip
import json
import logging
import os
import threading
import time
from pathlib import Path

import numpy as np
import pandas as pd
import requests

log = logging.getLogger("rlo")

BASE_URL = os.environ.get("F1IH_OPENF1_URL", "https://api.openf1.org/v1")
FIRST_SEASON = 2023
ENABLED = os.environ.get("F1IH_OPENF1", "1") != "0"

# OpenF1 rate-limits anonymous callers (HTTP 429). Requests are spaced out, and a
# 429 is retried after a growing pause rather than surfaced as a failure.
_MIN_INTERVAL = float(os.environ.get("F1IH_OPENF1_INTERVAL", "0.35"))
_RETRIES = 8
_throttle_lock = threading.Lock()
_last_request = [0.0]

# OpenF1 names a session differently from FastF1 in two places.
_SESSION_NAMES = {
    "Practice 1": "Practice 1", "Practice 2": "Practice 2", "Practice 3": "Practice 3",
    "Qualifying": "Qualifying", "Race": "Race", "Sprint": "Sprint",
    "Sprint Qualifying": "Sprint Qualifying", "Sprint Shootout": "Sprint Shootout",
}


class OpenF1Unavailable(RuntimeError):
    """The session cannot be built from OpenF1 (not covered, or the service is down)."""


def supports(year: int) -> bool:
    return ENABLED and int(year) >= FIRST_SEASON


# --------------------------------------------------------------------------- #
# HTTP client with a disk cache
# --------------------------------------------------------------------------- #
def _cache_dir() -> Path:
    from core import CACHE_DIR

    path = Path(CACHE_DIR) / "openf1"
    path.mkdir(parents=True, exist_ok=True)
    return path


def _http_get(path: str, params: dict) -> list:
    url = f"{BASE_URL}/{path}"
    last = None
    for attempt in range(_RETRIES):
        with _throttle_lock:
            wait = _MIN_INTERVAL - (time.time() - _last_request[0])
            if wait > 0:
                time.sleep(wait)
            _last_request[0] = time.time()
        try:
            response = requests.get(url, params=params, timeout=120)
        except requests.RequestException as exc:
            last = exc
            time.sleep(1.5 * (attempt + 1))
            continue
        if response.status_code == 200:
            return response.json()
        if response.status_code == 404:
            return []                       # OpenF1's way of saying "no rows"
        if response.status_code in (429, 500, 502, 503, 504):
            last = RuntimeError(f"HTTP {response.status_code}")
            time.sleep(min(2.0 * (attempt + 1), 12.0))
            continue
        raise OpenF1Unavailable(f"OpenF1 answered HTTP {response.status_code} for {path}")
    raise OpenF1Unavailable(f"OpenF1 did not answer {path}: {last}")


def fetch(path: str, params: dict | None = None, *, final: bool = True) -> list:
    """GET one OpenF1 resource. A finished session's answer is kept on disk for good.

    ``final`` is False while a session may still be gaining data; such an answer
    is never written to disk, so the next request asks again.
    """
    params = dict(params or {})
    key = path + "__" + "__".join(f"{k}={params[k]}" for k in sorted(params))
    key = "".join(c if c.isalnum() or c in "=_-." else "_" for c in key)[:180]
    file = _cache_dir() / f"{key}.json.gz"
    if final and file.exists():
        try:
            with gzip.open(file, "rt", encoding="utf-8") as fh:
                return json.load(fh)
        except Exception:  # noqa: BLE001 - a damaged cache file is just a miss
            file.unlink(missing_ok=True)
    rows = _http_get(path, params)
    if final and rows:
        tmp = file.with_suffix(".tmp")
        with gzip.open(tmp, "wt", encoding="utf-8") as fh:
            json.dump(rows, fh)
        os.replace(tmp, file)
    return rows


# --------------------------------------------------------------------------- #
# Which OpenF1 session is this FastF1 session?
# --------------------------------------------------------------------------- #
def find_session(session) -> dict:
    """The OpenF1 session record matching a FastF1 session, matched on date."""
    year = int(session.event.year)
    name = _SESSION_NAMES.get(session.name, session.name)
    start = _ts(session.event.get_session_date(session.name, utc=True))
    rows = fetch("sessions", {"year": year, "session_name": name}, final=False)
    best, best_gap = None, None
    for row in rows:
        gap = abs((_ts(row["date_start"]) - start).total_seconds())
        if best_gap is None or gap < best_gap:
            best, best_gap = row, gap
    if best is None or best_gap > 12 * 3600:
        raise OpenF1Unavailable(f"OpenF1 has no {name} session on {start:%Y-%m-%d}")
    if best.get("is_cancelled"):
        raise OpenF1Unavailable("This session was cancelled.")
    return best


def _ts(value) -> pd.Timestamp:
    """An OpenF1 timestamp as naive UTC, the form FastF1's Telemetry uses."""
    t = pd.Timestamp(value)
    return t.tz_convert("UTC").tz_localize(None) if t.tzinfo else t
