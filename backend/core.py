"""Shared infrastructure for RLO·TELEMETRY.

Everything that more than one endpoint needs lives here: session loading with an
in-process cache, JSON-safe conversion of pandas/numpy values, the canonical
compound / team colour tables and the user-facing error messages.

The cache is the important bit. FastF1 caches the raw HTTP payloads on disk, but
re-parsing a session into DataFrames still costs seconds — and the redesigned UI
asks several analyses of the same session. So a small LRU of *loaded Session
objects* is kept in memory: one download+parse, many analyses.
"""

from __future__ import annotations

import datetime as _dt
import logging
import os
import threading
import time
from collections import OrderedDict
from pathlib import Path

# Use the operating system's certificate store for TLS. On machines where an
# antivirus / corporate proxy intercepts HTTPS, the intercepting root CA lives
# in the Windows store but not in Python's bundled certifi, which otherwise
# breaks FastF1's data downloads ("unable to get local issuer certificate").
try:
    import truststore

    truststore.inject_into_ssl()
except Exception:  # noqa: BLE001 - fall back to default certifi behaviour
    pass

import fastf1
import fastf1.exceptions
import fastf1.plotting
import numpy as np
import pandas as pd
from flask import jsonify

# --------------------------------------------------------------------------- #
# Paths & cache
# --------------------------------------------------------------------------- #
ROOT = Path(__file__).resolve().parent.parent
FRONTEND_DIR = ROOT / "frontend"
# Cache location is overridable so the container can point it at a writable dir.
CACHE_DIR = Path(os.environ.get("F1IH_CACHE", str(ROOT / "cache")))
CACHE_DIR.mkdir(parents=True, exist_ok=True)

fastf1.Cache.enable_cache(str(CACHE_DIR))

log = logging.getLogger("rlo")

# Session codes the UI offers, in running order.
SESSION_CODES = ["FP1", "FP2", "FP3", "SQ", "S", "Q", "R"]
SESSION_LABELS = {
    "FP1": "Practice 1",
    "FP2": "Practice 2",
    "FP3": "Practice 3",
    "SQ": "Sprint Qualifying",
    "S": "Sprint",
    "Q": "Qualifying",
    "R": "Race",
}
SESSION_DISPLAY = {
    "FP1": "Practice 1", "FP2": "Practice 2", "FP3": "Practice 3",
    "SQ": "Sprint Qualifying", "S": "Sprint", "Q": "Qualifying", "R": "Race",
}

# Which broad family a session belongs to. Several metrics are session-aware:
# a practice session mixes fuel loads, a qualifying is nearly all push laps and
# a race is dominated by fuel burn and tyre degradation.
PRACTICE_CODES = {"FP1", "FP2", "FP3"}
QUALI_CODES = {"Q", "SQ"}
RACE_CODES = {"R", "S"}


def session_kind(code: str) -> str:
    """'practice' | 'quali' | 'race' for a session code."""
    c = (code or "").upper()
    if c in RACE_CODES:
        return "race"
    if c in QUALI_CODES:
        return "quali"
    return "practice"


# --------------------------------------------------------------------------- #
# User-facing errors
# --------------------------------------------------------------------------- #
NO_SESSION_DATA_MSG = (
    "There is no lap or telemetry data for this session yet. It looks like the "
    "session is in the future or has only just finished — F1 publishes detailed "
    "telemetry a while after a session runs, so try again later."
)

CDN_OR_CONNECTION_MSG = (
    "The lap and telemetry data for this session could not be fetched from F1’s "
    "servers. This is usually temporary — wait a moment and press the button "
    "again. If it keeps failing, F1’s CDN may be blocking your connection: turn "
    "off any VPN and use an ordinary home or office network. (Results and the "
    "standings still work — they come from a different source.)"
)


FEED_AUTH_MSG = (
    "Formula 1 now requires a signed-in F1 account for the lap and telemetry data "
    "of any session this app has not already stored, and this app has no F1 "
    "sign-in configured. Results, standings and the championship still work; "
    "detailed analysis only opens for sessions already saved in the app."
)

