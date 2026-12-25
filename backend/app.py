"""RLO·TELEMETRY — Flask backend powered by FastF1.

Serves the JSON API the frontend uses to explore real Formula 1 data.

Two families of endpoints live here:

* ``/api/v2/*`` (see ``api_v2.py``) — the session-analysis API the redesigned UI
  runs on. One session load feeds many analyses, and each payload is complete
  enough that filtering and sorting stay on the client.
* ``/api/*`` — the season-wide endpoints (standings, championship, head to head,
  development) plus the race and strategy endpoints.

Shared plumbing (session cache, JSON conversion, colours, error copy) lives in
``core.py``; every metric definition lives in ``metrics.py``.

Run:  python backend/app.py   (or use the start scripts in the project root)
"""

from __future__ import annotations

import gzip
import datetime as _dt
import hashlib
import re
import logging
import os
import sys
import threading
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

import fastf1
import fastf1.exceptions
import fastf1.plotting
import numpy as np
import pandas as pd
from flask import Flask, jsonify, request, send_from_directory
from flask_cors import CORS

from api_v2 import bp as api_v2_bp
from metrics import corner_braking, lap_frame, peak_sustained_deceleration
from race_status import CLASSIFIED as RESULT_CLASSIFIED
from race_status import RETIRED as RESULT_RETIRED
from race_status import classify as classify_result
import season_calendar
from season_calendar import season_schedule
from strategy_model import (
    STRATEGY_MODEL, fit_pace_model, pit_loss_model, strategy_dataset,
)
from strategy_rules import (
    STRATEGY_RULES, observed_plan, support_model, tyre_rule, validate_plan,
)
from core import (
    CACHE_DIR,
    COMPOUND_COLORS,
    FRONTEND_DIR,
    SESSION_CODES,
    SESSION_LABELS,
    TEAM_COLORS,
)
from core import api_error as _api_error
from core import clean as _clean
from core import compound_color as _compound_color
from core import laps_unavailable_error as _laps_unavailable_error
from core import load_session as _load_session
from core import log
from core import team_color as _team_color
from core import td_to_seconds as _td_to_seconds
from core import td_to_str as _td_to_str

logging.basicConfig(level=logging.INFO, format="%(asctime)s  %(levelname)-7s %(message)s")

app = Flask(__name__, static_folder=None)
CORS(app)
app.register_blueprint(api_v2_bp)



def _quali_times_from_laps(session):
    """Best lap per driver per qualifying segment, derived from lap data.

    Returns {abbr: {"q1": Timedelta|None, "q2": ..., "q3": ...}}. Empty dict if
    the session isn't a qualifying or the laps can't be split into segments.
    """
    out = {}
    try:
        laps = session.laps
        if laps is None or laps.empty:
            return out
        segments = laps.split_qualifying_sessions()
    except Exception:  # noqa: BLE001 — not a quali session / no session-status data
        return out
    for i, seg in enumerate(segments[:3]):
        if seg is None or len(seg) == 0:
            continue
        key = f"q{i + 1}"
        for abbr, grp in seg.groupby("Driver"):
            best = grp["LapTime"].min()
            if pd.notna(best):
                out.setdefault(abbr, {})[key] = best
    return out


# --------------------------------------------------------------------------- #
# Static frontend
# --------------------------------------------------------------------------- #
def _revalidate(resp):
    """Force the browser to re-check the file on every load.

    Flask's default is max-age=14400 (4 h). With HTML and JS cached that long, a
    deploy can leave a visitor running new markup against stale scripts (or vice
    versa) — which breaks the page until they hard-refresh. "no-cache" still
    caches, it just revalidates, so unchanged files cost a tiny 304.
    """
    resp.headers["Cache-Control"] = "no-cache, must-revalidate"
    return resp


def _asset_version() -> str:
    """Short hash of the frontend assets, used to bust caches on every deploy."""
    h = hashlib.md5()
    for path in sorted(FRONTEND_DIR.rglob("*")):
        if path.suffix in (".js", ".css") and path.is_file():
            try:
                h.update(path.name.encode())
                h.update(str(path.stat().st_mtime_ns).encode())
            except OSError:
                pass
    return h.hexdigest()[:8]


@app.route("/")
def index():
    # Serve index.html with versioned asset URLs. A Cache-Control header alone
    # isn't enough — the platform CDN in front of the Space may still cache the
    # old file — but a changed URL can never hit a stale entry.
    try:
        html = (FRONTEND_DIR / "index.html").read_text(encoding="utf-8")
    except OSError:
        return _revalidate(send_from_directory(FRONTEND_DIR, "index.html"))
    # Version the entry points so a deploy can never be served half-old. The
    # ES modules they pull in are covered by the no-cache header below, which
    # makes the browser revalidate each one (a cheap 304 when unchanged).
    # Serve the whole asset tree from a per-deploy path prefix.
    #
    # A Cache-Control header is not enough on its own: the CDN in front of the
    # custom domain rewrites the origin's "no-cache" into its own browser TTL,
    # so a visitor can hold stale modules for hours after a deploy and end up
    # running new markup against old code. A changed URL cannot hit a stale
    # entry, and because ES module imports resolve relatively, versioning the
    # entry point moves the entire graph with it — no build step needed.
    v = _asset_version()
    # Every local stylesheet the page links, not a hand-kept list: a sheet left
    # off this rewrite keeps its unversioned URL and can be served stale against
    # new markup after a deploy, which is the exact failure the prefix prevents.
    for asset in re.findall(r'href="((?:css|js)/[^"]+)"', html):
        html = html.replace(f'href="{asset}"', f'href="/v/{v}/{asset}"')
    html = html.replace('src="js/main.js"', f'src="/v/{v}/js/main.js"')
    return _revalidate(app.response_class(html, mimetype="text/html"))


@app.route("/v/<ver>/<path:filename>")
def versioned_files(ver, filename):
    """Assets under a per-deploy prefix.

    The prefix already guarantees freshness, so these can be cached hard and
    for a long time — a new deploy simply asks for different URLs.
    """
    resp = send_from_directory(FRONTEND_DIR, filename)
    resp.headers["Cache-Control"] = "public, max-age=31536000, immutable"
    return resp


@app.route("/<path:filename>")
def static_files(filename):
    resp = send_from_directory(FRONTEND_DIR, filename)
    # Images/fonts can stay cached; code and markup must always be current.
    return _revalidate(resp) if filename.endswith((".html", ".js", ".css")) else resp


# --------------------------------------------------------------------------- #
# API
# --------------------------------------------------------------------------- #
@app.route("/api/health")
def health():
    return jsonify({"ok": True, "fastf1": fastf1.__version__})


@app.route("/api/seasons")
def seasons():
    """List selectable seasons. FastF1 has rich data from 2018 onward.

    The next season joins the list as soon as its calendar is out, but it is not
    the one the app opens with: ``default`` is the newest season with a session
    already run.
    """
    current = _dt.date.today().year
    years = list(range(current, 2017, -1))
    if season_calendar.next_season_known(current):
        years.insert(0, current + 1)
        # Three sources are asked for a season this new, which takes a few
        # seconds. Start now, while the visitor is still looking at this one.
        season_calendar.warm(current + 1)
    default = current if season_calendar.season_started(current) else current - 1
    return jsonify({"seasons": years, "current": current, "default": default})


@app.route("/api/schedule")
def schedule():
    year = request.args.get("year", type=int)
    if not year:
        return _api_error("The ?year parameter is missing")
    try:
        source, sched = season_calendar.schedule_with_source(year)
        if sched is None:
            return _api_error(f"The {year} calendar has not been published yet.", 404)
    except Exception as exc:  # noqa: BLE001
        log.exception("schedule failed")
        return _api_error(f"The {year} calendar could not be loaded: {exc}", 502)

    events = []
    for _, ev in sched.iterrows():
        # Which sessions exist for this event (Session1..Session5).
        sessions, times = [], []
        for i in range(1, 6):
            name = ev.get(f"Session{i}")
            if isinstance(name, str) and name.strip() and name != "None":
                sessions.append(name)
                start = ev.get(f"Session{i}DateUtc")
                times.append({"name": name, "startUtc":
                              f"{pd.Timestamp(start).isoformat()}Z" if pd.notna(start) else None})
        events.append(
            {
                "round": int(ev["RoundNumber"]),
                "name": ev["EventName"],
                "country": ev["Country"],
                "location": ev["Location"],
                "format": ev.get("EventFormat"),
                "date": _clean(ev.get("EventDate")),
                "sessions": sessions,
                "sessionTimes": times,
            }
        )
    events = [e for e in events if e["round"] > 0]
    return jsonify({"year": year, "events": events, "source": source})


@app.route("/api/session")
def session_results():
    """Classification / results for one session."""
    year = request.args.get("year", type=int)
    rnd = request.args.get("round", type=int)
    code = request.args.get("session", default="R")
    if not (year and rnd):
        return _api_error("The ?year and ?round parameters are missing")

    try:
        session = _load_session(year, rnd, code, laps=True, telemetry=False)
    except Exception as exc:  # noqa: BLE001
        log.exception("session load failed")
        return _api_error(f"The session could not be loaded: {exc}", 502)

    results = []
    res = session.results
    if res is not None and not res.empty:
        for _, row in res.iterrows():
            results.append(
                {
                    "position": _clean(row.get("Position")),
                    "number": _clean(row.get("DriverNumber")),
                    "abbreviation": row.get("Abbreviation"),
                    "driver": f"{row.get('FirstName', '')} {row.get('LastName', '')}".strip(),
                    "team": row.get("TeamName"),
                    "teamColor": ("#" + row["TeamColor"]) if isinstance(row.get("TeamColor"), str) and row["TeamColor"] else None,
                    "grid": _clean(row.get("GridPosition")),
                    "status": row.get("Status"),
                    "points": _clean(row.get("Points")),
                    "time": _clean(row.get("Time")),
                    "q1": _clean(row.get("Q1")),
                    "q2": _clean(row.get("Q2")),
                    "q3": _clean(row.get("Q3")),
                }
            )

    # Practice sessions have no official classification (no grid, race time or
    # points) — build one from lap data: best lap, gap to the fastest, laps done.
    if results and str(code).upper().startswith("FP"):
        laps_df = session.laps
        if laps_df is not None and not laps_df.empty:
            best, counts = {}, {}
            for abbr, grp in laps_df.groupby("Driver"):
                counts[abbr] = int(len(grp))
                t = grp["LapTime"].min()
                if pd.notna(t):
                    best[abbr] = t
            overall = min(best.values()) if best else None
            for r in results:
                t = best.get(r["abbreviation"])
                r["best"] = _td_to_str(t)
                r["gap"] = f"+{(t - overall).total_seconds():.3f}" if t is not None and overall is not None and t > overall else None
                r["laps"] = counts.get(r["abbreviation"], 0)
                r["_s"] = t.total_seconds() if t is not None else 9e9
            results.sort(key=lambda r: r["_s"])
            for i, r in enumerate(results):
                r["position"] = (i + 1) if r.pop("_s") < 9e9 else None

    # Fallback for freshly-run qualifying sessions: the official classification
    # (Q1/Q2/Q3 times + positions) can lag behind by hours. If every Q time is
    # missing but lap data IS loaded, derive each driver's best per segment from
    # the laps and order the table like a real quali classification.
    if results and not any(r["q1"] or r["q2"] or r["q3"] for r in results):
        derived = _quali_times_from_laps(session)
        if derived:
            for r in results:
                d = derived.get(r["abbreviation"]) or {}
                for k in ("q1", "q2", "q3"):
                    r[k] = r[k] or _td_to_str(d.get(k))
                r["_sort"] = (
                    0 if d.get("q3") is not None else (1 if d.get("q2") is not None else (2 if d.get("q1") is not None else 3)),
                    _td_to_seconds(d.get("q3") if d.get("q3") is not None else (d.get("q2") if d.get("q2") is not None else d.get("q1"))) or 9e9,
                )
            if all(r["position"] is None for r in results):
                results.sort(key=lambda r: r["_sort"])
                for i, r in enumerate(results):
                    r["position"] = i + 1
            for r in results:
                r.pop("_sort", None)

    return jsonify(
        {
            "year": year,
            "round": rnd,
            "session": code,
            "sessionName": getattr(session, "name", code),
            "event": session.event["EventName"],
            "results": results,
        }
    )


