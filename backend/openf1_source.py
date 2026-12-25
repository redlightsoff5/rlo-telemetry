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

While any F1 session is live, OpenF1 answers 401 to every request without a paid
key, past seasons included, until that session ends. Answers already on disk are
served through it; a session never opened before cannot load until it lifts.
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
# Every other session waits behind the one being downloaded, so a source that has
# stopped answering has to give up in a time a person would still wait.
_TIMEOUT = (6, 45)
_GIVE_UP_AFTER = float(os.environ.get("F1IH_OPENF1_BUDGET", "75"))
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


class OpenF1Locked(OpenF1Unavailable):
    """OpenF1 refuses callers without a key while an F1 session is live.

    It answers 401 to every anonymous request during a live session, past
    seasons included, and opens again once that session ends.
    """


# How long a refusal of that kind is trusted before OpenF1 is asked again. Until
# then requests fail at once instead of each making a trip to be refused.
_LOCK_RECHECK = float(os.environ.get("F1IH_OPENF1_LOCK_RECHECK", "60"))
_locked_at = [0.0]


def locked() -> bool:
    """OpenF1 refused anonymous access for a live session moments ago."""
    return time.time() - _locked_at[0] < _LOCK_RECHECK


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
    if locked():
        raise OpenF1Locked("OpenF1 is closed to anonymous requests while a session is live.")
    last = None
    started = time.time()
    for attempt in range(_RETRIES):
        if attempt and time.time() - started > _GIVE_UP_AFTER:
            break
        with _throttle_lock:
            wait = _MIN_INTERVAL - (time.time() - _last_request[0])
            if wait > 0:
                time.sleep(wait)
            _last_request[0] = time.time()
        try:
            response = requests.get(url, params=params, timeout=_TIMEOUT)
        except requests.RequestException as exc:
            last = exc
            time.sleep(1.5 * (attempt + 1))
            continue
        if response.status_code == 200:
            _locked_at[0] = 0.0
            return response.json()
        if response.status_code == 404:
            _locked_at[0] = 0.0
            return []                       # OpenF1's way of saying "no rows"
        if response.status_code == 401:
            # Without a key, a 401 is OpenF1's live-session lock: the body reads
            # "Live F1 session in progress ... restricted to authenticated users".
            _locked_at[0] = time.time()
            raise OpenF1Locked(f"OpenF1 is closed to anonymous requests while a session "
                               f"is live (HTTP 401 for {path})")
        if response.status_code in (429, 500, 502, 503, 504):
            last = RuntimeError(f"HTTP {response.status_code}")
            time.sleep(min(2.0 * (attempt + 1), 12.0))
            continue
        raise OpenF1Unavailable(f"OpenF1 answered HTTP {response.status_code} for {path}")
    raise OpenF1Unavailable(f"OpenF1 did not answer {path}: {last}")


def _read(file: Path):
    if not file.exists():
        return None
    try:
        with gzip.open(file, "rt", encoding="utf-8") as fh:
            return json.load(fh)
    except Exception:  # noqa: BLE001 - a damaged cache file is just a miss
        file.unlink(missing_ok=True)
        return None


def _write(file: Path, rows: list) -> None:
    tmp = file.with_suffix(".tmp")
    with gzip.open(tmp, "wt", encoding="utf-8") as fh:
        json.dump(rows, fh)
    os.replace(tmp, file)


def fetch(path: str, params: dict | None = None, *, final: bool = True) -> list:
    """GET one OpenF1 resource. A finished session's answer is kept on disk for good.

    ``final`` is False while a session may still be gaining data (and for the
    session list, which grows all season). Such an answer is asked for again every
    time, and the copy kept of it is only used when OpenF1 refuses to answer: a
    session already opened then still opens while OpenF1 is locked for a live one.
    """
    params = dict(params or {})
    key = path + "__" + "__".join(f"{k}={params[k]}" for k in sorted(params))
    key = "".join(c if c.isalnum() or c in "=_-." else "_" for c in key)[:180]
    file = _cache_dir() / f"{key}.json.gz"
    last = _cache_dir() / f"{key}.last.json.gz"
    if final:
        rows = _read(file)
        if rows is not None:
            return rows
    try:
        rows = _http_get(path, params)
    except OpenF1Unavailable:
        rows = _read(last)
        if rows is None:
            raise
        log.info("OpenF1 refused %s; using the copy kept from its last answer", key)
        return rows
    if rows:
        if final:
            _write(file, rows)
            last.unlink(missing_ok=True)
        else:
            _write(last, rows)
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