OPENF1_LOCKED_MSG = (
    "{live} While a Formula 1 session is running, OpenF1 — where this app gets the "
    "laps and telemetry Formula 1 no longer serves without an account — turns away "
    "every request without a paid key, past sessions included. This session will "
    "open once the live one ends; sessions already opened here keep working."
)


class SessionNotStarted(RuntimeError):
    """The session is on the calendar but has not been run yet."""


def live_session_label(now: pd.Timestamp | None = None) -> str | None:
    """'Abu Dhabi Grand Prix · Practice 2' for the session on track right now, if any."""
    now = now if now is not None else pd.Timestamp.now("UTC").tz_localize(None)
    try:
        schedule = fastf1.get_event_schedule(int(now.year), include_testing=True)
        if not len(schedule):
            from season_calendar import season_schedule

            schedule = season_schedule(int(now.year))
    except Exception:  # noqa: BLE001 - the message still reads without the name
        return None
    for _, event in schedule.iterrows():
        for i in range(1, 6):
            name, start = event.get(f"Session{i}"), event.get(f"Session{i}DateUtc")
            if not isinstance(name, str) or not name or start is None or pd.isna(start):
                continue
            length = pd.Timedelta(hours=3 if name == "Race" else 1.5)
            if pd.Timestamp(start) <= now <= pd.Timestamp(start) + length:
                return f"{event['EventName']} · {name}"
    return None


def openf1_locked_message() -> str:
    label = live_session_label()
    live = f"{label} is live right now." if label else "A Formula 1 session is live right now."
    return OPENF1_LOCKED_MSG.format(live=live)


# The timing CDN answers 401 to anonymous requests once it wants an account. Its
# root index stays public, so the probe asks for a season's own index.
_FEED_PROBE_URL = "https://livetiming.formula1.com/static/{year}/Index.json"
_feed_auth: dict = {}


def feed_auth_required(year: int | None = None, ttl: float = 600.0) -> bool:
    """True when F1's timing CDN refuses anonymous requests (HTTP 401).

    That is a different failure from a blocked network or a session that has not
    published yet, and the user needs a different message for it: waiting and
    pressing the button again can never fix it. Cached, so a burst of failing
    requests costs one probe, and a probe that cannot be answered says nothing.
    """
    import time

    year = int(year or pd.Timestamp.now().year)
    now = time.time()
    at, known = _feed_auth.get(year, (0.0, False))
    if now - at < ttl:
        return known
    try:
        import requests

        required = requests.get(_FEED_PROBE_URL.format(year=year), timeout=5).status_code == 401
    except Exception:  # noqa: BLE001 - offline or blocked: not an auth finding
        return known
    _feed_auth[year] = (now, required)
    return required


# FastF1 caps every process at 500 requests an hour to any data service (200 to
# Ergast) and raises once a full hour's worth has gone out. Its own message names
# the limiter, not the situation, so it is reworded where users will read it.
RATE_LIMIT_MSG = (
    "The app has used up its hourly allowance of requests to the F1 data services. "
    "Sessions already opened still work; new ones will load again within the hour."
)
try:
    import fastf1.req as _ff1_req

    for _limiters in _ff1_req._SessionWithRateLimiting._RATE_LIMITS.values():
        for _limiter in _limiters:
            if hasattr(_limiter, "_info"):
                _limiter._info = f"{RATE_LIMIT_MSG} ({_limiter._info})"
except Exception:  # noqa: BLE001 - a FastF1 without these internals keeps its text
    pass


# FastF1 (3.9+) signs in to an F1 account the moment F1's feed refuses a request,
# and with no F1_USERNAME / F1_PASSWORD set it asks for them on the console. Run
# from start.bat, that is a request thread waiting on input() while it holds the
# session lock, so every other session waits behind it. The server never asks: a
# stored token or those two variables still sign it in, and signing in by hand is
# the one-time command in the README.
def _sign_in_without_asking(original):
    def sign_in():
        if os.environ.get("F1_USERNAME") and os.environ.get("F1_PASSWORD"):
            return original()
        raise fastf1.exceptions.F1AuthError(
            "No F1 account is signed in on this machine (see the README to sign in).")

    sign_in._rlo_no_prompt = True
    return sign_in