@app.route("/api/laps")
def laps():
    """All lap times for a session, grouped by driver (for the lap-time chart)."""
    year = request.args.get("year", type=int)
    rnd = request.args.get("round", type=int)
    code = request.args.get("session", default="R")
    if not (year and rnd):
        return _api_error("The ?year and ?round parameters are missing")

    session = None
    try:
        session = _load_session(year, rnd, code, laps=True, telemetry=False)
        laps_df = session.laps
    except fastf1.exceptions.DataNotLoadedError:
        return _laps_unavailable_error(session)
    except Exception as exc:  # noqa: BLE001
        return _api_error(f"The session could not be loaded: {exc}", 502)

    # Finishing/classification order, so the UI's "Top N" means the top N drivers.
    finish_pos = {}
    if session.results is not None and not session.results.empty:
        for _, r in session.results.iterrows():
            p = r.get("Position")
            if pd.notna(p):
                finish_pos[r.get("Abbreviation")] = int(p)

    drivers = []
    if laps_df is not None and not laps_df.empty:
        for abbr, grp in laps_df.groupby("Driver"):
            grp = grp.sort_values("LapNumber")
            color = None
            try:
                color = fastf1.plotting.get_driver_color(abbr, session=session)
            except Exception:  # noqa: BLE001
                color = None
            points = []
            for _, lap in grp.iterrows():
                secs = _td_to_seconds(lap.get("LapTime"))
                if secs is None:
                    continue
                is_pit = bool(pd.notna(lap.get("PitInTime")) or pd.notna(lap.get("PitOutTime")))
                accurate = bool(lap.get("IsAccurate")) if "IsAccurate" in lap else None
                points.append(
                    {
                        "lap": _clean(lap.get("LapNumber")),
                        "seconds": secs,
                        "time": _td_to_str(lap.get("LapTime")),
                        "compound": lap.get("Compound"),
                        "pit": is_pit,
                        "accurate": accurate,
                    }
                )
            if points:
                fastest = min(points, key=lambda p: p["seconds"])
                # Representative pace = median of "clean" laps (accurate, non-pit),
                # so the chart can sensibly auto-scale past pit/SC outliers.
                clean = [p["seconds"] for p in points if p.get("accurate") and not p["pit"]]
                if not clean:
                    clean = [p["seconds"] for p in points if not p["pit"]] or [fastest["seconds"]]
                clean.sort()
                median = clean[len(clean) // 2]
                drivers.append(
                    {
                        "driver": abbr,
                        "team": grp.iloc[0].get("Team"),
                        "color": color,
                        "laps": points,
                        "fastest": fastest,
                        "median": round(median, 3),
                        "position": finish_pos.get(abbr),
                    }
                )

    fastest_overall = min((d["fastest"]["seconds"] for d in drivers), default=None)
    # Order by finishing position (Top N = top finishers); unclassified drivers last.
    drivers.sort(key=lambda d: (d["position"] is None, d["position"] if d["position"] is not None else 999, d["fastest"]["seconds"]))
    return jsonify({
        "year": year, "round": rnd, "session": code,
        "drivers": drivers, "fastestOverall": fastest_overall,
        "trackStatus": _track_status_flags(laps_df),
    })


def _track_status_flags(laps_df):
    """Per-lap SC/VSC/red-flag flags aggregated across all drivers' laps."""
    out = []
    if laps_df is None or laps_df.empty or "TrackStatus" not in laps_df:
        return out
    for lapno, grp in laps_df.groupby("LapNumber"):
        if pd.isna(lapno):
            continue
        joined = "".join(str(s) for s in grp["TrackStatus"].dropna())
        out.append({
            "lap": int(lapno),
            "sc": "4" in joined,
            "vsc": "6" in joined or "7" in joined,
            "red": "5" in joined,
        })
    out.sort(key=lambda t: t["lap"])
    return out


def _smooth(x, w):
    """Centred moving average (length-preserving, edge-padded)."""
    x = np.asarray(x, dtype=float)
    if len(x) < w or w < 2:
        return x
    pad = w // 2
    return np.convolve(np.pad(x, pad, mode="edge"), np.ones(w) / w, mode="valid")[:len(x)]


def _fastest_lap_channels(lap):
    """Full-resolution channels for a lap, incl. derived accel & power phase.

    Position (X/Y) is noisy and gets differentiated twice for lateral G, so the
    trace is smoothed before AND after — otherwise the noise spikes dominate
    and produce impossible values (real F1 peaks at ~5-5.5 g).
    """
    tel = lap.get_telemetry()
    if tel is None or tel.empty:
        return None
    dist = tel["Distance"].to_numpy(dtype=float)
    t = tel["Time"].dt.total_seconds().to_numpy(dtype=float)
    speed = tel["Speed"].to_numpy(dtype=float)
    v = speed / 3.6  # m/s
    throttle = tel["Throttle"].to_numpy(dtype=float)
    brake = tel["Brake"].to_numpy(dtype=float)
    rpm = tel["RPM"].to_numpy(dtype=float)
    gear = tel["nGear"].to_numpy(dtype=float)
    drs = tel["DRS"].to_numpy(dtype=float)
    # Longitudinal acceleration (g) from speed vs time. Speed is a clean channel
    # (single differentiation), so only a light 3-sample smooth — any more and
    # the short braking peaks (~4-5 g real) get flattened.
    a_long = np.gradient(v, t, edge_order=1) / 9.81
    a_long = np.clip(_smooth(a_long, 3), -6, 6)
    # Lateral acceleration (g) from path curvature (heading change per metre).
    xs = _smooth(tel["X"].to_numpy(dtype=float), 7)
    ys = _smooth(tel["Y"].to_numpy(dtype=float), 7)
    heading = np.unwrap(np.arctan2(np.gradient(ys), np.gradient(xs)))
    curvature = np.gradient(heading) / np.where(np.gradient(dist) == 0, np.nan, np.gradient(dist))
    a_lat = np.nan_to_num(v ** 2 * curvature / 9.81)
    a_lat = np.clip(_smooth(a_lat, 7), -6, 6)
    return {
        "dist": dist, "t": t, "speed": speed, "throttle": throttle, "brake": brake,
        "rpm": rpm, "gear": gear, "drs": drs, "aLong": a_long, "aLat": a_lat,
    }


def _parse_driver_laps(wanted):
    """Parse a ?drivers value into [(abbr, lap_number_or_None), ...].

    Each item is 'ABBR' (fastest lap) or 'ABBR:N' (lap number N). An empty or
    zero lap number falls back to the fastest lap.
    """
    out = []
    for item in wanted.split(","):
        abbr, _, lap = item.strip().partition(":")
        abbr = abbr.strip().upper()
        if not abbr:
            continue
        try:
            n = int(lap)
        except (TypeError, ValueError):
            n = 0
        out.append((abbr, n if n > 0 else None))
    return out


def _pick_driver_lap(d_laps, lapnum):
    """Return the requested lap for a driver's Laps, or the fastest if lapnum is None."""
    if lapnum:
        sub = d_laps[d_laps["LapNumber"] == lapnum]
        if sub is not None and not sub.empty:
            return sub.iloc[0]
    return d_laps.pick_fastest()


def _parse_extra_laps(extra):
    """Parse ?extra=YEAR:ROUND:SESSION:ABBR[:LAP],... — laps from OTHER sessions
    (e.g. another year of the same GP) to overlay on a telemetry comparison."""
    out = []
    for spec in extra.split(","):
        parts = [p.strip() for p in spec.strip().split(":")]
        if len(parts) < 4 or not parts[3]:
            continue
        try:
            year, rnd = int(parts[0]), int(parts[1])
            lap = int(parts[4]) if len(parts) > 4 and parts[4] else None
        except ValueError:
            continue
        out.append((year, rnd, parts[2].upper(), parts[3].upper(), lap if lap and lap > 0 else None))
    return out


def _telemetry_entry(session, abbr, lapnum, tag=None):
    """Channels + metadata for one driver's lap. None if data is unavailable."""
    d_laps = session.laps.pick_drivers(abbr)
    if d_laps is None or d_laps.empty:
        return None
    lap = _pick_driver_lap(d_laps, lapnum)
    ch = _fastest_lap_channels(lap)
    if ch is None or len(ch["dist"]) < 5:
        return None
    color = None
    try:
        color = fastf1.plotting.get_driver_color(abbr, session=session)
    except Exception:  # noqa: BLE001
        pass
    lt = lap.get("LapTime")
    return {
        "abbr": abbr, "color": color, "lapTime": _td_to_str(lt),
        "lapSeconds": float(lt.total_seconds()) if pd.notna(lt) else 9e9,
        "compound": lap.get("Compound"), "lapNumber": _clean(lap.get("LapNumber")),
        "tag": tag, "ch": ch,
    }


@app.route("/api/telemetry")
def telemetry():
    """Multi-driver fastest-lap telemetry on a shared distance grid.

    ?drivers=VER,LEC,HAM  -> overlay any number of drivers (default top 2).
    Channels: speed, throttle, brake, rpm, gear, longitudinal & lateral accel,
    DRS, power phase, and time delta to the fastest of the selected laps.
    Battery state-of-charge is NOT provided by FastF1's data, so it is omitted.
    """
    year = request.args.get("year", type=int)
    rnd = request.args.get("round", type=int)
    code = request.args.get("session", default="R")
    wanted = request.args.get("drivers", default="")
    extra = request.args.get("extra", default="")
    if not (year and rnd):
        return _api_error("The ?year and ?round parameters are missing")

    session = None
    try:
        session = _load_session(year, rnd, code, laps=True, telemetry=True)
        laps_df = session.laps
    except fastf1.exceptions.DataNotLoadedError:
        return _laps_unavailable_error(session)
    except Exception as exc:  # noqa: BLE001
        return _api_error(f"The session could not be loaded: {exc}", 502)

    if laps_df is None or laps_df.empty:
        return _api_error("No lap data for this session", 404)

    driver_laps = _parse_driver_laps(wanted)
    if not driver_laps and not extra:
        fastest = laps_df.dropna(subset=["LapTime"]).sort_values("LapTime").drop_duplicates("Driver")
        driver_laps = [(d, None) for d in fastest["Driver"].head(2)]

    raw = []
    for abbr, lapnum in driver_laps:
        try:
            entry = _telemetry_entry(session, abbr, lapnum)
        except Exception as exc:  # noqa: BLE001
            log.warning("telemetry failed for %s: %s", abbr, exc)
            continue
        if entry:
            raw.append(entry)

    # Extra laps from OTHER sessions (e.g. the same GP in a different year).
    # The normalized-distance grid makes them directly comparable even when the
    # measured lap length differs between seasons.
    for e_year, e_rnd, e_code, e_abbr, e_lap in _parse_extra_laps(extra):
        try:
            e_session = _load_session(e_year, e_rnd, e_code, laps=True, telemetry=True)
            entry = _telemetry_entry(e_session, e_abbr, e_lap, tag=f"{e_year} {e_code}")
        except Exception as exc:  # noqa: BLE001
            log.warning("extra telemetry failed for %s %s %s %s: %s", e_year, e_rnd, e_code, e_abbr, exc)
            continue
        if entry:
            raw.append(entry)

    if not raw:
        return _api_error("Telemetry could not be generated for the requested drivers", 404)

    # Shared grid = FRACTION of lap (0..1), not absolute metres. Each car's
    # measured lap distance differs (different line, sensor drift), so comparing
    # at absolute distance skews the delta — at the finish it must equal the
    # real lap-time difference, which only holds on a normalized grid. The
    # x-axis shown to the user is the reference lap's metres over the FULL lap.
    ref = min(raw, key=lambda r: r["lapSeconds"])
    frac = np.linspace(0.0, 1.0, 500)
    grid = frac * ref["ch"]["dist"][-1]
    ref_time = np.interp(frac, ref["ch"]["dist"] / ref["ch"]["dist"][-1], ref["ch"]["t"])

    drivers = []
    for r in raw:
        c = r["ch"]
        d = c["dist"] / c["dist"][-1]  # this lap's normalized distance
        g_speed = np.interp(frac, d, c["speed"])
        g_thr = np.interp(frac, d, c["throttle"])
        g_brk = np.interp(frac, d, c["brake"]) > 0.5
        g_gear = np.round(np.interp(frac, d, c["gear"])).astype(int)
        g_rpm = np.interp(frac, d, c["rpm"])
        g_along = np.interp(frac, d, c["aLong"])
        g_alat = np.interp(frac, d, c["aLat"])
        g_drs = (np.interp(frac, d, c["drs"]) >= 10)
        g_delta = np.interp(frac, d, c["t"]) - ref_time
        # Power phase: 0 brake, 1 coast, 2 partial throttle, 3 full throttle.
        phase = np.where(g_brk, 0, np.where(g_thr >= 95, 3, np.where(g_thr <= 3, 1, 2)))
        drivers.append({
            "driver": r["abbr"], "color": r["color"], "lapTime": r["lapTime"], "compound": r["compound"],
            "lapNumber": r["lapNumber"], "tag": r.get("tag"),
            "speed": [round(float(x), 1) for x in g_speed],
            "throttle": [round(float(x), 1) for x in g_thr],
            "brake": [int(x) for x in g_brk],
            "rpm": [int(x) for x in g_rpm],
            "gear": [int(x) for x in g_gear],
            "aLong": [round(float(x), 2) for x in g_along],
            "aLat": [round(float(x), 2) for x in g_alat],
            "drs": [int(x) for x in g_drs],
            "delta": [round(float(x), 3) for x in g_delta],
            "phase": [int(x) for x in phase],
        })

    # Corner markers (distance along the lap) so the charts can show where each
    # turn is. Distance is in metres, same axis as the telemetry distance grid.
    corners = []
    try:
        ci = session.get_circuit_info()
        for _, c in ci.corners.iterrows():
            corners.append({
                "distance": round(float(c["Distance"]), 1),
                "label": f"{int(c['Number'])}{c['Letter'] or ''}",
            })
    except Exception:  # noqa: BLE001
        pass

    return jsonify({
        "year": year, "round": rnd, "session": code,
        "distance": [round(float(x), 1) for x in grid],
        "refTime": [round(float(x), 3) for x in ref_time],  # ref lap time at each grid point (for playback)
        "reference": ref["abbr"] + (f" ({ref['tag']})" if ref.get("tag") else ""), "batterySoC": False, "drivers": drivers,
        "corners": corners,
    })


@app.route("/api/standings")
def standings():
    """Driver & constructor championship standings for a season (via Ergast)."""
    year = request.args.get("year", type=int)
    if not year:
        return _api_error("The ?year parameter is missing")
    try:
        from fastf1.ergast import Ergast

        ergast = Ergast()
        drv = ergast.get_driver_standings(season=year)
        con = ergast.get_constructor_standings(season=year)
    except Exception as exc:  # noqa: BLE001
        log.exception("standings failed")
        return _api_error(f"The standings could not be loaded: {exc}", 502)

    def _frame(result):
        if not result.content:
            return []
        df = result.content[0]
        rows = []
        for _, r in df.iterrows():
            name = r.get("constructorName")
            if name is None:
                name = f"{r.get('givenName', '')} {r.get('familyName', '')}".strip()
            rows.append(
                {
                    "position": _clean(r.get("position")),
                    "name": name,
                    "team": r.get("constructorNames", [None])[0]
                    if isinstance(r.get("constructorNames"), list)
                    else r.get("constructorName"),
                    "points": _clean(r.get("points")),
                    "wins": _clean(r.get("wins")),
                }
            )
        return rows

    return jsonify(
        {
            "year": year,
            "drivers": _frame(drv),
            "constructors": _frame(con),
        }
    )




@app.route("/api/stints")
def stints():
    """Tyre strategy / stint timeline per driver."""
    year = request.args.get("year", type=int)
    rnd = request.args.get("round", type=int)
    code = request.args.get("session", default="R")
    if not (year and rnd):
        return _api_error("The ?year and ?round parameters are missing")

    session = None
    try:
        session = _load_session(year, rnd, code, laps=True, telemetry=False)
        laps_df = session.laps
    except fastf1.exceptions.DataNotLoadedError:
        return _laps_unavailable_error(session)
    except Exception as exc:  # noqa: BLE001
        return _api_error(f"The session could not be loaded: {exc}", 502)

    # Order drivers by finishing position when we have results.
    order = None
    if session.results is not None and not session.results.empty:
        order = list(session.results["Abbreviation"])

    drivers = []
    for abbr, grp in laps_df.groupby("Driver"):
        stint_rows = []
        for stint_no, st in grp.groupby("Stint"):
            compound = st["Compound"].iloc[0] if not st.empty else None
            stint_rows.append(
                {
                    "stint": _clean(stint_no),
                    "compound": compound,
                    "color": _compound_color(compound, session),
                    "startLap": _clean(st["LapNumber"].min()),
                    "endLap": _clean(st["LapNumber"].max()),
                    "laps": int(len(st)),
                }
            )
        stint_rows.sort(key=lambda s: (s["startLap"] or 0))
        if stint_rows:
            color = None
            try:
                color = fastf1.plotting.get_driver_color(abbr, session=session)
            except Exception:  # noqa: BLE001
                pass
            drivers.append({
                "driver": abbr, "color": color,
                "team": grp.iloc[0].get("Team"), "stints": stint_rows,
            })

    if order:
        rank = {a: i for i, a in enumerate(order)}
        drivers.sort(key=lambda d: rank.get(d["driver"], 999))

    return jsonify({"year": year, "round": rnd, "session": code, "drivers": drivers})


@app.route("/api/sectors")
def sectors():
    """Best sector times & top speeds per driver, plus the session's ideal lap."""
    year = request.args.get("year", type=int)
    rnd = request.args.get("round", type=int)
    code = request.args.get("session", default="R")
    if not (year and rnd):
        return _api_error("The ?year and ?round parameters are missing")

    session = None
    try:
        session = _load_session(year, rnd, code, laps=True, telemetry=False)
        laps_df = session.laps
    except fastf1.exceptions.DataNotLoadedError:
        return _laps_unavailable_error(session)
    except Exception as exc:  # noqa: BLE001
        return _api_error(f"The session could not be loaded: {exc}", 502)

    rows = []
    for abbr, grp in laps_df.groupby("Driver"):
        team = grp.iloc[0].get("Team")
        color = None
        try:
            color = fastf1.plotting.get_driver_color(abbr, session=session)
        except Exception:  # noqa: BLE001
            pass
        s1 = grp["Sector1Time"].min()
        s2 = grp["Sector2Time"].min()
        s3 = grp["Sector3Time"].min()
        best = grp["LapTime"].min()
        topspeed = grp["SpeedST"].max() if "SpeedST" in grp else None
        rows.append(
            {
                "driver": abbr, "team": team, "color": color,
                "s1": _td_to_seconds(s1), "s2": _td_to_seconds(s2), "s3": _td_to_seconds(s3),
                "best": _td_to_seconds(best),
                "topSpeed": _clean(topspeed) if topspeed is not None and not pd.isna(topspeed) else None,
            }
        )

    rows = [r for r in rows if r["best"] is not None]
    rows.sort(key=lambda r: r["best"])

    def _bestof(key):
        vals = [r[key] for r in rows if r[key] is not None]
        return min(vals) if vals else None

    ideal = {
        "s1": _bestof("s1"), "s2": _bestof("s2"), "s3": _bestof("s3"),
    }
    if all(ideal.values()):
        ideal["lap"] = round(ideal["s1"] + ideal["s2"] + ideal["s3"], 3)
    return jsonify({"year": year, "round": rnd, "session": code, "drivers": rows, "ideal": ideal})


@app.route("/api/weather")
def weather():
    """Weather time-series for the session."""
    year = request.args.get("year", type=int)
    rnd = request.args.get("round", type=int)
    code = request.args.get("session", default="R")
    if not (year and rnd):
        return _api_error("The ?year and ?round parameters are missing")

    session = None
    try:
        session = _load_session(year, rnd, code, laps=False, telemetry=False, weather=True)
        wx = session.weather_data
    except fastf1.exceptions.DataNotLoadedError:
        return _laps_unavailable_error(session)
    except Exception as exc:  # noqa: BLE001
        return _api_error(f"The weather could not be loaded: {exc}", 502)

    if wx is None or wx.empty:
        return _api_error("No weather data for this session", 404)

    minutes = [round(t.total_seconds() / 60, 2) for t in wx["Time"]]
    raining = bool(wx["Rainfall"].any())
    return jsonify({
        "year": year, "round": rnd, "session": code,
        "minutes": minutes,
        "airTemp": [_clean(x) for x in wx["AirTemp"]],
        "trackTemp": [_clean(x) for x in wx["TrackTemp"]],
        "humidity": [_clean(x) for x in wx["Humidity"]],
        "windSpeed": [_clean(x) for x in wx["WindSpeed"]],
        "rainfall": [int(bool(x)) for x in wx["Rainfall"]],
        "raining": raining,
        "summary": {
            "airTemp": _clean(wx["AirTemp"].mean()),
            "trackTemp": _clean(wx["TrackTemp"].mean()),
            "humidity": _clean(wx["Humidity"].mean()),
            "windSpeed": _clean(wx["WindSpeed"].max()),
        },
    })


@app.route("/api/trackmap")
def trackmap():
    """X/Y outline of one driver's fastest lap, coloured by speed, + corners."""
    year = request.args.get("year", type=int)
    rnd = request.args.get("round", type=int)
    code = request.args.get("session", default="R")
    driver = request.args.get("driver", default="").strip().upper()
    if not (year and rnd):
        return _api_error("The ?year and ?round parameters are missing")

    session = None
    try:
        session = _load_session(year, rnd, code, laps=True, telemetry=True)
        laps_df = session.laps
    except fastf1.exceptions.DataNotLoadedError:
        return _laps_unavailable_error(session)
    except Exception as exc:  # noqa: BLE001
        return _api_error(f"The session could not be loaded: {exc}", 502)

    if laps_df is None or laps_df.empty:
        return _api_error("No lap data for this session", 404)

    try:
        if driver:
            lap = laps_df.pick_drivers(driver).pick_fastest()
        else:
            lap = laps_df.pick_fastest()
            driver = lap["Driver"]
        tel = lap.get_telemetry()
    except (KeyError, fastf1.exceptions.DataNotLoadedError):
        # Laps are known but nobody's car data is: the source has none for this session.
        return _api_error("There is no car telemetry for this session, so the circuit map "
                          "cannot be drawn. Lap-time analyses still work.", 404)
    except Exception as exc:  # noqa: BLE001
        return _api_error(f"The circuit map could not be generated: {exc}", 502)

    step = max(1, len(tel) // 600)
    tel = tel.iloc[::step]
    color = None
    try:
        color = fastf1.plotting.get_driver_color(driver, session=session)
    except Exception:  # noqa: BLE001
        pass

    corners = []
    try:
        ci = session.get_circuit_info()
        for _, c in ci.corners.iterrows():
            corners.append({
                "x": float(c["X"]), "y": float(c["Y"]),
                "label": f"{int(c['Number'])}{c['Letter'] or ''}",
            })
    except Exception:  # noqa: BLE001
        pass

    return jsonify({
        "year": year, "round": rnd, "session": code, "driver": driver, "color": color,
        "lapTime": _td_to_str(lap.get("LapTime")),
        "x": [round(float(v), 1) for v in tel["X"]],
        "y": [round(float(v), 1) for v in tel["Y"]],
        "speed": [_clean(v) for v in tel["Speed"]],
        "gear": [_clean(v) for v in tel["nGear"]],
        "corners": corners,
    })


@app.route("/api/positions")
def positions():
    """Position-by-lap for every driver (race / sprint) — the classic spaghetti chart."""
    year = request.args.get("year", type=int)
    rnd = request.args.get("round", type=int)
    code = request.args.get("session", default="R")
    if not (year and rnd):
        return _api_error("The ?year and ?round parameters are missing")

    session = None
    try:
        session = _load_session(year, rnd, code, laps=True, telemetry=False)
        laps_df = session.laps
    except fastf1.exceptions.DataNotLoadedError:
        return _laps_unavailable_error(session)
    except Exception as exc:  # noqa: BLE001
        return _api_error(f"The session could not be loaded: {exc}", 502)

    drivers = []
    for abbr, grp in laps_df.groupby("Driver"):
        grp = grp.sort_values("LapNumber")
        color = None
        try:
            color = fastf1.plotting.get_driver_color(abbr, session=session)
        except Exception:  # noqa: BLE001
            pass
        pts = [
            {"lap": _clean(r["LapNumber"]), "position": _clean(r["Position"])}
            for _, r in grp.iterrows()
            if not pd.isna(r.get("Position"))
        ]
        if pts:
            drivers.append({"driver": abbr, "color": color, "final": pts[-1]["position"], "points": pts})

    drivers.sort(key=lambda d: d["final"] if d["final"] is not None else 99)
    return jsonify({"year": year, "round": rnd, "session": code, "drivers": drivers})


@app.route("/api/degradation")
def degradation():
    """Lap time vs tyre life, grouped by compound — tyre-degradation scatter."""
    year = request.args.get("year", type=int)
    rnd = request.args.get("round", type=int)
    code = request.args.get("session", default="R")
    if not (year and rnd):
        return _api_error("The ?year and ?round parameters are missing")

    session = None
    try:
        session = _load_session(year, rnd, code, laps=True, telemetry=False)
        laps_df = session.laps
    except fastf1.exceptions.DataNotLoadedError:
        return _laps_unavailable_error(session)
    except Exception as exc:  # noqa: BLE001
        return _api_error(f"The session could not be loaded: {exc}", 502)

    # Clean laps only (no in/out laps, no safety car) for a fair degradation view.
    df = laps_df.copy()
    if "IsAccurate" in df:
        df = df[df["IsAccurate"]]
    df = df.dropna(subset=["LapTime", "TyreLife", "Compound"])

    compounds = {}
    drivers = set()
    for compound, grp in df.groupby("Compound"):
        pts = [
            {
                "life": _clean(r["TyreLife"]),
                "seconds": _td_to_seconds(r["LapTime"]),
                "driver": r["Driver"],
            }
            for _, r in grp.iterrows()
        ]
        pts = [p for p in pts if p["seconds"] is not None]
        if pts:
            compounds[compound] = {
                "color": _compound_color(compound, session),
                "points": pts,
            }
            drivers.update(p["driver"] for p in pts)

    # Per-driver colours so the frontend can optionally colour points by driver
    # instead of by compound. Team-mates share a colour (app-wide convention).
    driver_colors = {}
    for abbr in drivers:
        try:
            driver_colors[abbr] = fastf1.plotting.get_driver_color(abbr, session=session)
        except Exception:  # noqa: BLE001
            driver_colors[abbr] = "#888888"

    return jsonify({
        "year": year,
        "round": rnd,
        "session": code,
        "compounds": compounds,
        "drivers": sorted(drivers),
        "driverColors": driver_colors,
    })


# --------------------------------------------------------------------------- #
# Strategy simulator — degradation model + pit loss fitted from real race laps
# --------------------------------------------------------------------------- #
@app.route("/api/stratsim")
def stratsim():
    """Pace model for what-if strategy simulation (race sessions).

    Fits, on canonically cleaned laps demeaned per driver:

        laptime' = offset(compound) + slope(compound) * tyreAge + lambda * lapNumber

    where lambda is a BOUNDED nuisance parameter, profiled over the app's
    physical fuel range rather than fitted free, and never published as a
    result. The maths, the warm-up rule and the negative-slope rule all live in
    strategy_model.py, with the evidence for each written down beside them.

    Also returns each driver's real strategy — including the tyre age each
    stint actually started on — and an uncertainty the frontend uses instead of
    deciding a race by a twentieth of a second.
    """
    year = request.args.get("year", type=int)
    rnd = request.args.get("round", type=int)
    code = request.args.get("session", default="R")
    if not (year and rnd):
        return _api_error("The ?year and ?round parameters are missing")
    if code not in ("R", "S"):
        return _api_error("The strategy simulator only applies to races or sprints")

    session = None
    try:
        session = _load_session(year, rnd, code, laps=True, telemetry=False)
        laps_df = session.laps
    except fastf1.exceptions.DataNotLoadedError:
        return _laps_unavailable_error(session)
    except Exception as exc:  # noqa: BLE001
        return _api_error(f"The session could not be loaded: {exc}", 502)
    if laps_df is None or laps_df.empty:
        return _api_error("No lap data for this session", 404)

    df = lap_frame(session)
    if df.empty:
        return _api_error("No lap data for this session", 404)
    total_laps = int(df["LapNumber"].max())

    data, filtering = strategy_dataset(df, "race")
    model = fit_pace_model(data)
    if model is None:
        return _api_error(
            "There are not enough representative laps to fit the strategy model "
            "for this race.", 404)

    pit = pit_loss_model(df, data)

    compounds = {}
    for name, fit in model["compounds"].items():
        compounds[name] = {
            **fit,
            "color": _compound_color(name, session),
            # Kept for compatibility with the existing client, which reads
            # `points` as "how much evidence is behind this".
            "points": fit["laps"],
        }

    # Real strategies, winner first. Segmentation is unchanged: it agreed with
    # an independent pit-event reconstruction on 309 of 309 driver-races.
    finish = {}
    outcome = {}
    if session.results is not None and not session.results.empty:
        for _, r in session.results.iterrows():
            abbr = r.get("Abbreviation")
            if pd.notna(r.get("Position")):
                finish[abbr] = int(r.get("Position"))
            outcome[abbr] = classify_result(r.get("Status"), r.get("PositionText"))

    strategies = []
    for abbr, grp in df.groupby("Driver"):
        stints = []
        for (_s, comp), g in grp.dropna(subset=["Compound"]).groupby(["Stint", "Compound"]):
            g = g.sort_values("LapNumber")
            # The tyre age this stint really began on — for EVERY stint, not
            # just the first. The Lab used to assume a later stint was a fresh
            # set by definition; 97 of 572 later stints in the cache (17 %)
            # started used, up to age 13.
            start_age = g["tyreAge"].iloc[0] if not g.empty else None
            fresh = g["FreshTyre"].iloc[0] if "FreshTyre" in g and not g.empty else None
            stints.append({
                "compound": comp,
                "startLap": int(g["LapNumber"].min()),
                "endLap": int(g["LapNumber"].max()),
                "laps": int(len(g)),
                "startAge": _clean(start_age),
                # New vs used IS observable; which SETS were available is not.
                "fresh": None if fresh is None or pd.isna(fresh) else bool(fresh),
            })
        stints.sort(key=lambda s: s["startLap"])
        if stints:
            result = outcome.get(abbr, RESULT_CLASSIFIED)
            strategies.append({
                "driver": abbr, "position": finish.get(abbr), "stints": stints,
                # The distance THIS car covered. A lapped car's strategy is a
                # complete strategy over fewer laps, and 90 of 253 classified
                # finishers in the cache were lapped — holding them to the
                # winner's lap count would call every one of them invalid.
                "lastLap": max(s["endLap"] for s in stints),
                "outcome": result,
                "complete": result == RESULT_CLASSIFIED,
            })
    strategies.sort(key=lambda s: (s["position"] is None, s["position"] or 99))

    # What a strategy is allowed to be in this race, in one place: the tyre
    # rule as the regulations write it, and how far each compound's slope has
    # evidence behind it. The client validates against exactly this.
    support = support_model(data, model["compounds"], model["excludedCompounds"])
    rule = tyre_rule(strategies, kind="race" if code == "R" else "sprint")
    rules = {
        "raceLaps": total_laps,
        "tyreRule": rule,
        "compounds": support,
        "extrapolation": {
            "limitLaps": STRATEGY_RULES["extrapolation_limit_laps"],
            "sigmaBands": [list(b) for b in STRATEGY_RULES["extrapolation_sigma"]],
        },
        "tyreSets": {
            # FastF1 carries FreshTyre for every stint in the cache (309 of 309)
            # and it agrees with TyreLife, so new-vs-used is observable. The set
            # INVENTORY is not: there are no set identifiers, no allocation and
            # no record of what practice scrubbed, so none is modelled here.
            "newUsedKnown": True,
            "inventoryKnown": False,
            "note": "Whether a set was new or used and how many laps it started on is "
                    "known, but not which sets the driver had left: public data does "
                    "not publish the tyre inventory.",
        },
    }
    for strategy in strategies:
        check = validate_plan(observed_plan(strategy["stints"]), {
            **rules, "raceLaps": strategy["lastLap"], "complete": strategy["complete"],
        })
        strategy["validation"] = {
            "valid": check["valid"], "priceable": check["priceable"],
            "status": check["status"],
            "errors": check["errors"], "blockers": check["blockers"],
            "warnings": check["warnings"],
        }

    diagnostics = dict(model["diagnostics"])
    diagnostics["filtering"] = filtering
    diagnostics["excludedCompounds"] = model["excludedCompounds"]
    diagnostics["pitLoss"] = pit
    diagnostics["warmupTrimLaps"] = STRATEGY_MODEL["warmup_trim_laps"]
    diagnostics["minStintLapsKept"] = STRATEGY_MODEL["min_stint_laps_kept"]

    return jsonify({
        "year": year, "round": rnd, "session": code,
        "laps": total_laps,
        "pitLoss": pit["seconds"],
        "pitLossSigma": pit["sigma"],
        # The held-out stint error is what a strategy difference is uncertain
        # BY; the client composes the two into a band rather than announcing a
        # winner by a twentieth of a second.
        "stintSigma": diagnostics.get("heldOutRmsePerStint"),
        "verdictSigmas": STRATEGY_MODEL["verdict_sigmas"],
        "compounds": compounds,
        "strategies": strategies,
        "rules": rules,
        "diagnostics": diagnostics,
    })


# --------------------------------------------------------------------------- #
# Pit stops — pit-lane transit per stop + team ranking
# --------------------------------------------------------------------------- #
@app.route("/api/pitstops")
def pitstops():
    year = request.args.get("year", type=int)
    rnd = request.args.get("round", type=int)
    code = request.args.get("session", default="R")
    if not (year and rnd):
        return _api_error("The ?year and ?round parameters are missing")
    session = None
    try:
        session = _load_session(year, rnd, code, laps=True, telemetry=False)
        laps_df = session.laps
    except fastf1.exceptions.DataNotLoadedError:
        return _laps_unavailable_error(session)
    except Exception as exc:  # noqa: BLE001
        return _api_error(f"The session could not be loaded: {exc}", 502)
    if laps_df is None or laps_df.empty:
        return _api_error("No lap data for this session", 404)

    stops = []
    for abbr, grp in laps_df.groupby("Driver"):
        grp = grp.sort_values("LapNumber").reset_index(drop=True)
        team = grp.iloc[0].get("Team")
        color = None
        try:
            color = fastf1.plotting.get_driver_color(abbr, session=session)
        except Exception:  # noqa: BLE001
            pass
        for i in range(len(grp) - 1):
            t_in, t_out = grp.loc[i, "PitInTime"], grp.loc[i + 1, "PitOutTime"]
            if pd.isna(t_in) or pd.isna(t_out):
                continue
            dur = (t_out - t_in).total_seconds()
            if not (5 < dur < 180):
                continue
            stops.append({
                "driver": abbr, "team": team, "color": color,
                "lap": _clean(grp.loc[i, "LapNumber"]),
                "duration": round(dur, 1),
                "fromCompound": grp.loc[i, "Compound"], "toCompound": grp.loc[i + 1, "Compound"],
                "posBefore": _clean(grp.loc[i, "Position"]), "posAfter": _clean(grp.loc[i + 1, "Position"]),
            })
    stops.sort(key=lambda s: s["duration"])
    teams = {}
    for s in stops:
        t = teams.setdefault(s["team"], {"team": s["team"], "color": s["color"], "durs": []})
        t["durs"].append(s["duration"])
    team_rank = sorted(
        ({"team": t["team"], "color": t["color"], "avg": round(sum(t["durs"]) / len(t["durs"]), 1), "best": min(t["durs"]), "stops": len(t["durs"])} for t in teams.values()),
        key=lambda t: t["avg"])
    return jsonify({
        "year": year, "round": rnd, "session": code, "stops": stops, "teams": team_rank,
        # Net time LOST vs staying out (the "~20s" figure people know) — NOT the
        # same thing as pit-lane transit above, which includes the whole lane.
        "netLoss": _pit_loss_estimate(laps_df),
    })


# --------------------------------------------------------------------------- #
# Speed & aero metrics — fastest-lap top/avg speed and throttle phases
# --------------------------------------------------------------------------- #
@app.route("/api/speedmetrics")
def speedmetrics():
    """Per driver, on their fastest lap: top speed, average speed and the share
    of lap time spent braking / lifting / partial / full throttle.

    Correctness notes: the shares are weighted by real elapsed TIME between
    telemetry samples (not by sample count — samples are not equally spaced),
    and average speed = measured lap distance / official lap time.
    """
    year = request.args.get("year", type=int)
    rnd = request.args.get("round", type=int)
    code = request.args.get("session", default="R")
    if not (year and rnd):
        return _api_error("The ?year and ?round parameters are missing")
    session = None
    try:
        session = _load_session(year, rnd, code, laps=True, telemetry=True)
        laps_df = session.laps
    except fastf1.exceptions.DataNotLoadedError:
        return _laps_unavailable_error(session)
    except Exception as exc:  # noqa: BLE001
        return _api_error(f"The session could not be loaded: {exc}", 502)
    if laps_df is None or laps_df.empty:
        return _api_error("No lap data for this session", 404)

    # Corner positions (distance along the lap) for apex-speed extraction.
    corners = []
    try:
        ci = session.get_circuit_info()
        corners = [{"label": f"{int(c['Number'])}{c['Letter'] or ''}", "distance": float(c["Distance"])} for _, c in ci.corners.iterrows()]
    except Exception:  # noqa: BLE001
        pass

    drivers = []
    for abbr, d_laps in laps_df.groupby("Driver"):
        try:
            lap = d_laps.pick_fastest()
            tel = lap.get_telemetry()
        except Exception:  # noqa: BLE001
            continue
        lt = lap.get("LapTime")
        if tel is None or tel.empty or pd.isna(lt) or len(tel) < 10:
            continue
        lap_s = float(lt.total_seconds())
        t = tel["Time"].dt.total_seconds().to_numpy(dtype=float)
        spd = tel["Speed"].to_numpy(dtype=float)
        thr = tel["Throttle"].to_numpy(dtype=float)
        brk = np.asarray(tel["Brake"], dtype=float)
        dist = tel["Distance"].to_numpy(dtype=float)
        dt = np.clip(np.diff(t), 0, None)
        total = float(dt.sum())
        if total <= 0 or lap_s <= 0:
            continue
        b = brk[:-1] > 0.5
        f = (~b) & (thr[:-1] >= 95)
        lift = (~b) & (thr[:-1] <= 3)
        p = ~(b | f | lift)
        pct = lambda m: round(float(dt[m].sum() / total * 100), 1)  # noqa: E731
        # Apex speed: minimum speed within ±80 m of each corner's distance mark.
        corner_speeds = []
        for c in corners:
            m = (dist >= c["distance"] - 80) & (dist <= c["distance"] + 80)
            corner_speeds.append(round(float(np.nanmin(spd[m])), 1) if m.any() else None)
        color = None
        try:
            color = fastf1.plotting.get_driver_color(abbr, session=session)
        except Exception:  # noqa: BLE001
            pass
        drivers.append({
            "driver": abbr, "team": lap.get("Team"), "color": color,
            "lapTime": _td_to_str(lt), "lapSeconds": round(lap_s, 3),
            "topSpeed": round(float(np.nanmax(spd)), 1),
            "avgSpeed": round((dist[-1] - dist[0]) / lap_s * 3.6, 1),
            "pctBrake": pct(b), "pctLift": pct(lift), "pctPartial": pct(p), "pctFull": pct(f),
            "cornerSpeeds": corner_speeds,
        })
    if not drivers:
        return _api_error("Fastest-lap telemetry could not be generated", 404)
    drivers.sort(key=lambda d: d["lapSeconds"])
    # One entry per team = that team's fastest lap (for the map & throttle chart).
    teams = {}
    for d in drivers:
        if d["team"] and d["team"] not in teams:
            teams[d["team"]] = d
    return jsonify({
        "year": year, "round": rnd, "session": code,
        "drivers": drivers,
        "teams": [dict(v, team=k) for k, v in teams.items()],
        "corners": [c["label"] for c in corners],
    })


# --------------------------------------------------------------------------- #
# Track evolution — how the fastest achievable pace drops as grip builds
# --------------------------------------------------------------------------- #
@app.route("/api/track-evolution")
def track_evolution():
    year = request.args.get("year", type=int)
    rnd = request.args.get("round", type=int)
    code = request.args.get("session", default="Q")
    if not (year and rnd):
        return _api_error("The ?year and ?round parameters are missing")
    session = None
    try:
        session = _load_session(year, rnd, code, laps=True, telemetry=False)
        laps_df = session.laps
    except fastf1.exceptions.DataNotLoadedError:
        return _laps_unavailable_error(session)
    except Exception as exc:  # noqa: BLE001
        return _api_error(f"The session could not be loaded: {exc}", 502)
    if laps_df is None or laps_df.empty:
        return _api_error("No lap data for this session", 404)

    df = laps_df.copy()
    df["secs"] = df["LapTime"].dt.total_seconds()
    if "IsAccurate" in df:
        df = df[df["IsAccurate"]]
    df["is_pit"] = df["PitInTime"].notna() | df["PitOutTime"].notna()
    df = df[~df["is_pit"]].dropna(subset=["secs", "LapStartTime"])
    if len(df) < 12:
        return _api_error("There are not enough clean laps for track evolution", 404)
    df["min"] = df["LapStartTime"].dt.total_seconds() / 60
    t0, t1 = float(df["min"].min()), float(df["min"].max())
    n = 12
    edges = np.linspace(t0, t1, n + 1)
    windows = []
    for i in range(n):
        w = df[(df["min"] >= edges[i]) & (df["min"] < edges[i + 1] if i < n - 1 else df["min"] <= edges[i + 1])]
        if w.empty:
            continue
        best = w.loc[w["secs"].idxmin()]
        windows.append({
            "minute": round(float((edges[i] + edges[i + 1]) / 2), 1),
            "seconds": round(float(best["secs"]), 3),
            "driver": best["Driver"], "median": round(float(w["secs"].median()), 3),
        })
    if len(windows) < 3:
        return _api_error("There are not enough clean laps for track evolution", 404)
    first, last = windows[0]["seconds"], min(w["seconds"] for w in windows)
    return jsonify({
        "year": year, "round": rnd, "session": code, "windows": windows,
        "improvementPct": round((first - last) / first * 100, 2),
        "improvementSec": round(first - last, 3),
    })


# --------------------------------------------------------------------------- #
# True pace — race pace with the fuel-burn effect removed
# --------------------------------------------------------------------------- #
@app.route("/api/truepace")
def truepace():
    year = request.args.get("year", type=int)
    rnd = request.args.get("round", type=int)
    code = request.args.get("session", default="R")
    if not (year and rnd):
        return _api_error("The ?year and ?round parameters are missing")
    if code not in ("R", "S"):
        return _api_error("True pace (fuel corrected) only applies to races or sprints")
    session = None
    try:
        session = _load_session(year, rnd, code, laps=True, telemetry=False)
        laps_df = session.laps
    except fastf1.exceptions.DataNotLoadedError:
        return _laps_unavailable_error(session)
    except Exception as exc:  # noqa: BLE001
        return _api_error(f"The session could not be loaded: {exc}", 502)
    if laps_df is None or laps_df.empty:
        return _api_error("No lap data for this session", 404)

    df = laps_df.copy()
    df["secs"] = df["LapTime"].dt.total_seconds()
    df["is_pit"] = df["PitInTime"].notna() | df["PitOutTime"].notna()
    clean = df[(df.get("IsAccurate", True)) & (~df["is_pit"])].dropna(subset=["secs", "LapNumber"])
    total_laps = int(df["LapNumber"].max())
    # Fuel effect ≈ median of the per-driver whole-race lap-time trend (tyre stints
    # reset, so the net slope across a race is dominated by the car getting lighter).
    slopes = []
    for _abbr, g in clean.groupby("Driver"):
        if len(g) >= 8:
            s = _slope(g["LapNumber"].to_numpy(dtype=float), g["secs"].to_numpy(dtype=float))
            if s is not None:
                slopes.append(s)
    fuel_coeff = -float(np.median(slopes)) if slopes else 0.055
    fuel_coeff = min(max(fuel_coeff, 0.02), 0.12)

    rows = []
    for abbr, g in clean.groupby("Driver"):
        # Correct every lap to end-of-race (light) fuel, then a trimmed median
        # rejects traffic/mistake laps.
        corr = (g["secs"] - fuel_coeff * (total_laps - g["LapNumber"])).to_numpy(dtype=float)
        corr.sort()
        if len(corr) < 5:
            continue
        lo, hi = int(len(corr) * 0.1), int(np.ceil(len(corr) * 0.7))
        tp = float(np.median(corr[lo:hi])) if hi > lo else float(np.median(corr))
        color = None
        try:
            color = fastf1.plotting.get_driver_color(abbr, session=session)
        except Exception:  # noqa: BLE001
            pass
        rows.append({"driver": abbr, "team": g.iloc[0].get("Team"), "color": color,
                     "truePace": round(tp, 3), "rawMedian": round(float(g["secs"].median()), 3), "laps": int(len(g))})
    if not rows:
        return _api_error("There are not enough clean laps", 404)
    rows.sort(key=lambda r: r["truePace"])
    best = rows[0]["truePace"]
    for r in rows:
        r["gap"] = round(r["truePace"] - best, 3)
    return jsonify({"year": year, "round": rnd, "session": code,
                    "fuelPerLap": round(fuel_coeff, 4), "totalLaps": total_laps, "drivers": rows})


# --------------------------------------------------------------------------- #
# Championship calculator — who can still win, magic numbers
# --------------------------------------------------------------------------- #
_champ_cache = {}


@app.route("/api/championship")
def championship():
    import time as _time

    year = request.args.get("year", type=int)
    if not year:
        return _api_error("The ?year parameter is missing")
    hit = _champ_cache.get(year)
    if hit and _time.time() - hit["ts"] < 600:
        return jsonify(hit["data"])

    from fastf1.ergast import Ergast
    ergast = Ergast()
    try:
        drv = ergast.get_driver_standings(season=year)
        con = ergast.get_constructor_standings(season=year)
    except Exception as exc:  # noqa: BLE001
        return _api_error(f"The standings could not be loaded: {exc}", 502)
    if not drv.content:
        return _api_error("There are no standings for this season yet.", 404)

    sprint_rounds = set()
    names = {}
    try:
        sched = season_schedule(year)
        total_rounds = int(sched["RoundNumber"].max())
        sprint_rounds = {
            int(r) for r, fmt in zip(sched["RoundNumber"], sched["EventFormat"])
            if "sprint" in str(fmt).lower()
        }
        names = {int(r): str(n) for r, n in zip(sched["RoundNumber"], sched["EventName"])}
    except Exception:  # noqa: BLE001
        total_rounds = 24
    # The standings say how many rounds they cover; counting the race results
    # is only the fallback, since a short fetch there used to under-count.
    try:
        completed = int(drv.description["round"].iloc[0])
    except Exception:  # noqa: BLE001
        completed = len(_season_race_results(year))
    remaining = max(total_rounds - completed, 0)
    sprints_left = sum(1 for r in sprint_rounds if r > completed)
    # What one entry can still collect: 25 for a win (+8 for a sprint win).
    # A constructor runs two cars, so its best weekend is a 1-2 finish: 25 + 18
    # (+ 8 + 7 in a sprint). Using the single-car figure for teams declared
    # constructors out of the title who were still mathematically in it.
    max_remaining = 25 * remaining + 8 * sprints_left
    max_remaining_team = 43 * remaining + 15 * sprints_left

    def build(frame, is_team):
        if not frame.content:
            return []
        df = frame.content[0]
        most = max_remaining_team if is_team else max_remaining
        rows = []
        for _, r in df.iterrows():
            name = r.get("constructorName") if is_team else f"{r.get('givenName', '')} {r.get('familyName', '')}".strip()
            rows.append({"name": name, "code": None if is_team else r.get("driverCode"),
                         "team": (r.get("constructorNames", [None])[0] if isinstance(r.get("constructorNames"), list) else r.get("constructorName")),
                         "points": float(r.get("points")), "wins": _clean(r.get("wins"))})
        if not rows:
            return rows
        leader = rows[0]["points"]
        second = rows[1]["points"] if len(rows) > 1 else 0
        for r in rows:
            r["maxPoints"] = r["points"] + most
            r["gap"] = round(leader - r["points"], 1)
            r["alive"] = r["maxPoints"] >= leader  # can still mathematically reach the lead
            r["color"] = _team_color(r["team"])
        # Leader clinches when uncatchable by 2nd even if 2nd wins out.
        rows[0]["clinched"] = leader > second + most
        rows[0]["needToClinch"] = max(0, int(second + most - leader + 1))
        rows[0]["rival"] = rows[1]["name"] if len(rows) > 1 else None
        return rows

    drivers = build(drv, False)
    data = {
        "year": year, "totalRounds": total_rounds, "completed": completed, "remaining": remaining,
        "maxRemaining": max_remaining, "maxRemainingTeam": max_remaining_team,
        "sprintsLeft": sprints_left,
        # The rounds still to run, for the title simulator.
        "calendar": [
            {"round": r, "name": names.get(r, f"Round {r}"), "sprint": r in sprint_rounds}
            for r in range(completed + 1, total_rounds + 1)
        ],
        "drivers": drivers, "constructors": build(con, True),
    }
    _champ_cache[year] = {"ts": _time.time(), "data": data}
    return jsonify(data)


# --------------------------------------------------------------------------- #
# Braking & G forces — per-corner metrics on fastest laps
# --------------------------------------------------------------------------- #
@app.route("/api/braking")
def braking():
    """Per corner, per driver, for the EXACT lap requested: braking point in
    metres before the corner, entry speed, peak deceleration, apex speed and max
    lateral G.

    ``drivers`` takes ``ABBR`` or ``ABBR:LAP``. With a lap number that lap is
    analysed and a missing one is an error; without a lap number the driver's
    fastest lap is used, which is the answer to "no lap was specified".

    Deceleration/lateral G are derived from speed and trajectory (see
    _fastest_lap_channels) — estimates, but consistent across drivers.
    """
    year = request.args.get("year", type=int)
    rnd = request.args.get("round", type=int)
    code = request.args.get("session", default="R")
    wanted = request.args.get("drivers", default="")
    if not (year and rnd):
        return _api_error("The ?year and ?round parameters are missing")
    session = None
    try:
        session = _load_session(year, rnd, code, laps=True, telemetry=True)
        laps_df = session.laps
    except fastf1.exceptions.DataNotLoadedError:
        return _laps_unavailable_error(session)
    except Exception as exc:  # noqa: BLE001
        return _api_error(f"The session could not be loaded: {exc}", 502)
    if laps_df is None or laps_df.empty:
        return _api_error("No lap data for this session", 404)

    try:
        ci = session.get_circuit_info()
        corners = [{"label": f"{int(c['Number'])}{c['Letter'] or ''}", "distance": float(c["Distance"])} for _, c in ci.corners.iterrows()]
    except Exception:  # noqa: BLE001
        corners = []
    if not corners:
        return _api_error("No corner information for this circuit", 404)

    # "ABBR" or "ABBR:LAP". A lap number that is present is the lap analysed.
    # This used to call pick_fastest() unconditionally, so selecting lap 4
    # produced lap 8's braking points under lap 4's label.
    picks = []
    for item in [d.strip().upper() for d in wanted.split(",") if d.strip()][:6]:
        abbr, _, lap_txt = item.partition(":")
        abbr, lap_txt = abbr.strip(), lap_txt.strip()
        if not lap_txt:
            picks.append((abbr, None))
            continue
        try:
            lap_no = int(lap_txt)
        except ValueError:
            lap_no = 0
        if lap_no <= 0:
            return _api_error(f"Invalid lap number for {abbr}: {lap_txt!r}", 400)
        picks.append((abbr, lap_no))
    if not picks:
        fastest = laps_df.dropna(subset=["LapTime"]).sort_values("LapTime").drop_duplicates("Driver")
        picks = [(d, None) for d in fastest["Driver"].head(3)]

    out = []
    for abbr, lap_no in picks:
        d_laps = laps_df.pick_drivers(abbr)
        if d_laps is None or d_laps.empty:
            continue
        try:
            if lap_no is not None:
                match = d_laps[d_laps["LapNumber"] == lap_no]
                if match.empty:
                    # Refused, never substituted.
                    return _api_error(
                        f"Lap {lap_no} for {abbr} does not exist in this session.", 422)
                lap = match.iloc[0]
            else:
                lap = d_laps.pick_fastest()
            ch = _fastest_lap_channels(lap)
        except Exception:  # noqa: BLE001
            continue
        if ch is None or len(ch["dist"]) < 10:
            continue
        rows = corner_braking(ch, corners)
        color = None
        try:
            color = fastf1.plotting.get_driver_color(abbr, session=session)
        except Exception:  # noqa: BLE001
            pass
        # The lap actually analysed travels with the result, so a caller can
        # never display one lap's number above another lap's braking points.
        out.append({"driver": abbr, "color": color,
                    "lap": _clean(lap.get("LapNumber")),
                    "selectionRule": "manual" if lap_no is not None else "fastest",
                    "lapTime": _td_to_str(lap.get("LapTime")), "corners": rows})

    if not out:
        return _api_error("The braking analysis could not be generated", 404)
    return jsonify({"year": year, "round": rnd, "session": code,
                    "corners": [c["label"] for c in corners], "drivers": out})


# --------------------------------------------------------------------------- #
# Long runs — race-pace prediction from free practice
# --------------------------------------------------------------------------- #
@app.route("/api/longruns")
def longruns():
    year = request.args.get("year", type=int)
    rnd = request.args.get("round", type=int)
    code = request.args.get("session", default="FP2")
    if not (year and rnd):
        return _api_error("The ?year and ?round parameters are missing")
    session = None
    try:
        session = _load_session(year, rnd, code, laps=True, telemetry=False)
        laps_df = session.laps
    except fastf1.exceptions.DataNotLoadedError:
        return _laps_unavailable_error(session)
    except Exception as exc:  # noqa: BLE001
        return _api_error(f"The session could not be loaded: {exc}", 502)
    if laps_df is None or laps_df.empty:
        return _api_error("No lap data for this session", 404)

    runs = []
    df = laps_df.copy()
    df["secs"] = df["LapTime"].dt.total_seconds()
    df["is_pit"] = df["PitInTime"].notna() | df["PitOutTime"].notna()
    for (abbr, _stint), grp in df.groupby(["Driver", "Stint"]):
        g = grp[~grp["is_pit"]].dropna(subset=["secs", "Compound"]).sort_values("LapNumber")
        if len(g) < 5:
            continue
        med = float(g["secs"].median())
        g = g[g["secs"] < med * 1.05]  # drop traffic / cool-down outliers
        if len(g) < 5:
            continue
        med = float(g["secs"].median())
        secs = g["secs"].to_numpy(dtype=float)
        life = g["TyreLife"].to_numpy(dtype=float) if g["TyreLife"].notna().all() else np.arange(len(g), dtype=float)
        deg = _slope(life, secs)
        color = None
        try:
            color = fastf1.plotting.get_driver_color(abbr, session=session)
        except Exception:  # noqa: BLE001
            pass
        compound = g.iloc[0]["Compound"]
        runs.append({
            "driver": abbr, "team": g.iloc[0].get("Team"), "color": color,
            "compound": compound, "compoundColor": _compound_color(compound, session),
            "laps": int(len(g)), "median": round(med, 3), "deg": deg,
            "points": [{"i": int(j + 1), "seconds": round(float(v), 3)} for j, v in enumerate(secs)],
        })
    runs.sort(key=lambda r: r["median"])
    return jsonify({"year": year, "round": rnd, "session": code, "runs": runs})


# --------------------------------------------------------------------------- #
# GP briefing — this event's history + last-edition deep stats
# --------------------------------------------------------------------------- #
def _pit_loss_estimate(laps_df):
    """Clean pit loss (s) from real stops — low percentile, see /api/stratsim."""
    df = laps_df.copy()
    df["secs"] = df["LapTime"].dt.total_seconds()
    df["is_pit"] = df["PitInTime"].notna() | df["PitOutTime"].notna()
    clean = df[(df.get("IsAccurate", True)) & (~df["is_pit"])].dropna(subset=["secs"])
    med_by_drv = clean.groupby("Driver")["secs"].median()
    losses = []
    for abbr, grp in df.groupby("Driver"):
        base = med_by_drv.get(abbr)
        if base is None or pd.isna(base):
            continue
        rows_d = grp.sort_values("LapNumber").reset_index(drop=True)
        for i in range(len(rows_d) - 1):
            if pd.notna(rows_d.loc[i, "PitInTime"]) and pd.notna(rows_d.loc[i + 1, "PitOutTime"]):
                t_in, t_out = rows_d.loc[i, "secs"], rows_d.loc[i + 1, "secs"]
                if pd.notna(t_in) and pd.notna(t_out):
                    loss = (t_in + t_out) - 2 * base
                    if 8 < loss < 60:
                        losses.append(loss)
    if not losses:
        return None
    return round(min(max(float(np.percentile(losses, 20)), 12.0), 35.0), 1)


_briefing_cache = {}


@app.route("/api/briefing")
def briefing():
    import time as _time

    year = request.args.get("year", type=int)
    rnd = request.args.get("round", type=int)
    if not (year and rnd):
        return _api_error("The ?year and ?round parameters are missing")
    ck = f"{year}-{rnd}"
    hit = _briefing_cache.get(ck)
    if hit and _time.time() - hit["ts"] < 3600:
        return jsonify(hit["data"])

    try:
        event = season_schedule(year).get_event_by_round(rnd)
        ev_name, ev_loc = event["EventName"], event["Location"]
    except Exception as exc:  # noqa: BLE001
        return _api_error(f"The event could not be loaded: {exc}", 502)

    from fastf1.ergast import Ergast
    ergast = Ergast()
    editions = []
    for y in range(year - 1, year - 6, -1):
        try:
            sched = season_schedule(y)
            m = sched[(sched["EventName"] == ev_name) | (sched["Location"] == ev_loc)]
            if m.empty:
                continue
            r2 = int(m.iloc[0]["RoundNumber"])
            resp = ergast.get_race_results(season=y, round=r2)
            if not resp.content:
                continue
            df = resp.content[0]
            win = df[df["position"] == 1].iloc[0]
            pole_rows = df[df["grid"] == 1]
            classified = df.dropna(subset=["position"])
            withgrid = classified[classified["grid"] > 0]
            editions.append({
                "year": y, "round": r2,
                "winner": f"{win['givenName']} {win['familyName']}", "winnerCode": win["driverCode"],
                "winnerTeam": win["constructorName"], "winnerGrid": _clean(win["grid"]),
                "pole": pole_rows.iloc[0]["driverCode"] if not pole_rows.empty else None,
                "poleWon": bool(win["grid"] == 1),
                "avgAbsChange": round(float((withgrid["grid"] - withgrid["position"]).abs().mean()), 1) if not withgrid.empty else None,
            })
        except Exception:  # noqa: BLE001
            continue

    # Deep stats from the most recent edition only (a single fastf1 race load).
    deep = None
    if editions:
        try:
            last = editions[0]
            s2 = _load_session(last["year"], last["round"], "R", laps=True, telemetry=False)
            ldf = s2.laps
            flags = _track_status_flags(ldf)
            sc_laps = sum(1 for f in flags if f["sc"])
            vsc_laps = sum(1 for f in flags if f["vsc"])
            stops_per = [int(g["Stint"].nunique()) - 1 for _, g in ldf.groupby("Driver") if "Stint" in g]
            compounds = sorted(set(str(c) for c in ldf["Compound"].dropna().unique()))
            deep = {
                "year": last["year"],
                "scLaps": sc_laps, "vscLaps": vsc_laps, "hadSC": sc_laps > 0, "hadVSC": vsc_laps > 0,
                "pitLoss": _pit_loss_estimate(ldf),
                "medianStops": float(np.median(stops_per)) if stops_per else None,
                "totalLaps": int(ldf["LapNumber"].max()),
                "compounds": compounds,
            }
        except Exception:  # noqa: BLE001
            deep = None

    pole_wins = [e["poleWon"] for e in editions]
    data = {
        "year": year, "round": rnd, "event": ev_name, "location": ev_loc,
        "country": event.get("Country"), "editions": editions, "deep": deep,
        "summary": {
            "poleWinPct": round(100 * sum(pole_wins) / len(pole_wins)) if pole_wins else None,
            "avgAbsChange": round(float(np.mean([e["avgAbsChange"] for e in editions if e["avgAbsChange"] is not None])), 1) if any(e["avgAbsChange"] is not None for e in editions) else None,
        },
    }
    _briefing_cache[ck] = {"ts": _time.time(), "data": data}
    return jsonify(data)


# --------------------------------------------------------------------------- #
# Key moments — automatic race story (SC, start, overtakes, undercuts)
# --------------------------------------------------------------------------- #
@app.route("/api/keymoments")
def keymoments():
    year = request.args.get("year", type=int)
    rnd = request.args.get("round", type=int)
    code = request.args.get("session", default="R")
    if not (year and rnd):
        return _api_error("The ?year and ?round parameters are missing")
    if code not in ("R", "S"):
        return _api_error("Key moments only apply to races or sprints")
    session = None
    try:
        session = _load_session(year, rnd, code, laps=True, telemetry=False)
        laps_df = session.laps
    except fastf1.exceptions.DataNotLoadedError:
        return _laps_unavailable_error(session)
    except Exception as exc:  # noqa: BLE001
        return _api_error(f"The session could not be loaded: {exc}", 502)
    if laps_df is None or laps_df.empty:
        return _api_error("No lap data for this session", 404)

    total_laps = int(laps_df["LapNumber"].max())
    pos = {}      # abbr -> {lap: position}
    pitlaps = {}  # abbr -> set of in-lap numbers
    for abbr, grp in laps_df.groupby("Driver"):
        pos[abbr] = {}
        pitlaps[abbr] = set()
        for _, lp in grp.iterrows():
            ln = lp.get("LapNumber")
            if pd.isna(ln):
                continue
            ln = int(ln)
            if pd.notna(lp.get("Position")):
                pos[abbr][ln] = int(lp.get("Position"))
            if pd.notna(lp.get("PitInTime")):
                pitlaps[abbr].add(ln)

    grid, finish, names = {}, {}, {}
    res = session.results
    if res is not None and not res.empty:
        for _, r in res.iterrows():
            ab = r.get("Abbreviation")
            names[ab] = r.get("FullName") or ab
            if pd.notna(r.get("GridPosition")):
                grid[ab] = int(r.get("GridPosition"))
            if pd.notna(r.get("Position")):
                finish[ab] = int(r.get("Position"))

    flags = _track_status_flags(laps_df)
    neutral = {f["lap"] for f in flags if f["sc"] or f["vsc"] or f["red"]}
    events = []

    # Safety car / VSC / red-flag periods as ranges.
    cur = None
    for f in flags:
        kind = "red" if f["red"] else "sc" if f["sc"] else "vsc" if f["vsc"] else None
        if kind and cur and cur["kind"] == kind and f["lap"] == cur["to"] + 1:
            cur["to"] = f["lap"]
        elif kind:
            cur = {"kind": kind, "from": f["lap"], "to": f["lap"]}
            events.append(cur)
        else:
            cur = None
    events = [{
        "lap": e["from"], "type": e["kind"],
        "text": ("🔴 Red flag" if e["kind"] == "red" else "🚨 Safety Car" if e["kind"] == "sc" else "⚠️ Virtual Safety Car")
                + (f" (laps {e['from']}\u2013{e['to']})" if e["to"] > e["from"] else f" (lap {e['from']})"),
    } for e in events]

    # Start: biggest movers on lap 1 vs the grid.
    movers = []
    for ab, g0 in grid.items():
        p1 = pos.get(ab, {}).get(1)
        if p1 and g0 > 0:
            movers.append((ab, g0 - p1, g0, p1))
    movers.sort(key=lambda m: -m[1])
    gain_txt = [f"{m[0]} +{m[1]} (P{m[2]}→P{m[3]})" for m in movers if m[1] >= 2][:3]
    lose_txt = [f"{m[0]} {m[1]} (P{m[2]}→P{m[3]})" for m in sorted(movers, key=lambda m: m[1]) if m[1] <= -2][:2]
    if gain_txt or lose_txt:
        events.append({"lap": 1, "type": "start", "text": "🚦 Start — " + " · ".join(gain_txt + lose_txt)})

    # On-track overtakes inside the top 10 (skip pit-cycle and neutralised laps).
    for lap in range(2, total_laps + 1):
        if lap in neutral or (lap - 1) in neutral:
            continue
        for ab, pmap in pos.items():
            p_now, p_prev = pmap.get(lap), pmap.get(lap - 1)
            if not p_now or not p_prev or p_now >= p_prev or p_now > 10:
                continue
            # who got displaced into A's old spot?
            victim = next((b for b, pm in pos.items() if b != ab and pm.get(lap - 1) == p_now and (pm.get(lap) or 99) > p_now), None)
            if not victim:
                continue
            around = {lap, lap - 1, lap + 1}
            if pitlaps[ab] & around or pitlaps.get(victim, set()) & around:
                continue
            events.append({"lap": lap, "type": "overtake", "text": f"\u2694\ufe0f L{lap}: {ab} passes {victim} for P{p_now}"})

    # Undercuts: A pits, the rival directly ahead pits within 3 laps, A comes out ahead.
    for ab, pl in pitlaps.items():
        for p_lap in pl:
            pa = pos.get(ab, {}).get(p_lap - 1)
            if not pa:
                continue
            rival = next((b for b, pm in pos.items() if b != ab and pm.get(p_lap - 1) == pa - 1), None)
            if not rival:
                continue
            r_stop = next((q for q in sorted(pitlaps.get(rival, set())) if p_lap < q <= p_lap + 3), None)
            if not r_stop:
                continue
            check = min(r_stop + 1, total_laps)
            if (pos.get(ab, {}).get(check) or 99) < (pos.get(rival, {}).get(check) or 99):
                events.append({"lap": check, "type": "undercut", "text": f"\U0001f527 Undercut: {ab} jumps {rival} by stopping on lap {p_lap} (rival stopped on lap {r_stop})"})

    # Decisive lap: from when did the winner lead uninterrupted?
    winner = next((ab for ab, p in finish.items() if p == 1), None)
    summary = ""
    if winner:
        led_from = None
        for lap in range(total_laps, 0, -1):
            if pos.get(winner, {}).get(lap) == 1:
                led_from = lap
            else:
                break
        if led_from and led_from > 1:
            events.append({"lap": led_from, "type": "decisive", "text": f"🏆 V{led_from}: {winner} toma la P1 definitivamente"})
        stints = laps_df.pick_drivers(winner)
        n_stops = int(stints["Stint"].nunique()) - 1 if "Stint" in stints else None
        comps = [str(c) for c in stints.sort_values("LapNumber")["Compound"].dropna().unique()]
        best_mover = max(((ab, grid[ab] - finish[ab]) for ab in finish if ab in grid and grid[ab] > 0), key=lambda t: t[1], default=None)
        sc_n = sum(1 for e in events if e["type"] == "sc")
        ARROW = "→"
        summary = (f"{names.get(winner, winner)} won from P{grid.get(winner, '?')}"
                   + (f" with {n_stops} stop(s) ({ARROW.join(comps)})" if n_stops is not None else "")
                   + (f". Led from lap {led_from} of {total_laps}" if led_from else "")
                   + (f". {sc_n} Safety Car" if sc_n else ". No Safety Car")
                   + (f". Biggest mover: {best_mover[0]} gained {best_mover[1]} places" if best_mover and best_mover[1] >= 3 else "") + ".")

    events.sort(key=lambda e: (e["lap"], e["type"] != "sc"))
    # Grid -> finish position change per driver (for the diverging bar chart).
    gains = []
    for ab, fin in finish.items():
        g0 = grid.get(ab)
        if g0 and g0 > 0:
            color = None
            try:
                color = fastf1.plotting.get_driver_color(ab, session=session)
            except Exception:  # noqa: BLE001
                pass
            gains.append({"driver": ab, "color": color, "grid": g0, "finish": fin, "delta": g0 - fin})
    gains.sort(key=lambda x: -x["delta"])
    return jsonify({"year": year, "round": rnd, "session": code, "totalLaps": total_laps,
                    "events": events[:40], "summary": summary, "winner": winner, "gains": gains})


# --------------------------------------------------------------------------- #
# Power Units — estimated output from telemetry
# --------------------------------------------------------------------------- #
# Best-effort team -> power-unit manufacturer (recent seasons). Falls back to
# the team name when unknown, so a wrong guess never hides data.
PU_MAP = {
    "Mercedes": "Mercedes", "McLaren": "Mercedes", "Aston Martin": "Mercedes",
    "Williams": "Mercedes", "Ferrari": "Ferrari", "Haas F1 Team": "Ferrari",
    "Haas": "Ferrari", "Kick Sauber": "Ferrari", "Sauber": "Ferrari",
    "Alfa Romeo": "Ferrari", "Red Bull Racing": "Honda RBPT",
    "RB": "Honda RBPT", "Racing Bulls": "Honda RBPT",
    "Visa Cash App RB": "Honda RBPT", "AlphaTauri": "Honda RBPT", "Alpine": "Renault",
}


def _estimate_peak_power(lap):
    """Very rough peak power (kW) at the wheels from a lap's car data.

    P ~= m*a*v + 0.5*rho*Cd*A*v^3. It's an *estimate* (ignores downforce/rolling
    drag and ERS deployment varies), so we report a robust high percentile.
    """
    try:
        tel = lap.get_car_data()
    except Exception:  # noqa: BLE001
        return None, None
    if tel is None or tel.empty or "Speed" not in tel:
        return None, None
    v = tel["Speed"].to_numpy(dtype=float) / 3.6
    t = tel["Time"].dt.total_seconds().to_numpy(dtype=float)
    if len(v) < 12:
        return None, round(float(np.nanmax(v) * 3.6), 1) if len(v) else None
    a = np.clip(np.gradient(v, t), -25, 25)
    m, rho, cda = 798.0, 1.2, 1.0
    p = m * a * v + 0.5 * rho * cda * v ** 3
    p = p[np.isfinite(p)]
    p = p[p > 0]
    peak = float(np.percentile(p, 99)) / 1000.0 if len(p) else None
    return (round(peak, 1) if peak else None), round(float(np.nanmax(v) * 3.6), 1)


@app.route("/api/power-units")
def power_units():
    year = request.args.get("year", type=int)
    rnd = request.args.get("round", type=int)
    code = request.args.get("session", default="R")
    if not (year and rnd):
        return _api_error("The ?year and ?round parameters are missing")

    session = None
    try:
        session = _load_session(year, rnd, code, laps=True, telemetry=True)
        laps_df = session.laps
    except fastf1.exceptions.DataNotLoadedError:
        return _laps_unavailable_error(session)
    except Exception as exc:  # noqa: BLE001
        return _api_error(f"The session could not be loaded: {exc}", 502)

    rows = []
    fastest = (
        laps_df.dropna(subset=["LapTime"]).sort_values("LapTime").drop_duplicates("Driver")
    )
    for _, lap in fastest.iterrows():
        abbr = lap["Driver"]
        power, topspeed = _estimate_peak_power(lap)
        team = lap.get("Team")
        color = None
        try:
            color = fastf1.plotting.get_driver_color(abbr, session=session)
        except Exception:  # noqa: BLE001
            pass
        rows.append({
            "driver": abbr, "team": team, "color": color,
            "pu": PU_MAP.get(team, team),
            "power": power, "topSpeed": topspeed,
        })

    rows = [r for r in rows if r["topSpeed"] is not None]
    rows.sort(key=lambda r: (r["topSpeed"] or 0), reverse=True)

    # Aggregate by power unit (mean of each manufacturer's cars).
    by_pu = {}
    for r in rows:
        by_pu.setdefault(r["pu"], []).append(r)
    pu_rows = []
    for pu, members in by_pu.items():
        tops = [m["topSpeed"] for m in members if m["topSpeed"]]
        powers = [m["power"] for m in members if m["power"]]
        pu_rows.append({
            "pu": pu, "cars": len(members),
            "topSpeed": round(max(tops), 1) if tops else None,
            "avgPower": round(sum(powers) / len(powers), 1) if powers else None,
        })
    pu_rows.sort(key=lambda r: (r["topSpeed"] or 0), reverse=True)

    return jsonify({"year": year, "round": rnd, "session": code, "drivers": rows, "byUnit": pu_rows})


# --------------------------------------------------------------------------- #
# Season aggregates (Ergast) — round-by-round, cached after first fetch
# --------------------------------------------------------------------------- #
_season_results = {}                  # year -> (when, races)
_season_results_lock = threading.Lock()
_SEASON_RESULTS_TTL = 600


def _season_race_results(year):
    """[(round, raceName, country, raceDf, sprintPointsDict), ...] for completed rounds.

    sprintPointsDict maps driverCode -> sprint points for that round, so season
    totals match the official championship (which includes sprint points).

    Every season view reads this, so it is asked for once and kept for ten
    minutes.
    """
    with _season_results_lock:
        hit = _season_results.get(year)
        if hit and time.time() - hit[0] < _SEASON_RESULTS_TTL:
            return hit[1]
        sprints = _season_table(year, "get_sprint_results", sprint=True)
        races = []
        for rnd, (desc, df) in sorted(_season_table(year, "get_race_results").items()):
            points = {}
            if rnd in sprints:
                for _, s in sprints[rnd][1].iterrows():
                    points[s["driverCode"]] = points.get(s["driverCode"], 0) + float(s["points"])
            races.append((rnd, desc.get("raceName") or f"Round {rnd}", desc.get("country"), df, points))
        _season_results[year] = (time.time(), races)
        return races


def _season_table(year, method, sprint=False):
    """{round: (description, results)} for a season, in a few requests.

    A round the calendar says was run and the results do not have is never
    dropped quietly: FastF1 answers a refused request with whatever it saved
    before, which for a recent round is the empty answer from before the race.
    Such a season is asked for again past that cache, and if it is still short
    the caller gets an error naming the rounds.
    """
    from fastf1.ergast import Ergast

    def read():
        return _by_round(lambda: getattr(Ergast(), method)(season=year, limit=100))

    rounds = read()
    missing = _rounds_missing(year, rounds, sprint)
    if missing:
        log.warning("%s %s came back without rounds %s; asking again", method, year, missing)
        with fastf1.Cache.disabled():
            rounds = read()
        missing = _rounds_missing(year, rounds, sprint)
    if missing:
        raise RuntimeError(
            f"no results yet for round {', '.join(map(str, missing))}. Try again in a few minutes")
    return rounds


def _rounds_missing(year, have, sprint=False):
    """Rounds run more than three days ago that the results do not include."""
    try:
        sched = season_schedule(year)
        run = pd.to_datetime(sched["EventDate"]) < pd.Timestamp.now() - pd.Timedelta(days=3)
        if sprint:
            run &= sched["EventFormat"].astype(str).str.contains("sprint")
        return sorted(int(r) for r in sched["RoundNumber"][run] if int(r) > 0 and int(r) not in have)
    except Exception:  # noqa: BLE001 - without a calendar there is nothing to check against
        return []


def _by_round(first_page):
    """{round: (description, results)} over every page. A page can end mid-race."""
    rounds, read = {}, 0
    page = _ergast_call(first_page)
    while True:
        for (_, desc), df in zip(page.description.iterrows(), page.content):
            rnd = int(desc["round"])
            rounds[rnd] = (desc, pd.concat([rounds[rnd][1], df], ignore_index=True) if rnd in rounds else df)
        got = sum(len(df) for df in page.content)
        read += got
        # `is_complete` only means "everything came in one page", never "last page".
        if not got or read >= page.total_results:
            return rounds
        page = _ergast_call(page.get_next_result_page)


def _ergast_call(fetch, attempts=4):
    """One Ergast request, retried when the service pushes back.

    A round whose request failed used to be skipped silently. The season then
    "ran" fewer races than the standings counted: the overview lacked the
    winners of the missing rounds while the standings table still credited
    them, and the championship calculator cached the short count for ten
    minutes. A rate-limited round is now retried, and a round that still fails
    raises, so the endpoint reports the failure instead of a plausible but
    shorter season.
    """
    import time as _time

    for attempt in range(attempts):
        try:
            return fetch()
        except fastf1.exceptions.RateLimitExceededError:
            # FastF1's own hourly cap. Retrying only spends more of it: every
            # attempt counts, refused or not.
            raise
        except Exception:  # noqa: BLE001
            if attempt == attempts - 1:
                raise
            _time.sleep(1.5 * (attempt + 1))




@app.route("/api/season")
def season():
    """Round-by-round results + championship points progression."""
    year = request.args.get("year", type=int)
    if not year:
        return _api_error("The ?year parameter is missing")
    try:
        races = _season_race_results(year)
    except Exception as exc:  # noqa: BLE001
        return _api_error(f"The season could not be loaded: {exc}", 502)
    if not races:
        return _api_error("No races have been run yet this season.", 404)

    rounds = []
    cumulative = {}
    progression = {}
    driver_team = {}
    labels = []
    for rnd, name, country, df, sprint_pts in races:
        labels.append(rnd)
        winner = df[df["position"] == 1]
        wrow = winner.iloc[0] if not winner.empty else None
        podium = [
            f"{d['driverCode']}" for _, d in df[df["position"] <= 3].sort_values("position").iterrows()
        ]
        flap = df[df["fastestLapRank"] == 1] if "fastestLapRank" in df else df.iloc[0:0]
        rounds.append({
            "round": rnd, "name": name, "country": country,
            "winner": f"{wrow['givenName']} {wrow['familyName']}" if wrow is not None else None,
            "winnerCode": wrow["driverCode"] if wrow is not None else None,
            "team": wrow["constructorName"] if wrow is not None else None,
            "podium": podium,
            "sprint": bool(sprint_pts),
            "fastestLap": flap.iloc[0]["driverCode"] if not flap.empty else None,
        })
        for _, d in df.iterrows():
            code = d["driverCode"]
            pts = float(d["points"]) + sprint_pts.get(code, 0)
            cumulative[code] = cumulative.get(code, 0) + pts
            progression.setdefault(code, {})[rnd] = cumulative[code]
            driver_team[code] = d["constructorName"]  # latest team wins

    # Top 8 drivers by final points for the progression chart.
    top = sorted(cumulative.items(), key=lambda kv: -kv[1])[:8]
    series = []
    seen_colors = {}  # colour -> count, so team-mates get a dashed line
    for code, _pts in top:
        running = 0
        pts_by_round = []
        for rnd in labels:
            running = progression.get(code, {}).get(rnd, running)
            pts_by_round.append(round(running, 1))
        color = _team_color(driver_team.get(code))
        n = seen_colors.get(color, 0)
        seen_colors[color] = n + 1
        series.append({
            "driver": code, "points": pts_by_round, "color": color,
            "team": driver_team.get(code), "dash": n > 0,  # 2nd same-colour driver -> dashed
        })

    return jsonify({"year": year, "rounds": rounds, "labels": labels, "progression": series})


@app.route("/api/driver-ranking")
def driver_ranking():
    """Algorithmic season performance rating from race results."""
    year = request.args.get("year", type=int)
    if not year:
        return _api_error("The ?year parameter is missing")
    try:
        races = _season_race_results(year)
    except Exception as exc:  # noqa: BLE001
        return _api_error(f"The season could not be loaded: {exc}", 502)
    if not races:
        return _api_error("No races have been run yet this season.", 404)

    agg = {}
    for _rnd, _name, _country, df, sprint_pts in races:
        for _, d in df.iterrows():
            code = d["driverCode"]
            a = agg.setdefault(code, {
                "driver": code,
                "name": f"{d['givenName']} {d['familyName']}",
                "team": d["constructorName"],
                "races": 0, "points": 0.0, "wins": 0, "podiums": 0,
                "finishes": 0, "gained": 0, "finishPositions": [],
            })
            a["races"] += 1
            a["points"] += float(d["points"]) + sprint_pts.get(code, 0)
            pos = d["position"]
            grid = d["grid"]
            if pos == 1:
                a["wins"] += 1
            if pos is not None and pos <= 3:
                a["podiums"] += 1
            # A lapped car finished. Counting it as a non-finish made the
            # finish rate roughly half of what it should be.
            if classify_result(d.get("status"), d.get("positionText")) == RESULT_CLASSIFIED:
                a["finishes"] += 1
            if pos is not None and not pd.isna(pos):
                a["finishPositions"].append(int(pos))
            if grid is not None and not pd.isna(grid) and pos is not None and not pd.isna(pos) and grid > 0:
                a["gained"] += int(grid) - int(pos)

    rows = []
    for a in agg.values():
        races_n = max(a["races"], 1)
        avg_finish = sum(a["finishPositions"]) / len(a["finishPositions"]) if a["finishPositions"] else 20
        rows.append({
            "driver": a["driver"], "name": a["name"], "team": a["team"],
            # Colour comes from the one team-colour table in core.py, so the
            # frontend never has to keep a second copy of it in sync.
            "color": _team_color(a["team"]),
            "races": a["races"], "points": round(a["points"], 1), "wins": a["wins"],
            "podiums": a["podiums"], "avgFinish": round(avg_finish, 1),
            "finishRate": round(a["finishes"] / races_n, 2),
            "placesGained": a["gained"],
            "ppr": round(a["points"] / races_n, 1),
        })

    # Composite rating (0-100), leader scaled to 100.
    max_ppr = max((r["ppr"] for r in rows), default=1) or 1
    for r in rows:
        raw = (
            0.5 * (r["ppr"] / max_ppr)
            + 0.2 * (r["podiums"] / max(r["races"], 1))
            + 0.2 * ((21 - r["avgFinish"]) / 20)
            + 0.1 * r["finishRate"]
        )
        r["_raw"] = raw
    max_raw = max((r["_raw"] for r in rows), default=1) or 1
    for r in rows:
        r["rating"] = round(100 * r["_raw"] / max_raw, 1)
        del r["_raw"]
    rows.sort(key=lambda r: -r["rating"])
    return jsonify({"year": year, "drivers": rows})


# --------------------------------------------------------------------------- #
# Development race — % gap to pole per team, round by round (Ergast quali)
# --------------------------------------------------------------------------- #
_dev_cache = {}


@app.route("/api/development")
def development():
    import time as _time

    year = request.args.get("year", type=int)
    if not year:
        return _api_error("The ?year parameter is missing")
    hit = _dev_cache.get(year)
    if hit and _time.time() - hit["ts"] < 600:
        return jsonify(hit["data"])

    try:
        qualifying = _season_table(year, "get_qualifying_results")
    except Exception as exc:  # noqa: BLE001
        return _api_error(f"The season could not be loaded: {exc}", 502)
    labels = []
    team_series = {}
    for r, (_desc, df) in sorted(qualifying.items()):
        # Best quali time per driver = min of Q1/Q2/Q3, then best per team.
        best = {}
        for _, row in df.iterrows():
            times = [row.get(q) for q in ("Q1", "Q2", "Q3")]
            secs = [t.total_seconds() for t in times if t is not None and pd.notna(t)]
            if not secs:
                continue
            team = row["constructorName"]
            t_best = min(secs)
            if team not in best or t_best < best[team]:
                best[team] = t_best
        if not best:
            continue
        pole = min(best.values())
        labels.append(r)
        for team, t_best in best.items():
            team_series.setdefault(team, {})[r] = round((t_best - pole) / pole * 100, 3)
    if not labels:
        return _api_error("No qualifying sessions have been run yet this season.", 404)

    teams = []
    for team, series in team_series.items():
        pts = [{"round": r, "gap": series.get(r)} for r in labels]
        vals = [p["gap"] for p in pts if p["gap"] is not None]
        teams.append({
            "team": team, "color": _team_color(team),
            "points": pts, "avgGap": round(float(np.mean(vals)), 3) if vals else None,
        })
    teams.sort(key=lambda t: t["avgGap"] if t["avgGap"] is not None else 99)
    data = {"year": year, "rounds": labels, "teams": teams}
    _dev_cache[year] = {"ts": _time.time(), "data": data}
    return jsonify(data)


# --------------------------------------------------------------------------- #
# Head-to-head — two drivers across a season, with percentile radar
# --------------------------------------------------------------------------- #
_sprint_pos_cache = {}


def _season_sprint_positions(year):
    """{round: {driverCode: {pos, grid, finished}}} for every sprint of a season."""
    import time as _time

    hit = _sprint_pos_cache.get(year)
    if hit and _time.time() - hit["ts"] < 900:
        return hit["data"]
    out = {}
    for r, (_desc, df) in sorted(_season_table(year, "get_sprint_results", sprint=True).items()):
        m = {}
        for _, row in df.iterrows():
            outcome = classify_result(row.get("status"), row.get("positionText"))
            m[row["driverCode"]] = {
                "pos": None if pd.isna(row.get("position")) else int(row.get("position")),
                "grid": None if pd.isna(row.get("grid")) else int(row.get("grid")),
                "finished": outcome == RESULT_CLASSIFIED,
                "outcome": outcome,
            }
        if m:
            out[r] = m
    _sprint_pos_cache[year] = {"ts": _time.time(), "data": out}
    return out


def _h2h_season_stats(year):
    """Per-driver season metrics from Ergast results, for duels and the radar."""
    races = _season_race_results(year)
    if not races:
        return None, None
    per_round = []  # [(round, name, {code: {pos, grid, status, points}})]
    agg = {}
    for rnd, name, _country, df, sprint_pts in races:
        round_map = {}
        for _, d in df.iterrows():
            code = d["driverCode"]
            pos = None if pd.isna(d["position"]) else int(d["position"])
            grid = None if pd.isna(d["grid"]) else int(d["grid"])
            # One definition, shared with Race Trace. "Lapped" and "+N Laps" are
            # classified finishes; only positionText/status agreeing on an early
            # end makes a DNF.
            outcome = classify_result(d.get("status"), d.get("positionText"))
            finished = outcome == RESULT_CLASSIFIED
            round_map[code] = {"pos": pos, "grid": grid, "finished": finished,
                               "outcome": outcome}
            a = agg.setdefault(code, {
                "code": code, "name": f"{d['givenName']} {d['familyName']}",
                "team": d["constructorName"], "races": 0, "points": 0.0,
                "wins": 0, "podiums": 0, "dnfs": 0, "best": 99,
                "grids": [], "finishes": [], "gained": [],
            })
            a["races"] += 1
            a["points"] += float(d["points"]) + sprint_pts.get(code, 0)
            if pos == 1:
                a["wins"] += 1
            if pos is not None and pos <= 3:
                a["podiums"] += 1
            # A car that never started did not break down, and one excluded
            # after the flag did finish: neither is a reliability failure.
            if outcome == RESULT_RETIRED:
                a["dnfs"] += 1
            if pos is not None:
                a["best"] = min(a["best"], pos)
                if finished:
                    a["finishes"].append(pos)
            if grid is not None and grid > 0:
                a["grids"].append(grid)
                if pos is not None and finished:
                    # Keep the grid slot too: gains are only meaningful when the
                    # driver actually had room ahead (see the radar metrics).
                    a["gained"].append((grid, grid - pos))
        per_round.append((rnd, name, round_map))
    return agg, per_round


def _percentile(values_by_code, code, higher_is_better=True):
    """0-100 percentile rank of one driver's metric within the field."""
    items = [(c, v) for c, v in values_by_code.items() if v is not None]
    if code not in dict(items) or len(items) < 2:
        return 50.0
    vals = sorted((v for _, v in items), reverse=not higher_is_better)
    v = dict(items)[code]
    # rank = how many drivers this one beats
    beats = sum(1 for x in vals if (v > x if higher_is_better else False) or (v < x if not higher_is_better else False))
    return round(100.0 * beats / (len(vals) - 1), 1)


_h2h_cache = {}


@app.route("/api/h2h")
def h2h():
    """Head-to-head season comparison. Without d1/d2 -> driver list only."""
    import time as _time

    year = request.args.get("year", type=int)
    d1 = (request.args.get("d1") or "").upper()
    d2 = (request.args.get("d2") or "").upper()
    if not year:
        return _api_error("The ?year parameter is missing")

    cached = _h2h_cache.get(year)
    if cached and _time.time() - cached["ts"] < 600:
        agg, per_round = cached["agg"], cached["per_round"]
    else:
        try:
            agg, per_round = _h2h_season_stats(year)
        except Exception as exc:  # noqa: BLE001
            return _api_error(f"The season could not be loaded: {exc}", 502)
        if not agg:
            return _api_error("No races have been run yet this season.", 404)
        _h2h_cache[year] = {"ts": _time.time(), "agg": agg, "per_round": per_round}

    drivers_list = sorted(
        ({"code": a["code"], "name": a["name"], "team": a["team"], "color": _team_color(a["team"])} for a in agg.values()),
        key=lambda x: x["code"])
    if not (d1 and d2):
        return jsonify({"year": year, "drivers": drivers_list})
    if d1 not in agg or d2 not in agg:
        return _api_error("Driver not found in this season", 404)

    # Field-wide metrics -> percentile radar (100 = best of the field).
    def metric(fn):
        return {c: fn(a) for c, a in agg.items()}
    m_quali = metric(lambda a: (sum(a["grids"]) / len(a["grids"])) if a["grids"] else None)
    m_race = metric(lambda a: (sum(a["finishes"]) / len(a["finishes"])) if a["finishes"] else None)
    # Consistency: median absolute deviation, NOT standard deviation. A single
    # bad race (one P15 among P1s) blows up the std, which wrongly ranked
    # front-runners as the least consistent while mid-pack cars stuck around
    # P15-P17 looked rock solid. MAD ignores that lone outlier.
    def _mad(vals):
        if len(vals) < 3:
            return None
        med = float(np.median(vals))
        return float(np.median([abs(v - med) for v in vals]))

    # Comebacks: only count races started with room ahead (grid >= 4). From pole
    # it is mathematically impossible to gain places, so scoring those as 0
    # punished drivers for being fast. Too few such races -> None (neutral 50).
    def _gain(a):
        room = [g for grid_slot, g in a["gained"] if grid_slot >= 4]
        return (sum(room) / len(room)) if len(room) >= 2 else None

    m_consy = metric(lambda a: _mad(a["finishes"]))
    m_gain = metric(_gain)
    m_rely = metric(lambda a: 1.0 - a["dnfs"] / a["races"] if a["races"] else None)
    m_pts = metric(lambda a: a["points"] / a["races"] if a["races"] else None)

    def radar_for(code):
        return [
            _percentile(m_quali, code, higher_is_better=False),   # lower avg grid = better
            _percentile(m_race, code, higher_is_better=False),    # lower avg finish = better
            _percentile(m_consy, code, higher_is_better=False),   # lower std = better
            _percentile(m_gain, code, higher_is_better=True),
            _percentile(m_rely, code, higher_is_better=True),
            _percentile(m_pts, code, higher_is_better=True),
        ]

    # Duels + per-round detail for the pair. Sprints are counted as their own
    # duel (their points already feed the season totals above).
    sprints = _season_sprint_positions(year)
    duel_race, duel_quali, duel_sprint, rounds_detail = [0, 0], [0, 0], [0, 0], []
    for rnd, name, rm in per_round:
        r1, r2 = rm.get(d1), rm.get(d2)
        if not (r1 and r2):
            continue
        if r1["pos"] is not None and r2["pos"] is not None:
            duel_race[0 if r1["pos"] < r2["pos"] else 1] += 1
        if r1["grid"] and r2["grid"]:
            duel_quali[0 if r1["grid"] < r2["grid"] else 1] += 1
        sm = sprints.get(rnd) or {}
        s1, s2 = sm.get(d1), sm.get(d2)
        if s1 and s2 and s1["pos"] is not None and s2["pos"] is not None:
            duel_sprint[0 if s1["pos"] < s2["pos"] else 1] += 1
        rounds_detail.append({"round": rnd, "name": name,
                              "p1": r1["pos"], "p2": r2["pos"], "g1": r1["grid"], "g2": r2["grid"],
                              "s1": s1["pos"] if s1 else None, "s2": s2["pos"] if s2 else None,
                              "dnf1": not r1["finished"], "dnf2": not r2["finished"],
                              "outcome1": r1.get("outcome"), "outcome2": r2.get("outcome")})

    def card(code):
        a = agg[code]
        return {
            "code": code, "name": a["name"], "team": a["team"], "color": _team_color(a["team"]),
            "points": round(a["points"], 1), "wins": a["wins"], "podiums": a["podiums"],
            "dnfs": a["dnfs"], "best": a["best"] if a["best"] < 99 else None,
            "avgGrid": round(sum(a["grids"]) / len(a["grids"]), 1) if a["grids"] else None,
            "avgFinish": round(sum(a["finishes"]) / len(a["finishes"]), 1) if a["finishes"] else None,
            "radar": radar_for(code),
        }

    return jsonify({
        "year": year, "drivers": drivers_list,
        "d1": card(d1), "d2": card(d2),
        "duels": {"race": duel_race, "quali": duel_quali, "sprint": duel_sprint},
        "hasSprints": sum(duel_sprint) > 0,
        "radarAxes": ["Qualifying", "Race pace", "Consistency", "Places gained", "Reliability", "Points/race"],
        "rounds": rounds_detail,
    })


# --------------------------------------------------------------------------- #
# Race Engineering — one-stop comparative analysis
# --------------------------------------------------------------------------- #
def _slope(xs, ys):
    if len(xs) < 4:
        return None
    try:
        return round(float(np.polyfit(xs, ys, 1)[0]), 3)
    except Exception:  # noqa: BLE001
        return None


@app.route("/api/race-engineering")
def race_engineering():
    """Aggregated 'race engineer' view: pace, stints, deg, sectors, insights."""
    year = request.args.get("year", type=int)
    rnd = request.args.get("round", type=int)
    code = request.args.get("session", default="R")
    if not (year and rnd):
        return _api_error("The ?year and ?round parameters are missing")

    session = None
    try:
        session = _load_session(year, rnd, code, laps=True, telemetry=False)
        laps_df = session.laps
    except fastf1.exceptions.DataNotLoadedError:
        return _laps_unavailable_error(session)
    except Exception as exc:  # noqa: BLE001
        return _api_error(f"The session could not be loaded: {exc}", 502)

    results = session.results
    grid_finish = {}
    if results is not None and not results.empty:
        for _, r in results.iterrows():
            grid_finish[r.get("Abbreviation")] = (r.get("GridPosition"), r.get("Position"))

    drivers = []
    for abbr, grp in laps_df.groupby("Driver"):
        color = None
        try:
            color = fastf1.plotting.get_driver_color(abbr, session=session)
        except Exception:  # noqa: BLE001
            pass
        accurate = grp[grp["IsAccurate"]] if "IsAccurate" in grp else grp
        clean_secs = sorted(s for s in accurate["LapTime"].dt.total_seconds().tolist() if not pd.isna(s))
        median = round(clean_secs[len(clean_secs) // 2], 3) if clean_secs else None
        mean_clean = round(float(np.mean(clean_secs)), 3) if clean_secs else None
        consistency = round(float(np.std(clean_secs)), 3) if len(clean_secs) > 1 else None
        best = _td_to_seconds(grp["LapTime"].min())

        stints = []
        degs = []
        for stint_no, st in grp.groupby("Stint"):
            sta = st[st["IsAccurate"]] if "IsAccurate" in st else st
            xs = sta["LapNumber"].tolist()
            ys = [t.total_seconds() for t in sta["LapTime"] if not pd.isna(t)]
            xs = xs[: len(ys)]
            deg = _slope(xs, ys)
            if deg is not None:
                degs.append(deg)
            avg = round(sum(ys) / len(ys), 3) if ys else None
            stints.append({
                "stint": _clean(stint_no),
                "compound": st["Compound"].iloc[0] if not st.empty else None,
                "laps": int(len(st)),
                "avgPace": avg, "deg": deg,
            })
        stints.sort(key=lambda s: s["stint"] or 0)
        topspeed = grp["SpeedST"].max() if "SpeedST" in grp else None
        gf = grid_finish.get(abbr, (None, None))
        s1 = _td_to_seconds(grp["Sector1Time"].min())
        s2 = _td_to_seconds(grp["Sector2Time"].min())
        s3 = _td_to_seconds(grp["Sector3Time"].min())
        theoretical = round(s1 + s2 + s3, 3) if None not in (s1, s2, s3) else None
        drivers.append({
            "driver": abbr, "color": color, "team": grp.iloc[0].get("Team"),
            "position": _clean(gf[1]) if gf[1] is not None and not pd.isna(gf[1]) else None,
            "median": median, "best": best, "mean": mean_clean,
            "consistency": consistency, "lapsCompleted": int(len(grp)),
            "pits": max(0, len(stints) - 1),
            "avgDeg": round(sum(degs) / len(degs), 3) if degs else None,
            "topSpeed": _clean(topspeed) if topspeed is not None and not pd.isna(topspeed) else None,
            "stints": stints,
            "gained": (int(gf[0]) - int(gf[1])) if gf[0] and gf[1] and not pd.isna(gf[0]) and not pd.isna(gf[1]) else None,
            "s1": s1, "s2": s2, "s3": s3, "theoretical": theoretical,
        })

    drivers = [d for d in drivers if d["best"] is not None]
    drivers.sort(key=lambda d: d["median"] if d["median"] is not None else 9e9)

    # Field-level insights (auto "engineer's notes").
    insights = []
    if drivers:
        paced = [d for d in drivers if d["median"] is not None]
        if len(paced) >= 2:
            bp, second = paced[0], paced[1]
            gap = round(second["median"] - bp["median"], 3)
            insights.append(f"Best race pace: {bp['driver']} (median {secs_str(bp['median'])}), {gap:+.3f}s/lap ahead of {second['driver']}.")
        elif paced:
            insights.append(f"Best race pace: {paced[0]['driver']} (median {secs_str(paced[0]['median'])}).")
        fl = [d for d in drivers if d["best"] is not None]
        if fl:
            fastest = min(fl, key=lambda d: d["best"])
            insights.append(f"Fastest lap: {fastest['driver']} ({secs_str(fastest['best'])}).")
        cons = [d for d in drivers if d["consistency"] is not None and d["lapsCompleted"] > 10]
        if cons:
            mc = min(cons, key=lambda d: d["consistency"])
            insights.append(f"Most consistent: {mc['driver']} (\u00b1{mc['consistency']:.3f}s between laps).")
        managed = [d for d in drivers if d["avgDeg"] is not None and sum(s["laps"] for s in d["stints"]) > 10]
        if managed:
            tm = min(managed, key=lambda d: d["avgDeg"])
            insights.append(f"Best tyre management: {tm['driver']} (~{tm['avgDeg']:+.2f}s/lap of degradation).")
        for sec, label in (("s1", "sector 1"), ("s2", "sector 2"), ("s3", "sector 3")):
            valid = [d for d in drivers if d.get(sec) is not None]
            if valid:
                bs = min(valid, key=lambda d: d[sec])
                insights.append(f"Quickest in {label}: {bs['driver']} ({bs[sec]:.3f}s).")
        movers = [d for d in drivers if d["gained"] is not None]
        if movers:
            mv = max(movers, key=lambda d: d["gained"])
            if mv["gained"] > 0:
                insights.append(f"Biggest recovery: {mv['driver']} (+{mv['gained']} places gained).")
        tops = [d for d in drivers if d["topSpeed"] is not None]
        if tops:
            ts = max(tops, key=lambda d: d["topSpeed"])
            insights.append(f"Top speed: {ts['driver']} ({ts['topSpeed']:.0f} km/h).")
        theo = [d for d in drivers if d["theoretical"] is not None]
        if theo:
            bt = min(theo, key=lambda d: d["theoretical"])
            insights.append(f"Best theoretical lap: {bt['driver']} ({secs_str(bt['theoretical'])}, sum of best sectors).")

    return jsonify({"year": year, "round": rnd, "session": code, "drivers": drivers, "insights": insights})


def secs_str(s):
    if s is None:
        return "—"
    m, rem = divmod(s, 60)
    return f"{int(m)}:{rem:06.3f}" if m >= 1 else f"{rem:.3f}"


@app.route("/api/pace")
def pace():
    """Race-pace distribution per driver (clean laps): min/Q1/median/Q3/max."""
    year = request.args.get("year", type=int)
    rnd = request.args.get("round", type=int)
    code = request.args.get("session", default="R")
    if not (year and rnd):
        return _api_error("The ?year and ?round parameters are missing")

    session = None
    try:
        session = _load_session(year, rnd, code, laps=True, telemetry=False)
        laps_df = session.laps
    except fastf1.exceptions.DataNotLoadedError:
        return _laps_unavailable_error(session)
    except Exception as exc:  # noqa: BLE001
        return _api_error(f"The session could not be loaded: {exc}", 502)

    finish_pos = {}
    if session.results is not None and not session.results.empty:
        for _, r in session.results.iterrows():
            if pd.notna(r.get("Position")):
                finish_pos[r.get("Abbreviation")] = int(r.get("Position"))

    drivers = []
    for abbr, grp in laps_df.groupby("Driver"):
        acc = grp[grp["IsAccurate"]] if "IsAccurate" in grp else grp
        secs = sorted(s for s in acc["LapTime"].dt.total_seconds().tolist() if not pd.isna(s))
        if len(secs) < 3:
            continue
        arr = np.array(secs)
        color = None
        try:
            color = fastf1.plotting.get_driver_color(abbr, session=session)
        except Exception:  # noqa: BLE001
            pass
        drivers.append({
            "driver": abbr, "color": color, "team": grp.iloc[0].get("Team"),
            "position": finish_pos.get(abbr),
            "min": round(float(arr.min()), 3), "q1": round(float(np.percentile(arr, 25)), 3),
            "median": round(float(np.median(arr)), 3), "q3": round(float(np.percentile(arr, 75)), 3),
            "max": round(float(arr.max()), 3), "count": len(secs),
        })
    drivers.sort(key=lambda d: d["median"])
    return jsonify({"year": year, "round": rnd, "session": code, "drivers": drivers})


@app.route("/api/gaps")
def gaps():
    """Gap to the race leader, per lap, per driver (race / sprint)."""
    year = request.args.get("year", type=int)
    rnd = request.args.get("round", type=int)
    code = request.args.get("session", default="R")
    if not (year and rnd):
        return _api_error("The ?year and ?round parameters are missing")

    session = None
    try:
        session = _load_session(year, rnd, code, laps=True, telemetry=False)
        laps_df = session.laps
    except fastf1.exceptions.DataNotLoadedError:
        return _laps_unavailable_error(session)
    except Exception as exc:  # noqa: BLE001
        return _api_error(f"The session could not be loaded: {exc}", 502)

    finish_pos = {}
    if session.results is not None and not session.results.empty:
        for _, r in session.results.iterrows():
            if pd.notna(r.get("Position")):
                finish_pos[r.get("Abbreviation")] = int(r.get("Position"))

    # Elapsed session time at the line for each driver each lap.
    times = {}
    for abbr, grp in laps_df.groupby("Driver"):
        d = {}
        for _, lap in grp.sort_values("LapNumber").iterrows():
            t = lap.get("Time")
            if pd.notna(t) and pd.notna(lap.get("LapNumber")):
                d[int(lap["LapNumber"])] = t.total_seconds()
        if d:
            times[abbr] = d

    if not times:
        return _api_error("No timing data for the gap chart", 404)

    all_laps = sorted({ln for d in times.values() for ln in d})
    leader = {ln: min(d[ln] for d in times.values() if ln in d) for ln in all_laps}

    drivers = []
    for abbr, d in times.items():
        color = None
        try:
            color = fastf1.plotting.get_driver_color(abbr, session=session)
        except Exception:  # noqa: BLE001
            pass
        pts = [{"lap": ln, "gap": round(d[ln] - leader[ln], 2)} for ln in sorted(d)]
        drivers.append({"driver": abbr, "color": color, "position": finish_pos.get(abbr), "points": pts})

    drivers.sort(key=lambda x: (x["position"] is None, x["position"] if x["position"] is not None else 999))
    return jsonify({"year": year, "round": rnd, "session": code, "drivers": drivers})


# --------------------------------------------------------------------------- #
# Live dashboard (timing tower for the latest / in-progress session)
# --------------------------------------------------------------------------- #
_SESSION_NAME_BY_CODE = {
    "FP1": "Practice 1", "FP2": "Practice 2", "FP3": "Practice 3",
    "Q": "Qualifying", "SQ": "Sprint Qualifying", "S": "Sprint", "R": "Race",
}
_live_cache = {"key": None, "ts": 0.0, "payload": None}


def _live_pending_payload(year, rnd, code):
    """Friendly state for a session whose data F1 hasn't published yet.

    F1 blocks the open data feeds WHILE a session runs (403 on the static
    archive and on SignalR) and publishes the files shortly after it ends, so
    the best a free app can do is say so clearly and keep retrying.
    """
    start = None
    try:
        event = season_schedule(year).get_event_by_round(rnd)
        for name in (_SESSION_NAME_BY_CODE.get(code, code), "Sprint Shootout" if code == "SQ" else None):
            if not name:
                continue
            try:
                start = event.get_session_date(name, utc=True)
                break
            except Exception:  # noqa: BLE001
                continue
    except Exception:  # noqa: BLE001
        pass
    now = pd.Timestamp.now(tz="UTC")
    live_now = False
    if start is not None:
        start = pd.Timestamp(start)
        if start.tzinfo is None:
            start = start.tz_localize("UTC")
        dur = pd.Timedelta(hours=2.5 if code == "R" else 1.5)
        if now < start - pd.Timedelta(minutes=5):
            msg = "The session has not run yet. Come back once it has finished \u2014 the data is published shortly after."
        elif now < start + dur:
            live_now = True
            msg = ("\U0001f534 Session in progress. F1 does not serve the data openly while a session runs (access is "
                   "blocked until it ends), so the timing tower will appear here automatically as soon as it is "
                   "published \u2014 usually a few minutes after the chequered flag.")
        else:
            msg = "The session has finished \u2014 waiting for F1 to publish the data (it usually takes a few minutes). This screen refreshes itself."
    else:
        msg = "There is no data for this session yet \u2014 F1 publishes it shortly after it ends. This screen refreshes itself."
    return {
        "year": year, "round": rnd, "session": code,
        "live": live_now, "pending": True, "message": msg,
        "startUtc": start.isoformat() if start is not None else None, "rows": [],
    }


@app.route("/api/live")
def live():
    import time as _time

    year = request.args.get("year", type=int)
    rnd = request.args.get("round", type=int)
    code = request.args.get("session", default="R")
    if not (year and rnd):
        return _api_error("The ?year and ?round parameters are missing")

    # Short TTL cache: the frontend polls every 15 s (per client) and a fastf1
    # load attempt is expensive — one attempt per 20 s serves everyone.
    key = f"{year}-{rnd}-{code}"
    if _live_cache["key"] == key and _time.time() - _live_cache["ts"] < 20 and _live_cache["payload"]:
        return jsonify(_live_cache["payload"])

    session = None
    try:
        session = _load_session(year, rnd, code, laps=True, telemetry=False)
        laps_df = session.laps
        if laps_df is None or laps_df.empty:
            raise fastf1.exceptions.DataNotLoadedError("no laps")
    except Exception:  # noqa: BLE001 — not published yet (live/future) or load error
        payload = _live_pending_payload(year, rnd, code)
        _live_cache.update(key=key, ts=_time.time(), payload=payload)
        return jsonify(payload)

    is_live = False
    try:
        sdate = getattr(session, "date", None)
        if sdate is not None and pd.notna(sdate):
            delta = (pd.Timestamp.now() - pd.Timestamp(sdate)).total_seconds()
            is_live = -3600 < delta < 4 * 3600
    except Exception:  # noqa: BLE001
        pass

    rows = []
    overall_best = laps_df["LapTime"].min() if not laps_df.empty else None
    for abbr, grp in laps_df.groupby("Driver"):
        grp = grp.sort_values("LapNumber")
        last = grp.iloc[-1]
        best = grp["LapTime"].min()
        color = None
        try:
            color = fastf1.plotting.get_driver_color(abbr, session=session)
        except Exception:  # noqa: BLE001
            pass
        rows.append({
            "driver": abbr, "color": color, "team": grp.iloc[0].get("Team"),
            "position": _clean(last.get("Position")),
            "lap": _clean(last.get("LapNumber")),
            "lastLap": _td_to_str(last.get("LapTime")),
            "bestLap": _td_to_str(best),
            "isOverallBest": bool(overall_best is not None and pd.notna(best) and best == overall_best),
            "compound": last.get("Compound"),
            "tyreLife": _clean(last.get("TyreLife")),
            "stops": int(grp["Stint"].nunique() - 1) if "Stint" in grp else None,
        })
    rows.sort(key=lambda r: r["position"] if r["position"] is not None else 99)
    payload = {
        "year": year, "round": rnd, "session": code,
        "event": session.event["EventName"], "live": is_live, "rows": rows,
    }
    _live_cache.update(key=key, ts=_time.time(), payload=payload)
    return jsonify(payload)


# --------------------------------------------------------------------------- #
# News (best-effort F1 headlines from a public RSS feed)
# --------------------------------------------------------------------------- #
_news_cache = {"ts": 0, "items": None}


@app.route("/api/news")
def news():
    import time
    import xml.etree.ElementTree as ET

    if _news_cache["items"] and (time.time() - _news_cache["ts"] < 600):
        return jsonify({"items": _news_cache["items"], "cached": True})

    import requests

    feeds = [
        "https://www.motorsport.com/rss/f1/news/",
        "https://www.autosport.com/rss/feed/f1",
    ]
    for url in feeds:
        try:
            r = requests.get(url, timeout=10, headers={"User-Agent": "RLO-Telemetry/1.0"})
            if r.status_code != 200:
                continue
            root = ET.fromstring(r.content)
            items = []
            for item in root.iter("item"):
                title = item.findtext("title")
                link = item.findtext("link")
                pub = item.findtext("pubDate")
                if title:
                    items.append({"title": title.strip(), "link": link, "published": pub})
                if len(items) >= 20:
                    break
            if items:
                _news_cache.update(ts=time.time(), items=items)
                return jsonify({"items": items, "source": url})
        except Exception:  # noqa: BLE001
            continue
    return _api_error(
        "The F1 news could not be fetched right now (the feed may not be reachable from "
        "this network). Try again later.", 503)


@app.route("/api/dominance")
def dominance():
    """Track 'dominance' map: which of two drivers is faster at each point of the
    lap (driver B's speed interpolated onto driver A's distance grid)."""
    year = request.args.get("year", type=int)
    rnd = request.args.get("round", type=int)
    code = request.args.get("session", default="R")
    wanted = request.args.get("drivers", default="")
    extra = request.args.get("extra", default="")
    mode = request.args.get("mode", default="speed")
    if not (year and rnd):
        return _api_error("The ?year and ?round parameters are missing")

    session = None
    try:
        session = _load_session(year, rnd, code, laps=True, telemetry=True)
        laps_df = session.laps
    except fastf1.exceptions.DataNotLoadedError:
        return _laps_unavailable_error(session)
    except Exception as exc:  # noqa: BLE001
        return _api_error(f"The session could not be loaded: {exc}", 502)
    if laps_df is None or laps_df.empty:
        return _api_error("No lap data for this session", 404)

    # Combine base-session picks with extra laps from other sessions/years.
    # Any number of laps (2+): at each point of the track the fastest one leads.
    picks = [(session, abbr, lapnum, None) for abbr, lapnum in _parse_driver_laps(wanted)]
    for e_year, e_rnd, e_code, e_abbr, e_lap in _parse_extra_laps(extra):
        try:
            e_session = _load_session(e_year, e_rnd, e_code, laps=True, telemetry=True)
        except Exception:  # noqa: BLE001
            continue
        picks.append((e_session, e_abbr, e_lap, f"{e_year} {e_code}"))
    if len(picks) < 2:
        fastest = laps_df.dropna(subset=["LapTime"]).sort_values("LapTime").drop_duplicates("Driver")
        picks = [(session, d, None, None) for d in fastest["Driver"].head(2)]
    picks = picks[:8]  # sanity cap — beyond this the map is unreadable anyway

    tels, meta = [], []
    for p_session, abbr, lapnum, tag in picks:
        try:
            lap = _pick_driver_lap(p_session.laps.pick_drivers(abbr), lapnum)
            tel = lap.get_telemetry()
        except Exception:  # noqa: BLE001
            continue
        if tel is None or tel.empty:
            continue
        color = None
        try:
            color = fastf1.plotting.get_driver_color(abbr, session=p_session)
        except Exception:  # noqa: BLE001
            pass
        tels.append(tel)
        meta.append({"driver": abbr, "color": color, "lapTime": _td_to_str(lap.get("LapTime")), "lapNumber": _clean(lap.get("LapNumber")), "tag": tag})

    if len(tels) < 2:
        return _api_error("Two drivers with telemetry are needed for the dominance map", 404)

    a = tels[0]
    dist_a = a["Distance"].to_numpy(dtype=float)
    frac_a = dist_a / dist_a[-1]
    if mode == "time":
        # Mini-sectors: split the lap into N equal-distance segments and colour
        # each by who covers it in the least TIME (the engineers' standard).
        n_seg = 25
        bounds = np.linspace(0, 1, n_seg + 1)
        seg_times = []
        for tel in tels:
            d = tel["Distance"].to_numpy(dtype=float)
            tt = tel["Time"].dt.total_seconds().to_numpy(dtype=float)
            seg_times.append(np.diff(np.interp(bounds, d / d[-1], tt)))
        seg_winner = np.argmin(np.vstack(seg_times), axis=0)
        seg_idx = np.clip((frac_a * n_seg).astype(int), 0, n_seg - 1)
        leader_full = seg_winner[seg_idx]
    else:
        # Speed dominance: fastest car at each point of the track (all speeds
        # interpolated onto the first lap's grid at the same fraction of lap).
        speeds = [a["Speed"].to_numpy(dtype=float)]
        for b in tels[1:]:
            dist_b = b["Distance"].to_numpy(dtype=float)
            speeds.append(np.interp(frac_a, dist_b / dist_b[-1], b["Speed"].to_numpy(dtype=float)))
        leader_full = np.argmax(np.vstack(speeds), axis=0)

    step = max(1, len(dist_a) // 700)
    idx = slice(None, None, step)
    # Corner markers (X/Y) so the dominance map can label the turns.
    corners = []
    try:
        ci = session.get_circuit_info()
        for _, c in ci.corners.iterrows():
            corners.append({
                "x": round(float(c["X"]), 1), "y": round(float(c["Y"]), 1),
                "label": f"{int(c['Number'])}{c['Letter'] or ''}",
            })
    except Exception:  # noqa: BLE001
        pass
    return jsonify({
        "year": year, "round": rnd, "session": code,
        "drivers": meta,
        "x": [round(float(v), 1) for v in a["X"].to_numpy()[idx]],
        "y": [round(float(v), 1) for v in a["Y"].to_numpy()[idx]],
        "distance": [round(float(v), 1) for v in dist_a[idx]],  # lap distance per x/y point
        "leader": [int(v) for v in leader_full[idx]],  # index into drivers[]
        "mode": mode,
        "corners": corners,
    })


_COMPRESSIBLE = ("application/json", "text/", "application/javascript", "image/svg+xml")


@app.after_request
def _compress(response):
    """Gzip text responses: a session's laps shrink to about a tenth."""
    if (response.status_code != 200 or "Content-Encoding" in response.headers
            or "Content-Range" in response.headers
            or not (response.mimetype or "").startswith(_COMPRESSIBLE)
            or not request.accept_encodings["gzip"]):
        return response
    response.direct_passthrough = False
    body = response.get_data()
    if len(body) < 1024:
        return response
    response.set_data(gzip.compress(body, compresslevel=5, mtime=0))
    response.headers["Content-Encoding"] = "gzip"
    response.vary.add("Accept-Encoding")
    etag, _weak = response.get_etag()
    if etag:
        response.set_etag(etag, weak=True)      # same content, other bytes
    return response


if __name__ == "__main__":
    # PORT is the convention on most hosts (HuggingFace Spaces sets 7860).
    port = int(os.environ.get("PORT") or os.environ.get("F1IH_PORT") or 8000)
    host = os.environ.get("F1IH_HOST", "127.0.0.1")
    log.info("RLO Telemetry running -> http://%s:%d", host, port)
    app.run(host=host, port=port, debug=False, threaded=True)