try:
    from fastf1.internals.f1account import token_manager as _f1_tokens

    if not getattr(_f1_tokens._default_auth_func, "_rlo_no_prompt", False):
        _f1_tokens._default_auth_func = _sign_in_without_asking(_f1_tokens._default_auth_func)
except Exception:  # noqa: BLE001 - FastF1 before 3.9 never signs in at all
    pass


# FastF1's stored files for each layer of a session, under the cache directory.
_CACHED_LAYER_FILES = {
    "laps": ("_extended_timing_data.ff1pkl", "timing_app_data.ff1pkl"),
    "telemetry": ("car_data.ff1pkl", "position_data.ff1pkl"),
    "weather": ("weather_data.ff1pkl",),
    "messages": ("race_control_messages.ff1pkl",),
}


def f1_signed_in() -> bool:
    """A valid F1 account token is stored for FastF1 (3.9+) on this machine."""
    try:
        from fastf1.internals.f1account import TokenStore
    except Exception:  # noqa: BLE001 - FastF1 before 3.9 cannot sign in at all
        return False
    try:
        token = TokenStore.default().load()
        return bool(token is not None and token.is_valid())
    except Exception:  # noqa: BLE001
        return False


def native_layers(session, year: int, requested: dict) -> dict:
    """The layers worth asking FastF1 for.

    All of them while F1's feed answers anonymous requests or this machine is
    signed in. Otherwise only those FastF1 already stored on disk: asking for the
    rest sends about a dozen requests that are certain to be refused, and FastF1
    counts every one of them against its 500-an-hour cap. Spending that on 401s is
    what locked the public site out of loading any session at all.
    """
    api_path = getattr(session, "api_path", None)
    if not api_path or f1_signed_in() or not feed_auth_required(year):
        return dict(requested)               # nothing to look up, or nothing to save
    folder = CACHE_DIR / str(api_path).strip("/").removeprefix("static/")
    return {k: bool(v) and all((folder / f).exists() for f in _CACHED_LAYER_FILES[k])
            for k, v in requested.items()}


def api_error(message: str, status: int = 400):
    return jsonify({"error": message}), status


def laps_unavailable_error(session):
    """Pick the right message when lap/telemetry data fails to load.

    If the session hasn't run yet, it's simply 'no data yet'. If OpenF1 just
    turned the app away because another session is live, that is the reason, even
    for a session that ran this morning. A session within the last few hours is
    otherwise 'no data yet'; an older one that won't load points at the F1
    account wall or a connectivity / CDN issue.
    """
    sdate = getattr(session, "date", None)
    year = None
    try:
        if sdate is not None and pd.notna(sdate):
            year = pd.Timestamp(sdate).year
            if pd.Timestamp(sdate) > pd.Timestamp.now("UTC").tz_localize(None):
                return api_error(NO_SESSION_DATA_MSG, 503)
    except Exception:  # noqa: BLE001 - if the date is unusable, fall through
        pass
    try:
        import openf1_source

        if openf1_source.locked() and (year is None or openf1_source.supports(year)):
            return api_error(openf1_locked_message(), 503)
    except Exception:  # noqa: BLE001
        log.debug("OpenF1 lock check failed", exc_info=True)
    try:
        if sdate is not None and pd.notna(sdate):
            if pd.Timestamp(sdate) > pd.Timestamp.now() - pd.Timedelta(hours=6):
                return api_error(NO_SESSION_DATA_MSG, 503)
    except Exception:  # noqa: BLE001 - if the date is unusable, fall through
        pass
    if feed_auth_required(year):
        return api_error(FEED_AUTH_MSG, 503)
    return api_error(CDN_OR_CONNECTION_MSG, 503)


# --------------------------------------------------------------------------- #
# JSON-safe conversion
# --------------------------------------------------------------------------- #
def td_to_str(td) -> str | None:
    """Format a pandas Timedelta as a lap/sector time string, e.g. 1:23.456."""
    if td is None or pd.isna(td):
        return None
    total = td.total_seconds()
    if total < 0:
        return None
    hours, rem = divmod(total, 3600)
    minutes, seconds = divmod(rem, 60)
    if hours >= 1:
        return f"{int(hours)}:{int(minutes):02d}:{seconds:06.3f}"
    if minutes >= 1:
        return f"{int(minutes)}:{seconds:06.3f}"
    return f"{seconds:.3f}"


def td_to_seconds(td) -> float | None:
    if td is None or pd.isna(td):
        return None
    return round(float(td.total_seconds()), 3)


def secs_to_str(s) -> str | None:
    """Seconds -> 1:23.456. None stays None so the UI can render an em dash."""
    if s is None:
        return None
    try:
        s = float(s)
    except (TypeError, ValueError):
        return None
    if not np.isfinite(s):
        return None
    m, rem = divmod(s, 60)
    return f"{int(m)}:{rem:06.3f}" if m >= 1 else f"{rem:.3f}"


def clean(value):
    """Make a single pandas/numpy value JSON-safe.

    Missing stays missing: this NEVER turns a null into 0. A driver with no
    speed-trap reading must reach the UI as null so it can render "—" instead of
    an invented "0 km/h".
    """
    # pd.NaT subclasses datetime, so it must be caught BEFORE the isoformat
    # branch below — otherwise it leaks into the JSON as the string "NaT".
    try:
        if value is None or pd.isna(value):
            return None
    except (TypeError, ValueError):
        pass  # arrays/lists: fall through
    if np.isscalar(value) and pd.isna(value):
        return None
    if isinstance(value, (np.integer,)):
        return int(value)
    if isinstance(value, (np.floating,)):
        return None if np.isnan(value) else float(value)
    if isinstance(value, (pd.Timedelta,)):
        return td_to_str(value)
    if isinstance(value, (pd.Timestamp, _dt.datetime, _dt.date)):
        return value.isoformat()
    return value


def num(value, digits: int | None = None):
    """Float or None — never a NaN, never a silent zero."""
    if value is None:
        return None
    try:
        v = float(value)
    except (TypeError, ValueError):
        return None
    if not np.isfinite(v):
        return None
    return round(v, digits) if digits is not None else v


# --------------------------------------------------------------------------- #
# Colours
# --------------------------------------------------------------------------- #
# Semantic compound colours. Fixed app-wide: a compound must never change colour
# from one chart to another.
COMPOUND_COLORS = {
    "SOFT": "#e8302a", "MEDIUM": "#f5c518", "HARD": "#e8e8ee",
    "INTERMEDIATE": "#3fbf4f", "WET": "#2b7fd4",
    "SUPERSOFT": "#e8302a", "ULTRASOFT": "#b24ba7", "HYPERSOFT": "#feb4c3",
    "UNKNOWN": "#7a7a86", "TEST_UNKNOWN": "#7a7a86",
}
COMPOUND_SHORT = {
    "SOFT": "S", "MEDIUM": "M", "HARD": "H", "INTERMEDIATE": "I", "WET": "W",
}

# Constructor colours, used for season-wide charts where no single session is
# loaded to pull FastF1's per-driver colours from.
TEAM_COLORS = {
    "mercedes": "#27F4D2",
    "red bull": "#3671C6", "red bull racing": "#3671C6",
    "ferrari": "#E8002D", "scuderia ferrari": "#E8002D",
    "mclaren": "#FF8000",
    "aston martin": "#229971", "aston martin aramco": "#229971",
    "alpine": "#0093CC", "alpine f1 team": "#0093CC", "bwt alpine f1 team": "#0093CC",
    "williams": "#64C4FF",
    "rb": "#6692FF", "rb f1 team": "#6692FF", "racing bulls": "#6692FF",
    "alphatauri": "#6692FF", "scuderia alphatauri": "#6692FF", "visa cash app rb": "#6692FF",
    "haas": "#B6BABD", "haas f1 team": "#B6BABD",
    "sauber": "#52E252", "kick sauber": "#52E252", "stake f1 team kick sauber": "#52E252",
    "alfa romeo": "#C92D4B", "alfa romeo f1 team": "#C92D4B",
    "audi": "#00505C", "cadillac": "#B59410",
}


def team_color(name) -> str:
    if not isinstance(name, str):
        return "#9aa0a6"
    return TEAM_COLORS.get(name.strip().lower(), "#9aa0a6")


def compound_color(compound, session=None) -> str:
    """Compound colour, preferring FastF1's own table when a session is given."""
    if not isinstance(compound, str):
        return COMPOUND_COLORS["UNKNOWN"]
    key = compound.upper()
    if key in COMPOUND_COLORS:
        return COMPOUND_COLORS[key]
    if session is not None:
        try:
            c = fastf1.plotting.get_compound_color(compound, session=session)
            if c:
                return c
        except Exception:  # noqa: BLE001
            pass
    return COMPOUND_COLORS["UNKNOWN"]


def driver_color(abbr, session) -> str | None:
    try:
        return fastf1.plotting.get_driver_color(abbr, session=session)
    except Exception:  # noqa: BLE001
        return None


def driver_colors(abbrs, session) -> dict:
    """Colour per driver, with team-mates disambiguated by a style index.

    FastF1 gives both cars of a team the same colour, so every chart also needs
    to know *which* of the two a driver is: the frontend turns that index into a
    dashed line / different marker shape, so the pair stays distinguishable
    without relying on colour alone (accessibility).
    """
    out, seen = {}, {}
    for abbr in abbrs:
        c = driver_color(abbr, session) or "#9aa0a6"
        idx = seen.get(c, 0)
        seen[c] = idx + 1
        out[abbr] = {"color": c, "styleIndex": idx}
    return out


# --------------------------------------------------------------------------- #
# Session loading + in-process cache
# --------------------------------------------------------------------------- #
# Loading a session from FastF1 is expensive; serialize heavy work so two
# concurrent requests don't both download/parse the same session.
_session_lock = threading.Lock()

# Guards the cache itself, and is only ever held for a dictionary operation. A
# session already in memory is served from under this one, so opening a new
# session (up to a minute of downloading) no longer freezes everybody who is
# reading one that is ready.
_cache_lock = threading.Lock()
# Keys being loaded or upgraded right now. FastF1 fills a Session in place, so a
# reader must not be handed one halfway through; it waits for the loader instead.
_loading: set[str] = set()

# LRU of loaded Session objects. Telemetry-loaded sessions are heavy, so this
# cap is a memory decision, not a taste one. Measured on this dataset (Win32
# working set, telemetry+laps loaded):
#
#     qualifying   ~80 MB resident   (~110-118 MB of DataFrames)
#     race        ~160 MB resident   (~190-198 MB of DataFrames)
#
# A cap of 3 was too small to hold the thing the app now does: a three-season
# comparison needs three sessions and the workspace the user is standing in
# needs a fourth, so every cross-season render evicted a session it was about
# to want again and re-parsed it from the disk cache.
#
# 6 covers reference + three historical seasons + the current session + one
# spare. Worst case, all six being races, is ~1.1 GB resident on a Space with
# 16 GB; the usual qualifying mix is ~0.6 GB. Raising it further is a single
# environment variable and costs roughly 160 MB per extra race session.
_SESSION_CACHE: "OrderedDict[str, dict]" = OrderedDict()
_SESSION_CACHE_MAX = max(1, int(os.environ.get("F1IH_SESSION_CACHE", "6")))

# Small cache of computed JSON payloads, keyed by endpoint + query. Analyses are
# pure functions of a finished session, so re-computing them is pure waste.
_PAYLOAD_CACHE: "OrderedDict[str, tuple]" = OrderedDict()
_PAYLOAD_CACHE_MAX = 96
_PAYLOAD_TTL = 30 * 60

# How long a cached session that may still be gaining data is trusted before the
# next request re-loads it. A session that has just run gets fuller as F1
# publishes it, and the whole point is that the app follows that without anybody
# restarting the server.
_PROVISIONAL_TTL = int(os.environ.get("RLO_SESSION_PROVISIONAL_TTL", "300"))


def _cache_key(year, rnd, code) -> str:
    return f"{year}|{rnd}|{str(code).upper()}"


def _layers(state: dict) -> str:
    """Compact rendering of a layer set for the log: 'laps+telemetry', or '-'."""
    on = [k for k, v in (state or {}).items() if v]
    return "+".join(on) if on else "-"


def _layer_loaded(session, layer: str) -> bool:
    """Did this layer actually arrive?

    FastF1 does not raise when a session's data is not published yet: it logs a
    warning, returns, and leaves the accessor to raise later. So the only honest
    way to know what a Session holds is to reach for it.
    """
    try:
        if layer == "laps":
            return session.laps is not None and len(session.laps) > 0
        if layer == "telemetry":
            return session.car_data is not None and len(session.car_data) > 0
        if layer == "weather":
            return session.weather_data is not None
        if layer == "messages":
            return session.race_control_messages is not None
    except Exception:  # noqa: BLE001 - any failure to reach it means it is not there
        return False
    return False


_openf1_failures: dict = {}
_OPENF1_RETRY_AFTER = 600.0


def _prime_from_openf1(session, year: int) -> None:
    """Spare FastF1 its two refused lookups for a session OpenF1 will fill anyway."""
    try:
        import openf1_build
        import openf1_source

        if openf1_source.supports(year):
            openf1_build.prime_session(session)
    except Exception:  # noqa: BLE001 - FastF1 then simply asks F1, as before
        log.debug("OpenF1 priming failed", exc_info=True)


def _backfill_from_openf1(session, requested: dict, loaded: dict) -> dict:
    """Fill what F1's own feed did not give from OpenF1, when that can work.

    Only the layers still missing are asked for, so a session F1 served in part
    (laps from the disk cache, say, but no weather) keeps everything it has. A
    session OpenF1 cannot supply is remembered for a while, so a page that fires a
    dozen requests does not make a dozen doomed trips.
    """
    missing = {k: bool(v) and not loaded.get(k) for k, v in requested.items()}
    if not any(missing.values()):
        return loaded
    try:
        import openf1_build
        import openf1_source

        year = int(session.event.year)
        if not openf1_source.supports(year):
            return loaded
        tag = (year, int(session.event.RoundNumber), session.name, tuple(sorted(k for k, v in missing.items() if v)))
        failed_at = _openf1_failures.get(tag)
        if failed_at and time.time() - failed_at < _OPENF1_RETRY_AFTER:
            return loaded
        try:
            got = openf1_build.fill_session(
                session, laps=missing["laps"], telemetry=missing["telemetry"],
                weather=missing["weather"], messages=missing["messages"])
        except Exception as exc:  # noqa: BLE001 - leave the session as FastF1 left it
            # A live-session lock lifts on its own and the source already fails
            # fast while it holds, so it is not held against this session.
            if not isinstance(exc, openf1_source.OpenF1Locked):
                _openf1_failures[tag] = time.time()
            log.warning("session %s: OpenF1 fallback failed (%s)", _cache_key(year, tag[1], session.name), exc)
            return loaded
        out = dict(loaded)
        for layer, ok in got.items():
            if ok and requested.get(layer):
                out[layer] = _layer_loaded(session, layer)
        log.info("session %s FILLED from OpenF1: %s", _cache_key(year, tag[1], session.name), _layers(got))
        return out
    except Exception:  # noqa: BLE001
        log.exception("OpenF1 fallback could not start")
        return loaded


def load_session(year: int, rnd: int, code: str, *, laps=True, telemetry=False,
                 weather=False, messages=False, return_info=False):
    """Load (and memoise) a FastF1 session.

    Re-uses an already-loaded session when it holds at least as much data as the
    caller needs, otherwise loads the missing parts. Returns the Session object.

    Two rules keep a half-published session from poisoning the cache:

    * what gets recorded is what actually LOADED, never what was requested. A
      session asked for with ``laps=True`` whose laps were not published yet is
      cached as having no laps, so the next request re-loads instead of serving
      an object that raises the moment anything touches ``session.laps``;
    * a session recent enough to still be gaining data is cached on a short
      lease. Once it expires the next request goes back to FastF1 by itself.

    Between them, a session moves from "not published yet" to "available" on its
    own, without the server being restarted.
    """
    key = _cache_key(year, rnd, code)
    ready = _cached_session(key, {"laps": laps, "telemetry": telemetry,
                                  "weather": weather, "messages": messages})
    if ready is not None:
        session, layers = ready
        if return_info:
            return session, {"key": key, "cacheHit": True, "cacheUpgrade": False, "layers": layers}
        return session

    with _session_lock:
        with _cache_lock:
            _loading.add(key)
        try:
            return _load_session_locked(year, rnd, code, key, laps=laps, telemetry=telemetry,
                                        weather=weather, messages=messages, return_info=return_info)
        finally:
            with _cache_lock:
                _loading.discard(key)


def _cached_session(key: str, need: dict):
    """``(session, layers)`` when memory already holds everything asked for."""
    with _cache_lock:
        hit = _SESSION_CACHE.get(key)
        if hit is None or key in _loading:
            return None
        age = time.time() - hit["ts"]
        if hit.get("provisional") and age > _PROVISIONAL_TTL:
            return None
        if not all(hit["loaded"].get(k) or not v for k, v in need.items()):
            return None
        _SESSION_CACHE.move_to_end(key)
        log.info("session %s HIT (age %.0fs) layers=%s", key, age, _layers(hit["loaded"]))
        return hit["session"], dict(hit["loaded"])


def _new_session(year: int, rnd: int, code: str):
    """FastF1's session, or one built from the calendar FastF1 does not have yet."""
    try:
        session = fastf1.get_session(year, rnd, code)
    except ValueError as missing:
        from season_calendar import session_from_calendar

        session = session_from_calendar(year, rnd, code, missing)
    start = getattr(session, "date", None)
    if isinstance(start, _dt.datetime) and pd.notna(start) \
            and pd.Timestamp(start) > pd.Timestamp.now("UTC").tz_localize(None):
        # Nothing to download yet: say so at once instead of after a dozen
        # requests that can only come back empty.
        raise SessionNotStarted(
            f"This session has not started yet. It is scheduled for "
            f"{pd.Timestamp(start):%d %B %Y, %H:%M} UTC.")
    return session


def _load_session_locked(year, rnd, code, key, *, laps, telemetry, weather, messages, return_info):
    """The loading half of ``load_session``. The caller holds ``_session_lock``."""
    hit = _SESSION_CACHE.get(key)
    upgraded = False
    if hit is not None:
        age = time.time() - hit["ts"]
        expired = hit.get("provisional") and age > _PROVISIONAL_TTL
        have = {} if expired else hit["loaded"]
        need = {"laps": laps, "telemetry": telemetry, "weather": weather, "messages": messages}
        if not expired and all(have.get(k) or not v for k, v in need.items()):
            _SESSION_CACHE.move_to_end(key)
            log.info("session %s HIT (age %.0fs) layers=%s", key, age, _layers(have))
            if return_info:
                return hit["session"], {
                    "key": key,
                    "cacheHit": True,
                    "cacheUpgrade": False,
                    "layers": dict(have),
                }
            return hit["session"]
        log.info(
            "session %s %s (age %.0fs) have=%s need=%s",
            key,
            "STALE, provisional lease of %ds expired" % _PROVISIONAL_TTL if expired else "UPGRADE",
            age, _layers(have), _layers(need),
        )
        # Need more than we have: load the union so we never downgrade.
        laps = laps or have.get("laps", False)
        telemetry = telemetry or have.get("telemetry", False)
        weather = weather or have.get("weather", False)
        messages = messages or have.get("messages", False)
        upgraded = not expired
        # A stale provisional entry is re-fetched from scratch: re-loading
        # into the same Session object would keep whatever partial frames it
        # already holds.
        session = _new_session(year, rnd, code) if expired else hit["session"]
    else:
        log.info("session %s MISS", key)
        session = _new_session(year, rnd, code)

    want_laps = laps or telemetry
    # A session filled from OpenF1 is not handed back to FastF1: re-running its
    # loader against a source that answers 401 would find the injected laps and
    # start "repairing" them (first-lap times from Ergast, a zeroed clock).
    if not getattr(session, "_rlo_openf1", False):
        native = native_layers(session, year, {"laps": want_laps, "telemetry": telemetry,
                                               "weather": weather, "messages": messages})
        if not any(native.values()):
            _prime_from_openf1(session, year)
        session.load(laps=native["laps"], telemetry=native["telemetry"],
                     weather=native["weather"], messages=native["messages"])

    requested = {"laps": want_laps, "telemetry": telemetry,
                 "weather": weather, "messages": messages}
    loaded = {k: (v and _layer_loaded(session, k)) for k, v in requested.items()}
    loaded = _backfill_from_openf1(session, requested, loaded)
    provisional = session_is_provisional(session)
    with _cache_lock:
        _SESSION_CACHE[key] = {
            "session": session,
            "loaded": loaded,
            "ts": time.time(),
            "provisional": provisional,
        }
        _SESSION_CACHE.move_to_end(key)
        while len(_SESSION_CACHE) > _SESSION_CACHE_MAX:
            _SESSION_CACHE.popitem(last=False)
    # The layers listed here are the ones that ANSWERED, not the ones asked
    # for. A request logged with `asked=laps` and `got=-` is a session whose
    # data F1 has not published yet, and it is the line to look for when an
    # analysis comes back empty.
    log.info(
        "session %s LOADED asked=%s got=%s provisional=%s%s",
        key, _layers(requested), _layers(loaded), provisional,
        " lease=%ds" % _PROVISIONAL_TTL if provisional else "",
    )
    if return_info:
        return session, {
            "key": key,
            "cacheHit": False,
            "cacheUpgrade": upgraded,
            "layers": dict(loaded),
        }
    return session


def payload_cache_get(key: str):
    hit = _PAYLOAD_CACHE.get(key)
    if not hit:
        return None
    ts, payload = hit
    if time.time() - ts > _PAYLOAD_TTL:
        _PAYLOAD_CACHE.pop(key, None)
        return None
    _PAYLOAD_CACHE.move_to_end(key)
    return payload


def payload_cache_put(key: str, payload):
    _PAYLOAD_CACHE[key] = (time.time(), payload)
    _PAYLOAD_CACHE.move_to_end(key)
    while len(_PAYLOAD_CACHE) > _PAYLOAD_CACHE_MAX:
        _PAYLOAD_CACHE.popitem(last=False)
    return payload


def session_is_provisional(session) -> bool:
    """True while a session may still gain data (running or just finished)."""
    try:
        sdate = getattr(session, "date", None)
        if sdate is None or pd.isna(sdate):
            return False
        return pd.Timestamp(sdate) > pd.Timestamp.now() - pd.Timedelta(hours=6)
    except Exception:  # noqa: BLE001
        return False


def event_meta(session, year, rnd, code) -> dict:
    """Context header data: event name, circuit, date, session label."""
    ev = getattr(session, "event", None)
    meta = {
        "year": year, "round": rnd, "session": str(code).upper(),
        "sessionName": SESSION_LABELS.get(str(code).upper(), getattr(session, "name", code)),
        "sessionLabel": SESSION_DISPLAY.get(str(code).upper(), getattr(session, "name", code)),
        "kind": session_kind(code),
        "event": None, "location": None, "country": None, "date": None,
        "dataSource": "OpenF1" if getattr(session, "_rlo_openf1", False) else "F1 live timing",
    }
    if ev is not None:
        try:
            meta["event"] = ev.get("EventName")
            meta["location"] = ev.get("Location")
            meta["country"] = ev.get("Country")
        except Exception:  # noqa: BLE001
            pass
    try:
        sdate = getattr(session, "date", None)
        if sdate is not None and pd.notna(sdate):
            meta["date"] = pd.Timestamp(sdate).isoformat()
    except Exception:  # noqa: BLE001
        pass
    return meta
