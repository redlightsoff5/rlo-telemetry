"""Session-analysis API for the redesigned RLO·TELEMETRY.

One session load feeds many analyses. Each endpoint returns a *complete* dataset
for a section of the UI — so switching a filter, re-sorting a table or toggling
drivers is pure client work and never another FastF1 round-trip.

Every payload carries a ``methodology`` block: source, filtering, calculation,
assumptions and limitations. That block is what the ⓘ buttons in the UI show.
"""

from __future__ import annotations

from collections import OrderedDict
from copy import deepcopy

import logging
import threading

import numpy as np
import pandas as pd
from flask import Blueprint, jsonify, request

import fastf1.exceptions
from lap_analysis import LapAnalysisService
from race_trace import build_race_trace
from comparison import (
    ComparisonRequest,
    ComparisonService,
    ComparisonValidationError,
    LapRef,
    SessionRef,
    _driver_details,
    _resolve_lap,
    canonical_event_key,
    comparison_cache_key,
)
from section_ranking import (
    RULES as SECTION_RULES,
    car_from_lap,
    choose_reference,
    effective_corners,
    parse_section_request,
    section_ranking_payload,
    segment_catalogue,
)
from dominance import DOMINANCE, dominance_payload

from core import (
    COMPOUND_SHORT,
    SessionNotStarted,
    api_error,
    clean,
    compound_color,
    driver_colors,
    event_meta,
    laps_unavailable_error,
    load_session,
    num,
    payload_cache_get,
    payload_cache_put,
    secs_to_str,
    session_is_provisional,
    session_kind,
    td_to_seconds,
)
from metrics import (
    FULL_THROTTLE_PCT,
    MIN_DEG_SAMPLES,
    derived_accelerations,
    MIN_LAPS_DISTRIBUTION,
    MIN_LONG_RUN_LAPS,
    RUN_BAND,
    stint_catalogue,
    PACE_THRESHOLD,
    clean_laps,
    detect_stints,
    dist_stats,
    fuel_coefficient,
    fuel_correct_stint,
    driving_state,
    driving_state_bases,
    estimate_lift_and_coast,
    lap_context,
    race_context,
    full_throttle_share,
    telemetry_quality,
    DRIVING_STATE,
    LIFT_AND_COAST,
    ideal_lap,
    kde,
    lap_frame,
    lap_payload,
    linear_slope,
    adaptive_mini_sector_count,
    mini_sector_dominance,
    order_by_results,
    team_aggregate,
)

from energy import (
    ENERGY_MODEL_VERSION,
    ENERGY_REQUIRED_CHANNELS,
    ENERGY_THRESHOLDS,
    STATE_LABELS,
    analyse_driver_lap,
    lap_energy_eligibility,
    methodology as energy_methodology,
    prepare_session,
)
from regulatory_energy import REGULATION_VERSION, get_energy_regulation, regulation_card, rules_2027

bp = Blueprint("v2", __name__, url_prefix="/api/v2")

# The telemetry workspace compares as many cars as the session has. 22 is the
# size of a modern grid; it is a ceiling on the request, not a design limit.
MAX_COMPARE_DRIVERS = 22


# --------------------------------------------------------------------------- #
# Request plumbing
# --------------------------------------------------------------------------- #
def _args():
    year = request.args.get("year", type=int)
    rnd = request.args.get("round", type=int)
    code = (request.args.get("session") or "R").upper()
    return year, rnd, code


def _cache_key(name: str) -> str:
    extra = "&".join(f"{k}={v}" for k, v in sorted(request.args.items()))
    return f"{name}?{extra}"


# Telemetry for one lap is the expensive call in the whole app: FastF1 merges
# car data with position data and integrates the distance channel every time.
# A 22-car comparison asks for the same 22 laps twice — once for the channels,
# once for the dominance map — so the result is memoised for the request pair.
_TEL_CACHE: OrderedDict[tuple, object] = OrderedDict()
_TEL_CACHE_MAX = 64


def _lap_telemetry(session, abbr, lap_no, key):
    """The telemetry of one lap, or (None, None) when it cannot be used.

    Returns ``(lap, telemetry)``. A lap whose trace is too short or has no
    distance channel is unusable for any distance-synchronised comparison, and
    saying so here means every caller drops the same laps for the same reason.

    An explicitly requested lap that does not exist raises instead. Quietly
    answering with the fastest lap would put a different lap than the one asked
    for behind the same label, which is the one thing a telemetry comparison
    cannot do — and it would disagree with the canonical POST service, which
    already refuses. ``lap_no=None`` means "no lap was specified", so resolving
    the fastest there is the answer to the question, not a substitution.
    """
    cache_key = (key, abbr, lap_no)
    hit = _TEL_CACHE.get(cache_key)
    if hit is not None:
        _TEL_CACHE.move_to_end(cache_key)
        return hit

    result = (None, None)
    d_laps = session.laps.pick_drivers(abbr)
    if d_laps is not None and not d_laps.empty:
        lap = None
        if lap_no:
            sub = d_laps[d_laps["LapNumber"] == lap_no]
            if sub.empty:
                raise ComparisonValidationError(
                    f"Lap {lap_no} for {abbr} does not exist in this session.",
                    code="manual_lap_not_found", status=422,
                    details={"driver": abbr, "requestedLapNumber": lap_no},
                )
            lap = sub.iloc[0]
        if lap is None:
            lap = d_laps.pick_fastest()
        try:
            tel = lap.get_telemetry()
        except Exception:  # noqa: BLE001
            tel = None
        if tel is not None and not tel.empty and "Distance" in tel:
            dist = tel["Distance"].to_numpy(dtype=float)
            if dist.size >= 20 and dist[-1] > 0:
                result = (lap, tel)

    _TEL_CACHE[cache_key] = result
    _TEL_CACHE.move_to_end(cache_key)
    while len(_TEL_CACHE) > _TEL_CACHE_MAX:
        _TEL_CACHE.popitem(last=False)
    return result


def _parse_lap_pick(item):
    """``ABBR`` or ``ABBR:LAP`` -> ``(abbr, lap_no or None)``.

    A lap token that is present but not a positive integer is a malformed
    request, not a request for the fastest lap.
    """
    abbr, _, lap_txt = item.partition(":")
    abbr = abbr.strip().upper()
    lap_txt = lap_txt.strip()
    if not lap_txt:
        return abbr, None
    try:
        lap_no = int(lap_txt)
    except ValueError:
        lap_no = 0
    if lap_no <= 0:
        raise ComparisonValidationError(
            f"Invalid lap number for {abbr}: {lap_txt!r}.",
            code="invalid_lap_number", status=400,
            details={"driver": abbr, "requestedLapNumber": lap_txt},
        )
    return abbr, lap_no


def _prepare(code_default=None, *, telemetry=False, weather=False):
    """Load the session and build the normalised lap frame.

    Returns ``(ctx, error_response)`` — exactly one of the two is None.
    """
    year, rnd, code = _args()
    if not (year and rnd):
        return None, api_error("The ?year and ?round parameters are missing")
    session = None
    try:
        session = load_session(year, rnd, code, laps=True, telemetry=telemetry, weather=weather)
    except SessionNotStarted as exc:
        return None, api_error(str(exc), 404)
    except fastf1.exceptions.DataNotLoadedError:
        return None, laps_unavailable_error(session)
    except Exception as exc:  # noqa: BLE001
        return None, api_error(f"The session could not be loaded: {exc}", 502)
    try:
        df = lap_frame(session)
    except fastf1.exceptions.DataNotLoadedError:
        # The load "succeeded" without laps: the same situation as above, and it
        # deserves the same explanation rather than a raw library message.
        return None, laps_unavailable_error(session)
    except Exception as exc:  # noqa: BLE001
        return None, api_error(f"The laps could not be processed: {exc}", 502)
    if df.empty:
        return None, laps_unavailable_error(session)
    kind = session_kind(code)
    colors = driver_colors(sorted(df["Driver"].dropna().unique()), session)
    ctx = {
        "session": session, "df": df, "kind": kind, "year": year, "round": rnd,
        "code": code, "colors": colors,
        "meta": event_meta(session, year, rnd, code),
    }
    return ctx, None


def _cached(name, builder):
    """Serve a computed payload from cache unless the session may still change."""
    key = _cache_key(name)
    hit = payload_cache_get(key)
    if hit is not None:
        return jsonify(hit)
    try:
        ctx, err = builder()
    except ComparisonValidationError as exc:
        # An explicitly requested lap that does not exist is the caller's to
        # fix, and it must never be cached as if it were an answer.
        return jsonify(exc.payload()), exc.status
    if err is not None:
        return err
    payload, session = ctx
    if not session_is_provisional(session):
        payload_cache_put(key, payload)
    return jsonify(payload)


def _driver_meta(ctx, abbr, grp):
    info = ctx["colors"].get(abbr, {})
    return {
        "driver": abbr,
        "team": grp.iloc[0].get("Team"),
        "color": info.get("color"),
        "styleIndex": info.get("styleIndex", 0),
    }


# --------------------------------------------------------------------------- #
# 1. Session overview — KPIs, insights, snapshot
# --------------------------------------------------------------------------- #
@bp.route("/overview")
def overview():
    def build():
        ctx, err = _prepare(weather=True)
        if err:
            return None, err
        session, df, kind = ctx["session"], ctx["df"], ctx["kind"]
        cleaned, report = clean_laps(df, kind)

        # ---- KPI: fastest lap (observed) --------------------------------- #
        kpis = []
        timed = df[df["secs"].notna() & ~df["isDeleted"]]
        fastest_row = timed.loc[timed["secs"].idxmin()] if not timed.empty else None
        session_best = num(fastest_row["secs"], 3) if fastest_row is not None else None
        if fastest_row is not None:
            kpis.append({
                "id": "fastestLap", "label": "Fastest lap",
                "value": secs_to_str(session_best), "unit": None,
                "driver": fastest_row["Driver"], "team": fastest_row.get("Team"),
                "color": ctx["colors"].get(fastest_row["Driver"], {}).get("color"),
                "note": f"L{int(fastest_row['LapNumber'])}" if pd.notna(fastest_row.get("LapNumber")) else None,
                "kind": "observed",
            })

        # ---- KPI: best median pace, by team (pooled laps) ----------------- #
        driver_samples = []
        for abbr, grp in cleaned.groupby("Driver"):
            driver_samples.append({
                "driver": abbr, "team": grp.iloc[0].get("Team"),
                "color": ctx["colors"].get(abbr, {}).get("color"),
                "laps": grp["secs"].tolist(),
            })
        teams = team_aggregate(driver_samples)
        if teams:
            best_team = teams[0]
            kpis.append({
                "id": "medianPace", "label": "Best median pace",
                "value": secs_to_str(best_team["stats"]["median"]), "unit": None,
                "driver": best_team["team"], "team": best_team["team"],
                "color": best_team["color"],
                "note": f"{best_team['stats']['n']} laps · {' / '.join(best_team['drivers'])}",
                "kind": "derived",
            })

        # ---- KPI: speed trap (observed, may genuinely be absent) ---------- #
        st = df[df["SpeedST"].notna()] if "SpeedST" in df else df.iloc[0:0]
        if not st.empty:
            top = st.loc[st["SpeedST"].idxmax()]
            kpis.append({
                "id": "topSpeed", "label": "Speed trap",
                "value": num(top["SpeedST"], 0), "unit": "km/h",
                "driver": top["Driver"], "team": top.get("Team"),
                "color": ctx["colors"].get(top["Driver"], {}).get("color"),
                "note": "Measured on track (SpeedST)", "kind": "observed",
            })
        else:
            kpis.append({
                "id": "topSpeed", "label": "Speed trap", "value": None, "unit": "km/h",
                "driver": None, "team": None, "color": None,
                "note": "No speed trap measurement in this session", "kind": "observed",
            })

        # ---- KPI: most laps ---------------------------------------------- #
        counts = df.groupby("Driver").size().sort_values(ascending=False)
        if not counts.empty:
            abbr = counts.index[0]
            kpis.append({
                "id": "mostLaps", "label": "Most laps",
                "value": int(counts.iloc[0]), "unit": "laps",
                "driver": abbr, "team": df[df["Driver"] == abbr].iloc[0].get("Team"),
                "color": ctx["colors"].get(abbr, {}).get("color"),
                "note": None, "kind": "observed",
            })

        # ---- KPI: conditions --------------------------------------------- #
        conditions = _conditions(session)
        if conditions.get("trackTemp") is not None:
            kpis.append({"id": "trackTemp", "label": "Track temp.",
                         "value": conditions["trackTemp"], "unit": "°C",
                         "driver": None, "team": None, "color": None,
                         "note": conditions.get("trackTempRange"), "kind": "observed"})
        if conditions.get("airTemp") is not None:
            kpis.append({"id": "airTemp", "label": "Air temp.",
                         "value": conditions["airTemp"], "unit": "°C",
                         "driver": None, "team": None, "color": None,
                         "note": "Rain recorded" if conditions.get("rain") else None,
                         "kind": "observed"})

        payload = {
            **ctx["meta"],
            "kpis": kpis,
            "conditions": conditions,
            "insights": _insights(ctx, cleaned, teams, session_best),
            "snapshot": _snapshot(ctx, cleaned, teams, session_best),
            "filtering": report,
            "counts": {
                "drivers": int(df["Driver"].nunique()),
                "laps": int(len(df)),
                "cleanLaps": int(report["kept"]),
                "compounds": sorted({str(c) for c in df["Compound"].dropna().unique()}),
            },
            "provisional": session_is_provisional(session),
            "methodology": _methodology_overview(ctx, report),
        }
        return (payload, session), None

    return _cached("overview", build)


def _conditions(session) -> dict:
    """Weather summary. Absent readings stay absent."""
    out = {"airTemp": None, "trackTemp": None, "humidity": None, "wind": None,
           "rain": None, "trackTempRange": None}
    try:
        wx = session.weather_data
    except Exception:  # noqa: BLE001 - weather that never loaded is simply absent
        return out
    if wx is None or getattr(wx, "empty", True):
        return out
    try:
        out["airTemp"] = num(wx["AirTemp"].mean(), 1)
        out["trackTemp"] = num(wx["TrackTemp"].mean(), 1)
        out["humidity"] = num(wx["Humidity"].mean(), 0)
        out["wind"] = num(wx["WindSpeed"].max(), 1)
        out["rain"] = bool(wx["Rainfall"].any())
        lo, hi = num(wx["TrackTemp"].min(), 1), num(wx["TrackTemp"].max(), 1)
        if lo is not None and hi is not None:
            out["trackTempRange"] = f"{lo:.1f} → {hi:.1f} °C"
    except Exception:  # noqa: BLE001
        pass
    return out


def _track_evolution(df: pd.DataFrame, kind: str) -> dict | None:
    """How the achievable pace moves as the session runs.

    Windows of equal wall-clock length; each reports the best and median clean
    lap set inside it. Reported only when there is enough spread to mean
    anything — a five-lap qualifying run is not an evolution curve.
    """
    cleaned, _ = clean_laps(df, kind)
    if cleaned.empty or "LapStartTime" not in cleaned:
        return None
    d = cleaned.dropna(subset=["LapStartTime"]).copy()
    if len(d) < 12:
        return None
    d["minute"] = d["LapStartTime"].dt.total_seconds() / 60
    t0, t1 = float(d["minute"].min()), float(d["minute"].max())
    if t1 - t0 < 10:
        return None
    n = 10
    edges = np.linspace(t0, t1, n + 1)
    windows = []
    for i in range(n):
        last = i == n - 1
        w = d[(d["minute"] >= edges[i]) & ((d["minute"] <= edges[i + 1]) if last else (d["minute"] < edges[i + 1]))]
        if w.empty:
            continue
        best = w.loc[w["secs"].idxmin()]
        windows.append({
            "minute": num((edges[i] + edges[i + 1]) / 2, 1),
            "best": num(best["secs"], 3),
            "median": num(w["secs"].median(), 3),
            "driver": best["Driver"],
            "n": int(len(w)),
        })
    if len(windows) < 3:
        return None
    first, best_overall = windows[0]["best"], min(w["best"] for w in windows)
    return {
        "windows": windows,
        "improvementSec": num(first - best_overall, 3),
        "improvementPct": num((first - best_overall) / first * 100, 2),
    }


def _insights(ctx, cleaned, teams, session_best) -> list[dict]:
    """Deterministic, rule-based conclusions. No claim without a number behind it."""
    out = []
    df = ctx["df"]

    if len(teams) >= 2:
        best, second = teams[0], teams[1]
        gap = num(second["stats"]["median"] - best["stats"]["median"], 3)
        out.append({
            "id": "bestMedian",
            "text": f"{best['team']} sets the best median pace, {gap:+.3f} s/lap ahead of {second['team']}.",
            "how": "Median of the representative laps of the team's two cars, pooled into a single sample.",
            "metric": num(best["stats"]["median"], 3),
        })

    consistent = [t for t in teams if t["stats"].get("iqr") is not None and t["stats"]["n"] >= 6]
    if len(consistent) >= 2:
        tight = min(consistent, key=lambda t: t["stats"]["iqr"])
        out.append({
            "id": "consistency",
            "text": f"{tight['team']} shows the smallest pace variation: {tight['stats']['iqr']:.3f} s across the middle 50 % of their laps ({tight['stats']['n']} laps).",
            "how": "Computed as the 75th minus the 25th percentile of the representative laps. Robust to a lap ruined by traffic.",
            "metric": tight["stats"]["iqr"],
        })

    sector_loss = _sector_weakness(ctx, cleaned)
    if sector_loss:
        out.append(sector_loss)

    if "SpeedST" in df:
        st = df[df["SpeedST"].notna()]
        if not st.empty:
            best_st = st.loc[st["SpeedST"].idxmax()]
            others = st.groupby("Driver")["SpeedST"].max().sort_values(ascending=False)
            if len(others) >= 2:
                top_val = float(others.iloc[0])
                tied = [d for d, v in others.items() if float(v) == top_val]
                if len(tied) > 1:
                    text = (f"{' and '.join(tied[:3])} share the session's highest speed trap: "
                            f"{top_val:.0f} km/h.")
                else:
                    delta = num(top_val - float(others.iloc[1]), 1)
                    text = (f"{best_st['Driver']} recorded the highest speed trap: {top_val:.0f} km/h, "
                            f"{delta:+.1f} km/h sobre {others.index[1]}.")
                out.append({
                    "id": "speedTrap", "text": text,
                    "how": "Maximum SpeedST (a fixed measuring point on the circuit) across all of the driver's laps. Timing publishes this reading rounded to the km/h, so ties are real.",
                    "metric": num(top_val, 1),
                })

    evo = _track_evolution(df, ctx["kind"])
    if evo and evo["improvementSec"] and evo["improvementSec"] > 0.15:
        out.append({
            "id": "trackEvolution",
            "text": f"The track improved by about {evo['improvementSec']:.2f} s ({evo['improvementPct']:.1f} %) between the start and the session's best moment.",
            "how": "Best clean lap of the first time window against the best of the whole session, in windows of equal length.",
            "metric": evo["improvementSec"],
        })

    # Compound context: only when more than one was actually used.
    comp_best = {}
    for comp, grp in cleaned.groupby("Compound"):
        if isinstance(comp, str) and not grp.empty:
            comp_best[comp] = num(grp["secs"].min(), 3)
    if len(comp_best) >= 2 and session_best:
        ordered = sorted(comp_best.items(), key=lambda kv: kv[1])
        gap = num(ordered[1][1] - ordered[0][1], 3)
        out.append({
            "id": "compounds",
            "text": f"The best time on {ordered[0][0].lower()} is {gap:+.3f} s quicker than on {ordered[1][0].lower()}.",
            "how": "Best representative lap recorded on each compound in this session.",
            "metric": gap,
        })

    return out[:5]


def _sector_weakness(ctx, cleaned) -> dict | None:
    """Which team loses the most, and in which sector, relative to the best."""
    cols = ("Sector1Time", "Sector2Time", "Sector3Time")
    if not all(c in cleaned for c in cols):
        return None
    best_sector = {}
    for i, col in enumerate(cols, start=1):
        vals = cleaned[col].dropna()
        if vals.empty:
            return None
        best_sector[i] = float(vals.min().total_seconds())
    worst = None
    for team, grp in cleaned.groupby("Team"):
        if not isinstance(team, str) or len(grp) < 3:
            continue
        for i, col in enumerate(cols, start=1):
            vals = grp[col].dropna()
            if vals.empty:
                continue
            loss = float(vals.min().total_seconds()) - best_sector[i]
            share = loss / best_sector[i]
            if worst is None or share > worst["share"]:
                worst = {"team": team, "sector": i, "loss": loss, "share": share}
    if not worst or worst["loss"] < 0.05:
        return None
    return {
        "id": "sectorLoss",
        "text": f"{worst['team']} loses the most, relatively, in S{worst['sector']}: {worst['loss']:+.3f} s against the session's best sector.",
        "how": "The team's best sector against the outright best sector, in proportion to the sector time. Representative laps only.",
        "metric": num(worst["loss"], 3),
    }


def _snapshot(ctx, cleaned, teams, session_best) -> dict:
    """Three compact previews that act as entry points to the deep sections."""
    pace = []
    for abbr, grp in cleaned.groupby("Driver"):
        stats = dist_stats(grp["secs"].tolist())
        if not stats:
            continue
        pace.append({
            **_driver_meta(ctx, abbr, grp),
            "median": stats["median"], "best": stats["min"], "n": stats["n"],
            "bestDelta": num(stats["min"] - session_best, 3) if session_best else None,
        })
    pace.sort(key=lambda r: r["median"])
    if pace:
        # The list is ranked by median, so the headline number must be the gap
        # in median pace — mixing in a best-lap delta would rank one thing and
        # display another.
        lead = pace[0]["median"]
        for r in pace:
            r["delta"] = num(r["median"] - lead, 3)

    sectors = []
    for i, col in enumerate(("Sector1Time", "Sector2Time", "Sector3Time"), start=1):
        if col not in cleaned:
            continue
        vals = cleaned[cleaned[col].notna()]
        if vals.empty:
            continue
        row = vals.loc[vals[col].idxmin()]
        sectors.append({
            "sector": i, "driver": row["Driver"],
            "color": ctx["colors"].get(row["Driver"], {}).get("color"),
            "seconds": td_to_seconds(row[col]),
        })

    speed = []
    df = ctx["df"]
    if "SpeedST" in df:
        best = df.dropna(subset=["SpeedST"]).groupby("Driver").agg(
            speed=("SpeedST", "max"), team=("Team", "first")).sort_values("speed", ascending=False)
        top = best["speed"].iloc[0] if not best.empty else None
        for abbr, row in best.head(5).iterrows():
            speed.append({
                "driver": abbr, "team": row["team"],
                "color": ctx["colors"].get(abbr, {}).get("color"),
                "speed": num(row["speed"], 0),
                "delta": num(row["speed"] - top, 0) if top else None,
            })

    return {"pace": pace[:5], "sectors": sectors, "speed": speed}


def _methodology_overview(ctx, report) -> dict:
    return {
        "source": "FastF1 \u2014 official F1 timing (laps, sectors, speed traps) and session weather data.",
        "filtering": (
            f"Representative laps: laps with no time, pit in/out laps, deleted laps, laps under "
            f"SC/VSC/red flag, laps under yellow, and anything above "
            f"{report['threshold']:.0%} of the {report['basis']} are discarded."
        ),
        "calculation": "The fastest-lap and speed-trap KPIs are direct measurements. Median pace pools the laps of each team's two cars into a single sample.",
        "assumptions": "The remaining laps are assumed to be representative attempts; traffic cannot be detected reliably from public data.",
        "limitations": "In practice the cars carry different and unknown fuel loads, so median pace is not directly comparable between teams running different programmes.",
    }


# --------------------------------------------------------------------------- #
# 2. Pace — distribution, consistency, progression, evolution
# --------------------------------------------------------------------------- #
@bp.route("/pace")
def pace():
    def build():
        ctx, err = _prepare()
        if err:
            return None, err
        session, df, kind = ctx["session"], ctx["df"], ctx["kind"]
        cleaned, report = clean_laps(df, kind)
        if cleaned.empty:
            return None, api_error(
                "There are not enough representative laps in this session to analyse pace.", 404)

        session_best = num(cleaned["secs"].min(), 3)
        order = order_by_results(session, sorted(cleaned["Driver"].unique()))
        rank = {a: i for i, a in enumerate(order)}

        drivers = []
        for abbr, grp in cleaned.groupby("Driver"):
            secs = grp["secs"].tolist()
            if len(secs) < MIN_LAPS_DISTRIBUTION:
                continue
            stats = dist_stats(secs)
            laps = [lap_payload(r, session, benchmark=session_best) for _, r in grp.iterrows()]
            laps.sort(key=lambda l: l["lap"] or 0)
            drivers.append({
                **_driver_meta(ctx, abbr, grp),
                "position": rank.get(abbr),
                "stats": stats,
                "kde": kde(secs),
                "laps": laps,
                "delta": num(stats["min"] - session_best, 3),
                "medianDelta": num(stats["median"] - session_best, 3),
                "compounds": sorted({l["compound"] for l in laps if l["compound"]}),
            })
        drivers.sort(key=lambda d: d["stats"]["median"])

        team_rows = team_aggregate([
            {"driver": d["driver"], "team": d["team"], "color": d["color"],
             "laps": [l["seconds"] for l in d["laps"]]}
            for d in drivers
        ])
        teams = []
        for t in team_rows:
            teams.append({
                "team": t["team"], "color": t["color"], "drivers": t["drivers"],
                "stats": t["stats"], "kde": kde(t["values"]),
                "delta": num(t["stats"]["min"] - session_best, 3),
                "medianDelta": num(t["stats"]["median"] - session_best, 3),
                # Per-lap detail so the team view keeps compound colours.
                "laps": sorted(
                    [l for d in drivers if d["team"] == t["team"] for l in d["laps"]],
                    key=lambda l: l["lap"] or 0),
            })

        payload = {
            **ctx["meta"],
            "sessionBest": session_best,
            "sessionBestLabel": secs_to_str(session_best),
            "drivers": drivers,
            "teams": teams,
            "consistency": _consistency_rows(drivers, teams, session_best),
            "progression": _progression(ctx, session_best),
            "evolution": _track_evolution(df, kind),
            "filtering": report,
            "compoundsUsed": sorted({c for d in drivers for c in d["compounds"]}),
            "methodology": {
                "source": "Lap times from official F1 timing via FastF1.",
                "filtering": (
                    f"Representative laps: no time, pit in/out, deleted, SC/VSC/red and yellow are "
                    f"left out. Anything above {report['threshold']:.0%} of the "
                    f"{report['basis']} is also discarded "
                    f"({report['cutoff']:.3f} s)." if report.get("cutoff") else "Representative laps."
                ),
                "calculation": "Per driver, the median, the best lap and the middle 50 % of their laps (25th to 75th percentile) are published, plus every individual lap. In the team view the laps of both cars are pooled into a single sample \u2014 it is not the mean of two medians.",
                "assumptions": "Every lap that passes the filter counts as a representative attempt by the car.",
                "limitations": "Traffic and tows cannot be detected from public data; in practice the fuel loads are unknown and differ between teams.",
            },
        }
        return (payload, session), None

    return _cached("pace", build)


def _consistency_rows(drivers, teams, session_best):
    """Peak pace vs consistency, for both the driver and team views.

    Peak = best representative lap delta. Consistency = IQR of the sample.
    Median lines let the scatter be read as four regions without labelling any
    of them "good" or "bad".
    """
    def rows(items, key):
        out = []
        for it in items:
            st = it["stats"]
            if st.get("iqr") is None or st["n"] < MIN_LAPS_DISTRIBUTION:
                continue
            out.append({
                "id": it[key], "label": it[key],
                "team": it.get("team", it[key]),
                "color": it.get("color"),
                "styleIndex": it.get("styleIndex", 0),
                "peak": num(st["min"] - session_best, 3),
                "consistency": st["iqr"],
                "median": st["median"],
                "medianDelta": num(st["median"] - session_best, 3),
                "best": st["min"],
                "std": st.get("std"),
                "n": st["n"],
            })
        return out

    d_rows, t_rows = rows(drivers, "driver"), rows(teams, "team")

    def axes(rs):
        if not rs:
            return None
        return {
            "peakMedian": num(float(np.median([r["peak"] for r in rs])), 3),
            "consistencyMedian": num(float(np.median([r["consistency"] for r in rs])), 3),
        }

    return {"drivers": d_rows, "teams": t_rows,
            "driversAxes": axes(d_rows), "teamsAxes": axes(t_rows)}


def _progression(ctx, session_best):
    """Every lap, categorised — the lap-progression chart shows what was excluded
    rather than hiding it."""
    df, session = ctx["df"], ctx["session"]
    kind = ctx["kind"]
    cleaned, _ = clean_laps(df, kind)
    clean_index = set(cleaned.index)
    out = []
    for abbr, grp in df.groupby("Driver"):
        pts = []
        for idx, r in grp.sort_values("LapNumber").iterrows():
            if pd.isna(r.get("secs")):
                continue
            if idx in clean_index:
                cat = "clean"
            elif r["isPit"]:
                cat = "pit"
            elif r["isDeleted"]:
                cat = "deleted"
            elif r["isNeutral"]:
                cat = "neutral"
            elif r["hasYellow"]:
                cat = "yellow"
            else:
                cat = "offpace"
            p = lap_payload(r, session, benchmark=session_best)
            p["category"] = cat
            p["minute"] = num(r["LapStartTime"].total_seconds() / 60, 2) if pd.notna(r.get("LapStartTime")) else None
            pts.append(p)
        if pts:
            out.append({**_driver_meta(ctx, abbr, grp), "laps": pts})
    out.sort(key=lambda d: d["driver"])
    return out


# --------------------------------------------------------------------------- #
# 3. Sectors & timing
# --------------------------------------------------------------------------- #
@bp.route("/sectors")
def sectors():
    def build():
        ctx, err = _prepare()
        if err:
            return None, err
        session, df, kind = ctx["session"], ctx["df"], ctx["kind"]
        cleaned, report = clean_laps(df, kind)
        if cleaned.empty:
            return None, api_error("There are no representative laps for the sector analysis.", 404)

        cols = ("Sector1Time", "Sector2Time", "Sector3Time")
        best_sector = {}
        for i, col in enumerate(cols, start=1):
            if col in cleaned:
                vals = cleaned[col].dropna()
                best_sector[i] = num(vals.min().total_seconds(), 3) if not vals.empty else None
            else:
                best_sector[i] = None
        session_best = num(cleaned["secs"].min(), 3)

        rows, distributions = [], {1: [], 2: [], 3: []}
        for abbr, grp in cleaned.groupby("Driver"):
            meta = _driver_meta(ctx, abbr, grp)
            ideal = ideal_lap(grp)
            row = {
                **meta,
                "s1": ideal["s1"], "s2": ideal["s2"], "s3": ideal["s3"],
                "s1Lap": ideal["s1Lap"], "s2Lap": ideal["s2Lap"], "s3Lap": ideal["s3Lap"],
                "fastest": ideal["fastest"],
                "ideal": ideal["ideal"],
                "potential": ideal["potential"],
                "sameLap": ideal["sameLap"],
                "delta": num(ideal["fastest"] - session_best, 3) if ideal["fastest"] else None,
                "n": int(len(grp)),
            }
            for i in (1, 2, 3):
                v, best = row[f"s{i}"], best_sector.get(i)
                row[f"s{i}Delta"] = num(v - best, 3) if (v is not None and best is not None) else None
            rows.append(row)

            for i, col in enumerate(cols, start=1):
                if col not in grp:
                    continue
                vals = grp[grp[col].notna()]
                if vals.empty:
                    continue
                samples = [
                    {
                        "seconds": td_to_seconds(r[col]),
                        "lap": int(r["LapNumber"]) if pd.notna(r.get("LapNumber")) else None,
                        "compound": r.get("Compound") if isinstance(r.get("Compound"), str) else None,
                        "compoundColor": compound_color(r.get("Compound"), session) if isinstance(r.get("Compound"), str) else None,
                        "tyreAge": num(r.get("tyreAge"), 0),
                    }
                    for _, r in vals.iterrows()
                ]
                secs = [s["seconds"] for s in samples if s["seconds"] is not None]
                stats = dist_stats(secs)
                if not stats:
                    continue
                distributions[i].append({
                    **meta, "stats": stats, "kde": kde(secs), "samples": samples,
                    "delta": num(stats["min"] - best_sector[i], 3) if best_sector.get(i) else None,
                })
        rows.sort(key=lambda r: r["fastest"] if r["fastest"] is not None else 9e9)
        for i in (1, 2, 3):
            distributions[i].sort(key=lambda d: d["stats"]["median"])

        payload = {
            **ctx["meta"],
            "bestSector": best_sector,
            "sessionBest": session_best,
            "rows": rows,
            "distributions": {str(k): v for k, v in distributions.items()},
            "timing": _timing_tables(ctx, cleaned, df),
            "filtering": report,
            "methodology": {
                "source": "Sector times and trap speeds from official F1 timing via FastF1.",
                "filtering": "Representative laps only (the same filter as in Pace). Sectors with no measurement are shown as \u201c\u2014\u201d, never as zero.",
                "calculation": "Sector matrix: each driver's personal best sector and its gap to the session's outright best sector. Ideal lap = the driver's best S1 + best S2 + best S3, which almost always come from different laps.",
                "assumptions": "A sector is valid if timing published its time; no missing sector is reconstructed.",
                "limitations": "The ideal lap is theoretical: nobody drove it. It is a performance ceiling, not a result.",
            },
        }
        return (payload, session), None

    return _cached("sectors", build)


def _timing_tables(ctx, cleaned, df):
    """Two deliberately different tables.

    ``fastestLap`` keeps every column on the SAME lap, so sector times and
    speeds are internally consistent. ``sessionBest`` mixes laps by design and
    says so.
    """
    session = ctx["session"]
    snapshot = []
    for abbr, grp in cleaned.groupby("Driver"):
        timed = grp[grp["secs"].notna()]
        if timed.empty:
            continue
        r = timed.loc[timed["secs"].idxmin()]
        compound = r.get("Compound") if isinstance(r.get("Compound"), str) else None
        snapshot.append({
            **_driver_meta(ctx, abbr, grp),
            "lap": int(r["LapNumber"]) if pd.notna(r.get("LapNumber")) else None,
            "seconds": num(r["secs"], 3),
            "time": secs_to_str(num(r["secs"], 3)),
            "s1": td_to_seconds(r.get("Sector1Time")),
            "s2": td_to_seconds(r.get("Sector2Time")),
            "s3": td_to_seconds(r.get("Sector3Time")),
            "speedI1": num(r.get("SpeedI1"), 0),
            "speedI2": num(r.get("SpeedI2"), 0),
            "speedFL": num(r.get("SpeedFL"), 0),
            "speedST": num(r.get("SpeedST"), 0),
            "compound": compound,
            "compoundShort": COMPOUND_SHORT.get((compound or "").upper()),
            "compoundColor": compound_color(compound, session) if compound else None,
            "tyreAge": num(r.get("tyreAge"), 0),
        })
    snapshot.sort(key=lambda r: r["seconds"])
    if snapshot:
        lead = snapshot[0]["seconds"]
        for r in snapshot:
            r["gap"] = num(r["seconds"] - lead, 3)

    bests = []
    for abbr, grp in df.groupby("Driver"):
        clean_grp = cleaned[cleaned["Driver"] == abbr]
        best_lap = num(clean_grp["secs"].min(), 3) if not clean_grp.empty else None
        entry = {
            **_driver_meta(ctx, abbr, grp),
            "best": best_lap, "bestLabel": secs_to_str(best_lap),
        }
        for i, col in enumerate(("Sector1Time", "Sector2Time", "Sector3Time"), start=1):
            vals = clean_grp[col].dropna() if col in clean_grp else pd.Series(dtype="timedelta64[ns]")
            entry[f"s{i}"] = num(vals.min().total_seconds(), 3) if not vals.empty else None
        for key, col in (("speedI1", "SpeedI1"), ("speedI2", "SpeedI2"),
                         ("speedFL", "SpeedFL"), ("speedST", "SpeedST")):
            vals = grp[col].dropna() if col in grp else pd.Series(dtype=float)
            entry[key] = num(vals.max(), 0) if not vals.empty else None
        bests.append(entry)
    bests.sort(key=lambda r: r["best"] if r["best"] is not None else 9e9)

    return {"fastestLap": snapshot, "sessionBest": bests}


# --------------------------------------------------------------------------- #
# 4. Speed — distributions, ranking, aero proxy
# --------------------------------------------------------------------------- #
SPEED_CHANNELS = {
    "ST": ("SpeedST", "Speed trap", "Fixed measuring point on the circuit"),
    "I1": ("SpeedI1", "Intermediate 1", "Speed through the first intermediate point"),
    "I2": ("SpeedI2", "Intermediate 2", "Speed through the second intermediate point"),
    "FL": ("SpeedFL", "Finish line", "Speed crossing the finish line"),
}


@bp.route("/speed")
def speed():
    def build():
        ctx, err = _prepare()
        if err:
            return None, err
        session, df, kind = ctx["session"], ctx["df"], ctx["kind"]
        cleaned, report = clean_laps(df, kind)
        base = cleaned if not cleaned.empty else df

        channels = {}
        for key, (col, label, desc) in SPEED_CHANNELS.items():
            if col not in base:
                continue
            valid = base[base[col].notna()]
            if valid.empty:
                channels[key] = {"label": label, "description": desc, "available": False,
                                 "drivers": [], "teams": []}
                continue
            drivers = []
            for abbr, grp in valid.groupby("Driver"):
                vals = grp[col].astype(float).tolist()
                stats = dist_stats(vals)
                if not stats:
                    continue
                drivers.append({
                    **_driver_meta(ctx, abbr, grp),
                    "stats": stats,
                    "kde": kde(vals),
                    "samples": [
                        {"speed": num(r[col], 1),
                         "lap": int(r["LapNumber"]) if pd.notna(r.get("LapNumber")) else None,
                         "compound": r.get("Compound") if isinstance(r.get("Compound"), str) else None,
                         "compoundColor": compound_color(r.get("Compound"), session) if isinstance(r.get("Compound"), str) else None}
                        for _, r in grp.iterrows()
                    ],
                })
            drivers.sort(key=lambda d: -(d["stats"]["max"] or 0))
            teams = team_aggregate([
                {"driver": d["driver"], "team": d["team"], "color": d["color"],
                 "laps": [s["speed"] for s in d["samples"] if s["speed"] is not None]}
                for d in drivers
            ])
            for t in teams:
                t["kde"] = kde(t["values"])
                t.pop("values", None)
            teams.sort(key=lambda t: -(t["stats"]["max"] or 0))
            channels[key] = {"label": label, "description": desc, "available": True,
                             "drivers": drivers, "teams": teams}

        payload = {
            **ctx["meta"],
            "channels": channels,
            "defaultChannel": "ST" if channels.get("ST", {}).get("available") else next(
                (k for k, v in channels.items() if v.get("available")), None),
            "filtering": report,
            "methodology": {
                "source": "Trap speeds published by F1 timing (SpeedI1, SpeedI2, SpeedFL, SpeedST) via FastF1.",
                "filtering": "One sample per representative lap. Laps with no reading do not count: they are not replaced by zero.",
                "calculation": "For each driver (or team, pooling both cars' laps) the median, the middle 50 % of the readings (25th to 75th percentile), the maximum and P90/P95 are published when there are enough samples.",
                "assumptions": "Every reading from the same channel comes from the same point on the circuit, so they are comparable between cars.",
                "limitations": "Speed depends on tows, DRS, electrical deployment and fuel load. SpeedST is NOT the same as the telemetry top speed: they are different measuring points.",
            },
        }
        return (payload, session), None

    return _cached("speed", build)


# --------------------------------------------------------------------------- #
# 4b. Speed profile — real values, one point per team
# --------------------------------------------------------------------------- #
@bp.route("/speedprofile")
def speed_profile():
    def build():
        # Telemetry is needed for exactly one number — the lap distance — which
        # is what turns a lap time into a speed in km/h. The session cache means
        # this is free once any other telemetry analysis has run.
        ctx, err = _prepare(telemetry=True)
        if err:
            return None, err
        session, df, kind = ctx["session"], ctx["df"], ctx["kind"]
        cleaned, _ = clean_laps(df, kind)
        if cleaned.empty or "SpeedST" not in cleaned:
            return None, api_error("No speed trap readings for this session.", 404)

        lap_distance = _lap_distance(session)
        rows = []
        for team, grp in cleaned.groupby("Team"):
            if not isinstance(team, str):
                continue
            lap_secs = grp["secs"].dropna()
            st = grp["SpeedST"].dropna()
            if len(lap_secs) < 3 or st.empty:
                continue
            median_lap = float(lap_secs.median())
            rows.append({
                "team": team,
                "color": next((ctx["colors"].get(d, {}).get("color") for d in grp["Driver"].unique()
                               if ctx["colors"].get(d)), None),
                "drivers": sorted(grp["Driver"].unique().tolist()),
                "lapSeconds": num(median_lap, 3),
                # Average speed over the whole lap: the distance the car covers
                # divided by the time it takes. Same distance for everyone, so
                # the ranking is exactly the lap-time ranking — but the number
                # on the axis is a real speed, not an index.
                "avgLapSpeed": num(lap_distance / median_lap * 3.6, 1) if lap_distance else None,
                "speedTrapMedian": num(float(st.median()), 1),
                "speedTrapMax": num(float(st.max()), 1),
                "speedTrapP95": num(float(np.percentile(st, 95)), 1),
                "n": int(len(lap_secs)),
            })
        if len(rows) < 3:
            return None, api_error("At least three teams with representative laps are needed.", 404)

        med_lap = float(np.median([r["lapSeconds"] for r in rows]))
        med_speed = float(np.median([r["avgLapSpeed"] for r in rows])) if lap_distance else None
        med_trap = float(np.median([r["speedTrapMedian"] for r in rows]))
        for r in rows:
            # Expert view only: the same two axes expressed against the grid
            # median. Average-speed ratio is the lap-time ratio inverted.
            r["avgSpeedDelta"] = num((med_lap / r["lapSeconds"] - 1) * 100, 3)
            r["straightDelta"] = num(r["speedTrapMedian"] - med_trap, 1)
        rows.sort(key=lambda r: -r["avgSpeedDelta"])

        payload = {
            **ctx["meta"],
            "rows": rows,
            "lapDistance": num(lap_distance, 1) if lap_distance else None,
            "grid": {
                "avgLapSpeed": num(med_speed, 1) if med_speed else None,
                "speedTrapMedian": num(med_trap, 1),
                "lapSeconds": num(med_lap, 3),
            },
            "axisLabels": {
                "x": "Average lap speed (km/h)",
                "y": "Speed trap (km/h)",
                "xNormalised": "\u0394 average lap speed (%)",
                "yNormalised": "Δ Speed Trap (km/h)",
            },
            "quadrants": {
                "xPositive": "More average lap speed",
                "yPositive": "More straight-line speed",
            },
            "disclaimer": (
                "A comparative indicator. It does not directly measure drag, downforce or "
                "aerodynamic efficiency. Straight-line speed and average lap speed also depend "
                "on tyres, fuel load, electrical deployment, DRS, tows, traffic and on how the "
                "driver executed the lap."
            ),
            "methodology": {
                "source": "Lap times and SpeedST from the representative laps, plus the lap distance measured in the position telemetry.",
                "filtering": "The representative laps of each team's two cars are pooled; at least 3 laps per team are needed.",
                "calculation": "X axis: lap distance divided by the team's median lap time, in km/h. Y axis: the team's median SpeedST. The centre lines are the grid median on each axis. The Expert view subtracts those medians to show the same two quantities as differences.",
                "assumptions": "Every car covers the same lap distance, the one measured on the session's fastest lap.",
                "limitations": "It does not separate engine, tow, DRS or fuel-load effects. SpeedST is the circuit's measuring point, not the telemetry top speed.",
            },
        }
        return (payload, session), None

    return _cached("speedprofile", build)


def _lap_distance(session) -> float | None:
    """Length of a lap, in metres, as the telemetry actually measures it."""
    try:
        lap = session.laps.pick_fastest()
        tel = lap.get_telemetry()
        if tel is None or tel.empty or "Distance" not in tel:
            return None
        d = float(tel["Distance"].to_numpy(dtype=float)[-1])
        return d if d > 500 else None
    except Exception:  # noqa: BLE001
        return None


# --------------------------------------------------------------------------- #
# 5. Full throttle (telemetry) — separate because it is the expensive one
# --------------------------------------------------------------------------- #
@bp.route("/throttle")
def throttle():
    def build():
        ctx, err = _prepare(telemetry=True)
        if err:
            return None, err
        session, df, kind = ctx["session"], ctx["df"], ctx["kind"]
        mode = (request.args.get("mode") or "fastest").lower()
        basis = "distance" if (request.args.get("basis") or "time").lower() == "distance" else "time"
        cleaned, report = clean_laps(df, kind)
        if cleaned.empty:
            return None, api_error("There are no representative laps with telemetry in this session.", 404)

        rows = []
        for abbr, grp in cleaned.groupby("Driver"):
            timed = grp[grp["secs"].notna()]
            if timed.empty:
                continue
            if mode == "median":
                # The lap closest to the driver's own median: a representative
                # lap that actually exists, not an average of several.
                target = float(timed["secs"].median())
                idx = (timed["secs"] - target).abs().idxmin()
            else:
                idx = timed["secs"].idxmin()
            lap_row = timed.loc[idx]
            try:
                lap = session.laps.loc[idx]
                tel = lap.get_car_data().add_distance()
            except Exception:  # noqa: BLE001
                continue
            # One classification feeds both the stacked driving state and the
            # individual rankings: the four shares on screen are the same four
            # numbers, computed once.
            state = driving_state(tel, basis=basis)
            quality = telemetry_quality(tel)
            compound = lap_row.get("Compound") if isinstance(lap_row.get("Compound"), str) else None
            # A driver whose telemetry is unusable still appears, with null
            # values, so the UI can say "sin dato" instead of quietly dropping
            # a car from the ranking.
            rows.append({
                **_driver_meta(ctx, abbr, grp),
                "full": state["full"] if state else None,
                "partial": state["partial"] if state else None,
                "coast": state["coast"] if state else None,
                "brake": state["brake"] if state else None,
                # Kept so anything still reading the old key keeps working; the
                # UI calls this state "coast" and never "lift".
                "lift": state["coast"] if state else None,
                "exact": state["exact"] if state else None,
                "seconds": state["seconds"] if state else None,
                "metres": state["metres"] if state else None,
                "quality": quality,
                "available": bool(state),
                "lap": int(lap_row["LapNumber"]) if pd.notna(lap_row.get("LapNumber")) else None,
                "lapSeconds": num(lap_row["secs"], 3),
                "lapTime": secs_to_str(num(lap_row["secs"], 3)),
                "compound": compound,
                "compoundColor": compound_color(compound, session) if compound else None,
                "tyreAge": num(lap_row.get("tyreAge"), 0),
                "telemetryMax": num(float(tel["Speed"].max()), 1) if "Speed" in tel else None,
            })
        if not any(r["available"] for r in rows):
            return None, api_error(
                "This session's telemetry does not include the throttle channel.", 404)
        # Unusable rows sort last rather than first.
        rows.sort(key=lambda r: (r["full"] is None, -(r["full"] or 0)))

        payload = {
            **ctx["meta"],
            "mode": mode,
            "basis": basis,
            "rows": rows,
            "teams": _throttle_teams(rows),
            "thresholds": dict(DRIVING_STATE),
            "filtering": report,
            "methodology": {
                "source": "Car telemetry (throttle and brake channels) via FastF1.",
                "filtering": f"Each driver's {'quickest clean lap' if mode != 'median' else 'clean lap closest to the median'} is used. A lap whose throttle channel comes through flat is marked as having no data rather than counted as 0 %.",
                "calculation": (
                    "Each interval between samples is classified into ONE state, in priority order: "
                    f"braking (pedal pressed) \u2192 full throttle (throttle \u2265 {DRIVING_STATE['full_throttle_pct']:.0f} %) \u2192 "
                    f"coasting (throttle \u2264 {DRIVING_STATE['coast_throttle_pct']:.0f} % with no brake) \u2192 partial throttle (the rest). "
                    "The four percentages add to 100 % by construction. The weighting is the real time "
                    "between samples, or the distance covered if \u201cby distance\u201d is selected."
                ),
                "assumptions": "The thresholds are explicit: telemetry rarely shows a clean, sustained 100 %.",
                "limitations": "It depends on the lap chosen and on traffic. Coasting is an observed pedal state: it is NOT the same as an energy-management lift and coast, which is estimated separately.",
            },
        }
        return (payload, session), None

    return _cached("throttle", build)


def _throttle_teams(rows):
    by_team = {}
    for r in rows:
        if not r.get("team"):
            continue
        b = by_team.setdefault(r["team"], {"team": r["team"], "color": r["color"], "vals": [], "drivers": []})
        if r["full"] is not None:
            b["vals"].append(r["full"])
        b["drivers"].append(r["driver"])
    out = [{"team": b["team"], "color": b["color"], "drivers": sorted(b["drivers"]),
            "full": num(float(np.mean(b["vals"])), 1), "n": len(b["vals"])}
           for b in by_team.values() if b["vals"]]
    out.sort(key=lambda t: -(t["full"] or 0))
    return out


# --------------------------------------------------------------------------- #
# 6. Long runs
# --------------------------------------------------------------------------- #
@bp.route("/longruns")
def longruns():
    def build():
        ctx, err = _prepare()
        if err:
            return None, err
        session, df, kind = ctx["session"], ctx["df"], ctx["kind"]
        min_laps = request.args.get("minLaps", type=int) or MIN_LONG_RUN_LAPS
        min_laps = max(3, min(min_laps, 20))
        stints = detect_stints(df, kind, min_laps=min_laps, session=session)
        catalogue = [] if kind == "race" else stint_catalogue(df, min_laps=min_laps, session=session)
        for s in catalogue:
            info = ctx["colors"].get(s["driver"], {})
            s["color"] = info.get("color")
            s["styleIndex"] = info.get("styleIndex", 0)
        if not stints and not catalogue:
            return None, api_error(
                f"There are no stints of at least {min_laps} clean laps in this session.", 404)

        coeff, coeff_source = fuel_coefficient(df, kind)
        for s in stints:
            info = ctx["colors"].get(s["driver"], {})
            s["color"] = info.get("color")
            s["styleIndex"] = info.get("styleIndex", 0)
            corrected = fuel_correct_stint(s["points"], coeff)
            s["pointsFuelCorrected"] = corrected
            s["statsFuelCorrected"] = dist_stats([p["seconds"] for p in corrected])

        best = min((s["stats"]["median"] for s in stints if s["stats"]), default=None)
        for s in stints:
            s["delta"] = num(s["stats"]["median"] - best, 3) if (best and s["stats"]) else None

        payload = {
            **ctx["meta"],
            "stints": stints,
            # Every practice stint lap by lap, chosen or not, for the picker.
            "catalogue": catalogue,
            "minLaps": min_laps,
            "fuel": {"coefficient": coeff, "source": coeff_source, "modelled": True},
            "methodology": {
                "source": "Lap times, compound and tyre life from official timing via FastF1.",
                "filtering": (
                    f"A stint counts as a long run with {min_laps} or more usable laps: pit in/out laps, deleted laps, SC/VSC/red and yellow-flag laps are removed, and the rest must stay within 6 % of the quickest."
                    if kind == "race" else
                    f"The race run is the longest stretch of a stint, of {min_laps} laps or more, that stays within {RUN_BAND * 100:.2f} % of its own median. Laps lost to traffic are left out of it; a cool-down lap ends it. Laps deleted for track limits or run under a distant yellow count when their time fits the run."),
                "calculation": "Per stint: median, mean, central spread (75th minus 25th percentile) and a least-squares degradation slope over (tyre life, lap time). The slope is only fitted with 4 samples or more.",
                "assumptions": f"The fuel correction is a MODEL: a fuel effect of {coeff:.3f} s per lap is assumed ({coeff_source}) and every lap is carried to the fuel level of the stint's first lap.",
                "limitations": "In practice the starting fuel load is unknown, so stints from different teams are not directly comparable. Degradation and fuel are confounded within a stint; separating them needs an outside assumption.",
            },
        }
        return (payload, session), None

    return _cached("longruns", build)


# --------------------------------------------------------------------------- #
# 7. Lap catalogue (for lap pickers in telemetry)
# --------------------------------------------------------------------------- #
@bp.route("/laps")
def laps_catalogue():
    def build():
        ctx, err = _prepare()
        if err:
            return None, err
        session, df, kind = ctx["session"], ctx["df"], ctx["kind"]
        cleaned, _ = clean_laps(df, kind)
        clean_index = set(cleaned.index)
        session_best = num(cleaned["secs"].min(), 3) if not cleaned.empty else None
        drivers = []
        for abbr, grp in df.groupby("Driver"):
            laps = []
            for idx, r in grp.sort_values("LapNumber").iterrows():
                if pd.isna(r.get("secs")):
                    continue
                p = lap_payload(r, session, benchmark=session_best)
                p["clean"] = idx in clean_index
                laps.append(p)
            if not laps:
                continue
            best = min(laps, key=lambda l: l["seconds"])
            drivers.append({
                **_driver_meta(ctx, abbr, grp),
                "laps": laps, "bestLap": best["lap"], "bestSeconds": best["seconds"],
            })
        drivers.sort(key=lambda d: d["bestSeconds"])
        payload = {**ctx["meta"], "drivers": drivers, "sessionBest": session_best}
        return (payload, session), None

    return _cached("laps", build)


# --------------------------------------------------------------------------- #
# 7b. Driving detail for the selected laps: estimated lift & coast
# --------------------------------------------------------------------------- #
@bp.route("/liftcoast")
def liftcoast():
    def build():
        ctx, err = _prepare(telemetry=True)
        if err:
            return None, err
        session, df = ctx["session"], ctx["df"]
        basis = "distance" if (request.args.get("basis") or "time").lower() == "distance" else "time"
        wanted = [d.strip().upper() for d in (request.args.get("drivers") or "").split(",") if d.strip()]

        picks = []
        for item in wanted[:MAX_COMPARE_DRIVERS]:
            picks.append(_parse_lap_pick(item))
        if not picks:
            fastest = df.dropna(subset=["secs"]).sort_values("secs").drop_duplicates("Driver")
            picks = [(d, None) for d in fastest["Driver"].head(2)]

        corners = _corners(session)
        tel_key = (ctx["year"], ctx["round"], ctx["code"])
        out, dropped = [], []
        for abbr, lap_no in picks:
            lap, tel = _lap_telemetry(session, abbr, lap_no, tel_key)
            if tel is None:
                dropped.append(abbr)
                continue
            quality = telemetry_quality(tel)
            # Both weightings from the one frame. `state` keeps meaning exactly
            # what ?basis asked for; `stateBases` carries both so a caller can
            # offer the choice without a second request for the same lap.
            bases = driving_state_bases(tel)
            state = bases[basis] if bases else None
            # The lap's own flags decide whether a lift on it can mean anything.
            ctx_flags = lap_context(lap)
            lc = estimate_lift_and_coast(tel, corners, context=ctx_flags)
            info = ctx["colors"].get(abbr, {})
            secs = td_to_seconds(lap.get("LapTime"))
            out.append({
                "driver": abbr,
                "team": lap.get("Team") if isinstance(lap.get("Team"), str) else None,
                "color": info.get("color"),
                "styleIndex": info.get("styleIndex", 0),
                "lap": clean(lap.get("LapNumber")),
                "lapTime": secs_to_str(secs),
                "quality": quality,
                "lapContext": ctx_flags,
                "state": state,
                "stateBases": bases,
                "liftCoast": lc,
            })
        if not out:
            return None, api_error("There is no usable telemetry for the selected laps.", 404)

        payload = {
            **ctx["meta"],
            "basis": basis,
            "drivers": out,
            "excluded": dropped,
            "thresholds": {"drivingState": dict(DRIVING_STATE), "liftAndCoast": dict(LIFT_AND_COAST)},
            "methodology": {
                "source": "Throttle, brake, speed and distance telemetry from the selected laps (FastF1).",
                "filtering": "Channels that arrive unusable (a flat throttle trace, say) are discarded: that driver drops out of this metric alone, not the rest. The whole lap is also rejected if it enters or leaves the pits, runs under SC/VSC or a yellow flag, or was deleted: in those contexts the driver lifts because they were told to, not to manage anything.",
                "calculation": (
                    "A stretch counts as an estimated lift and coast when: the driver came in with the throttle above "
                    f"{LIFT_AND_COAST['prior_throttle_pct']:.0f} % over the previous {LIFT_AND_COAST['prior_lookback_m']:.0f} m; "
                    f"the throttle drops to {DRIVING_STATE['coast_throttle_pct']:.0f} % or less without touching the brake; the car loses "
                    f"at least {LIFT_AND_COAST['min_speed_drop_kmh']:.0f} km/h; the stretch lasts at least "
                    f"{LIFT_AND_COAST['min_duration_s']:.2f} s and {LIFT_AND_COAST['min_distance_m']:.0f} m; and a real braking event starts "
                    f"within {LIFT_AND_COAST['max_gap_to_brake_s']:.0f} s or {LIFT_AND_COAST['max_gap_to_brake_m']:.0f} m afterwards."
                ),
                "assumptions": "That a sustained lift before a braking zone, coming off high throttle, is a management decision and not how the corner was driven.",
                "limitations": (
                    "ESTIMATE. The public feed publishes no energy or fuel management call at all, so this cannot be "
                    "observed, only inferred. It does not tell a saving lift from a lift for traffic, for a flag or for "
                    "a missed braking reference, and it quantifies no energy: it is a driving metric."
                ),
            },
        }
        return (payload, session), None

    return _cached("liftcoast", build)


# --------------------------------------------------------------------------- #
# 8. Mini-sector dominance (time based)
# --------------------------------------------------------------------------- #
@bp.route("/dominance")
def dominance():
    def build():
        ctx, err = _prepare(telemetry=True)
        if err:
            return None, err
        session, df = ctx["session"], ctx["df"]
        wanted = [d.strip().upper() for d in (request.args.get("drivers") or "").split(",") if d.strip()]

        picks = []
        for item in wanted[:MAX_COMPARE_DRIVERS]:
            picks.append(_parse_lap_pick(item))
        if len(picks) < 2:
            fastest = df.dropna(subset=["secs"]).sort_values("secs").drop_duplicates("Driver")
            picks = [(d, None) for d in fastest["Driver"].head(2)]

        tel_key = (ctx["year"], ctx["round"], ctx["code"])
        tels, meta, dropped = [], [], []
        for abbr, lap_no in picks:
            lap, tel = _lap_telemetry(session, abbr, lap_no, tel_key)
            if tel is None:
                # One unusable trace must not take the map down with it: the
                # car is reported as excluded and the other 21 still get a map.
                dropped.append(abbr)
                continue
            tels.append(tel)
            info = ctx["colors"].get(abbr, {})
            meta.append({
                "driver": abbr, "color": info.get("color"), "styleIndex": info.get("styleIndex", 0),
                "lap": clean(lap.get("LapNumber")),
                "lapTime": secs_to_str(td_to_seconds(lap.get("LapTime"))),
                "compound": lap.get("Compound") if isinstance(lap.get("Compound"), str) else None,
            })
        if len(tels) < 2:
            return None, api_error("Two drivers with telemetry are needed for the dominance map.", 404)

        ref = tels[0]
        dist = ref["Distance"].to_numpy(dtype=float)
        n_seg = _mini_sector_count(float(dist[-1]))
        dom = mini_sector_dominance(tels, n_seg)
        if dom is None:
            return None, api_error("Mini-sector dominance could not be computed.", 404)

        step = max(1, len(dist) // 900)
        idx = slice(None, None, step)
        frac = dist / dist[-1]
        seg_of_point = np.clip((frac * n_seg).astype(int), 0, n_seg - 1)

        # Speed of every driver on the reference grid, for the speed & delta maps.
        speeds = [np.interp(frac, ref["Distance"].to_numpy(dtype=float) / dist[-1],
                            ref["Speed"].to_numpy(dtype=float))]
        for t in tels[1:]:
            d = t["Distance"].to_numpy(dtype=float)
            speeds.append(np.interp(frac, d / d[-1], t["Speed"].to_numpy(dtype=float)))
        # Cumulative time delta of driver B vs driver A along the lap.
        times = []
        for t in tels:
            d = t["Distance"].to_numpy(dtype=float)
            times.append(np.interp(frac, d / d[-1], t["Time"].dt.total_seconds().to_numpy(dtype=float)))
        delta = times[1] - times[0]

        corners = _corners(session)
        payload = {
            **ctx["meta"],
            "drivers": meta,
            "x": [num(v, 1) for v in ref["X"].to_numpy()[idx]],
            "y": [num(v, 1) for v in ref["Y"].to_numpy()[idx]],
            "distance": [num(v, 1) for v in dist[idx]],
            "segment": [int(v) for v in seg_of_point[idx]],
            "speed": [[num(v, 1) for v in s[idx]] for s in speeds],
            "delta": [num(v, 3) for v in delta[idx]],
            "miniSectors": dom,
            "miniSectorCount": n_seg,
            "excluded": dropped,
            "lapDistance": num(float(dist[-1]), 1),
            "corners": corners,
            "methodology": {
                "source": "Position and time telemetry from FastF1 for the selected laps.",
                "filtering": "The chosen laps are compared (by default each driver's quickest).",
                "calculation": f"The lap is split into {n_seg} mini-sectors of equal distance. In each one the TIME taken is compared, not the top speed, at full precision and before rounding. Every mini-sector is always awarded to the driver with the lowest transit time: no tie threshold is used. If two times came out exactly equal, it goes to whoever reaches the end of the mini-sector first (lower elapsed time).",
                "assumptions": "Every lap covers the same route; the measured distance is normalised to 0\u20131 so the comparison is fair even if the recorded track length differs by a few metres.",
                "limitations": "A very small margin is still a margin: in mini-sectors decided by thousandths the result depends on the resolution of the position signal, so the margin is published next to the winner.",
            },
        }
        return (payload, session), None

    return _cached("dominance", build)


# --------------------------------------------------------------------------- #
# 8b. Ranking by section — who is quickest through one piece of the circuit
# --------------------------------------------------------------------------- #
@bp.route("/sectionranking")
def section_ranking():
    """One lap per driver, the whole field, one section, quickest first.

    Laps are resolved and their telemetry loaded through the SAME cache the
    dominance map and the comparison use, so a session whose map has been drawn
    answers this from memory. The arithmetic lives in ``section_ranking``.
    """
    def build():
        rule = (request.args.get("rule") or "fastest").strip().lower()
        if rule not in SECTION_RULES:
            return None, api_error(f"Invalid lap rule: {rule!r}.", 400)
        wanted = parse_section_request(request.args)
        ctx, err = _prepare(telemetry=True)
        if err:
            return None, err
        session, df = ctx["session"], ctx["df"]
        key = (ctx["year"], ctx["round"], ctx["code"])
        event_key = None
        try:
            event_key = canonical_event_key(ctx["meta"].get("location") or ctx["meta"].get("event"))
        except ComparisonValidationError:
            pass

        cars, excluded = [], []
        for abbr in sorted(df["Driver"].dropna().astype(str).str.upper().unique()):
            info = dict(ctx["colors"].get(abbr, {}))
            lap, tel, reason = _section_lap(session, abbr, rule, key, ctx, event_key)
            if lap is not None:
                details = _driver_details(session, abbr, lap)
                info.update({"name": details.get("name"), "team": details.get("team")})
            car = car_from_lap(abbr, lap, tel, info=info) if reason is None else None
            if car is None:
                excluded.append({
                    "driver": abbr, "name": info.get("name") or abbr, "team": info.get("team"),
                    "color": info.get("color"), "styleIndex": info.get("styleIndex", 0),
                    "lap": clean(lap.get("LapNumber")) if lap is not None else None,
                    "code": "no_lap" if lap is None else "telemetry_unusable",
                    "reason": reason or "The telemetry from their lap is not usable",
                })
                continue
            cars.append(car)

        payload = section_ranking_payload(cars, excluded, _corners(session), wanted,
                                          rule=rule, event_key=event_key)
        return ({**ctx["meta"], **payload}, session), None

    return _cached("sectionranking", build)


def _section_lap(session, abbr, rule, key, ctx, event_key):
    """``(lap, telemetry, reason)`` for one driver under one rule.

    The lap is chosen by the app's own rules — ``pick_fastest`` for the fastest,
    the canonical LapRef resolver for the representative one — and the trace
    comes from the shared telemetry cache. ``reason`` is set, in the reader's
    language, whenever there is nothing to rank.
    """
    driver_laps = session.laps.pick_drivers(abbr)
    if driver_laps is None or driver_laps.empty:
        return None, None, "No laps in this session"
    lap_no = None
    if rule == "representative":
        ref = LapRef(SessionRef(ctx["year"], event_key or "session", ctx["round"], ctx["code"]),
                     abbr, None, "representative")
        try:
            lap_no = int(_resolve_lap(session, ref).get("LapNumber"))
        except (ComparisonValidationError, TypeError, ValueError):
            return None, None, "No representative lap: none passes the clean-lap filter"
    try:
        lap, tel = _lap_telemetry(session, abbr, lap_no, key)
    except ComparisonValidationError:
        return None, None, "Their lap does not exist in this session"
    if lap is None:
        timed = "LapTime" in driver_laps and driver_laps["LapTime"].notna().any()
        return (None, None, "No valid lap with usable telemetry" if timed
                else "No timed lap in this session")
    return lap, tel, None


@bp.route("/segmentdominance")
def circuit_dominance():
    """Who owns each piece of the circuit — the whole partition in one call.

    Every driver's laps are loaded once and read for every segment, so a
    twenty-segment map costs one telemetry pass and not twenty requests. With
    ``drivers`` it compares those two or three; without it, the whole field,
    which the evidence says is an ambiguity report rather than a map of winners.
    """
    def build():
        wanted = [d.strip().upper() for d in (request.args.get("drivers") or "").split(",")
                  if d.strip()]
        # A driver asked for twice is one driver, and the order the map legend
        # uses is the order they were asked for.
        wanted = list(dict.fromkeys(wanted))
        mode = "selected" if wanted else "field"
        if wanted and not DOMINANCE["min_drivers"] <= len(wanted) <= DOMINANCE["max_drivers"]:
            return None, api_error(
                f"Pick between {DOMINANCE['min_drivers']} and {DOMINANCE['max_drivers']} drivers: "
                f"with more, almost no segment has a distinguishable winner.", 400)
        ctx, err = _prepare(telemetry=True)
        if err:
            return None, err
        session, df, kind = ctx["session"], ctx["df"], ctx["kind"]
        key = (ctx["year"], ctx["round"], ctx["code"])
        # The driver map needs the published corner table (see dominance.py for
        # why a derived one is refused). Checked before a single lap of
        # telemetry is loaded, so the refusal costs nothing.
        if mode == "selected" and not _corners(session):
            return None, (jsonify({
                "error": "This circuit publishes no corner table, and the segmentation deduced "
                         "from the lap is not enough to award the circuit to a driver: in blind "
                         "tests, who dominates changes in 2 to 4 of every 16 sessions and there "
                         "is no way to know in advance which ones. The segment ranking and the "
                         "full-grid view are available.",
                "code": "derived_geometry_low_confidence",
                "details": {"geometry": {"source": "derived", "status": "derived_low_confidence"}},
            }), 422)
        available = sorted(df["Driver"].dropna().astype(str).str.upper().unique())
        missing = [d for d in wanted if d not in available]
        if missing:
            return None, api_error(
                f"Not in this session: {', '.join(missing)}.", 404)

        frame = lap_frame(session)
        kept, exclusions = clean_laps(frame, kind)
        fleet, excluded = {}, []
        for abbr in (wanted or available):
            info = dict(ctx["colors"].get(abbr, {}))
            group = kept[kept["Driver"].astype(str).str.upper() == abbr]
            group = group[group["secs"].notna()].nsmallest(DOMINANCE["max_laps"], "secs")
            cars = []
            for number in [int(v) for v in group["LapNumber"].tolist()]:
                try:
                    lap, tel = _lap_telemetry(session, abbr, number, key)
                except ComparisonValidationError:
                    continue
                if lap is None:
                    continue
                if not info.get("name"):
                    details = _driver_details(session, abbr, lap)
                    info.update({"name": details.get("name"), "team": details.get("team")})
                car = car_from_lap(abbr, lap, tel, info=info)
                if car is not None:
                    cars.append(car)
            if cars:
                fleet[abbr] = {"info": info, "cars": cars}
            else:
                excluded.append({
                    "driver": abbr, "name": info.get("name") or abbr, "team": info.get("team"),
                    "color": info.get("color"), "styleIndex": info.get("styleIndex", 0),
                    "code": "no_clean_laps",
                    "reason": "No clean laps with usable telemetry in this session",
                })
        if len(fleet) < DOMINANCE["min_drivers"]:
            return None, api_error(
                "At least two drivers with usable clean laps are needed.", 404)

        every = [car for entry in fleet.values() for car in entry["cars"]]
        reference = choose_reference(every)
        # No published corner table for this circuit means reading the corners
        # off the reference lap rather than having no map at all.
        corners = effective_corners(reference, _corners(session))
        catalogue = segment_catalogue(reference, corners, None, cars=every)
        payload = dominance_payload(fleet, catalogue, corners, mode=mode,
                                    rule="clean", excluded=excluded)
        # The picker needs every driver in the session with their colour, not
        # only the ones that were asked for, or it cannot draw the choice it is
        # offering.
        roster = [{"driver": abbr, **{k: v for k, v in ctx["colors"].get(abbr, {}).items()
                                      if k in ("color", "styleIndex")}}
                  for abbr in available]
        return ({**ctx["meta"], **payload, "available": available, "roster": roster,
                 "cleanLapExclusions": exclusions}, session), None

    return _cached("dominance", build)


def _mini_sector_count(lap_distance: float) -> int:
    """Resolution scaled to circuit length: ~150–200 m per mini-sector."""
    return adaptive_mini_sector_count(lap_distance)


def _corners(session):
    try:
        ci = session.get_circuit_info()
    except Exception:  # noqa: BLE001
        return []
    out = []
    try:
        for _, c in ci.corners.iterrows():
            out.append({
                "number": int(c["Number"]),
                "label": f"{int(c['Number'])}{c['Letter'] or ''}",
                "distance": num(c["Distance"], 1),
                "x": num(c["X"], 1), "y": num(c["Y"], 1),
            })
    except Exception:  # noqa: BLE001
        return []
    return out


# --------------------------------------------------------------------------- #
# 10. Pit analysis — what each stop actually cost, and whether it worked
# --------------------------------------------------------------------------- #
@bp.route("/pitanalysis")
def pitanalysis():
    def build():
        ctx, err = _prepare()
        if err:
            return None, err
        session, df, kind = ctx["session"], ctx["df"], ctx["kind"]
        if kind != "race":
            return None, api_error("Pit stop analysis only applies to races and sprints.", 404)

        # Elapsed session time at the line, per driver per lap: the basis for
        # every gap in this payload.
        elapsed = {}
        for abbr, grp in df.groupby("Driver"):
            per_lap = {}
            for _, lap in grp.sort_values("LapNumber").iterrows():
                t = lap.get("Time")
                if pd.notna(t) and pd.notna(lap.get("LapNumber")):
                    per_lap[int(lap["LapNumber"])] = float(t.total_seconds())
            elapsed[abbr] = per_lap

        position = {}
        for abbr, grp in df.groupby("Driver"):
            position[abbr] = {
                int(r["LapNumber"]): int(r["Position"])
                for _, r in grp.iterrows()
                if pd.notna(r.get("Position")) and pd.notna(r.get("LapNumber"))
            }

        clean, _report = clean_laps(df, kind)
        median_pace = clean.groupby("Driver")["secs"].median().to_dict()

        stops = []
        for abbr, grp in df.groupby("Driver"):
            grp = grp.sort_values("LapNumber").reset_index(drop=True)
            for i in range(len(grp) - 1):
                t_in, t_out = grp.loc[i, "PitInTime"], grp.loc[i + 1, "PitOutTime"]
                if pd.isna(t_in) or pd.isna(t_out):
                    continue
                transit = float((t_out - t_in).total_seconds())
                if not (5 < transit < 180):
                    continue
                lap_no = int(grp.loc[i, "LapNumber"])
                out_lap = lap_no + 1
                # Cost of this specific stop: in-lap + out-lap against two laps
                # at the driver's own representative pace.
                base = median_pace.get(abbr)
                t_inlap = grp.loc[i, "secs"]
                t_outlap = grp.loc[i + 1, "secs"]
                net = None
                if base and pd.notna(t_inlap) and pd.notna(t_outlap):
                    candidate = (float(t_inlap) + float(t_outlap)) - 2 * float(base)
                    if 0 < candidate < 90:
                        net = num(candidate, 1)
                info = ctx["colors"].get(abbr, {})
                from_c = grp.loc[i, "Compound"]
                to_c = grp.loc[i + 1, "Compound"]
                stops.append({
                    "driver": abbr,
                    "team": grp.loc[i, "Team"],
                    "color": info.get("color"),
                    "styleIndex": info.get("styleIndex", 0),
                    "lap": lap_no,
                    "transit": num(transit, 1),
                    "netLoss": net,
                    "fromCompound": from_c if isinstance(from_c, str) else None,
                    "toCompound": to_c if isinstance(to_c, str) else None,
                    "fromCompoundShort": COMPOUND_SHORT.get(str(from_c).upper()),
                    "toCompoundShort": COMPOUND_SHORT.get(str(to_c).upper()),
                    "tyreAgeAtStop": num(grp.loc[i, "tyreAge"], 0),
                    "posBefore": position.get(abbr, {}).get(lap_no),
                    "posAfter": position.get(abbr, {}).get(out_lap),
                    "rejoinGapAhead": _gap_to_car_ahead(elapsed, position, abbr, out_lap),
                })

        if not stops:
            return None, api_error("No pit stops were detected in this session.", 404)

        for stop in stops:
            stop["swing"] = (
                stop["posBefore"] - stop["posAfter"]
                if stop["posBefore"] is not None and stop["posAfter"] is not None else None
            )

        duels = _undercut_duels(stops, position, elapsed, df)

        by_team = {}
        for stop in stops:
            if not stop["team"]:
                continue
            bucket = by_team.setdefault(stop["team"], {"team": stop["team"], "color": stop["color"], "transits": []})
            if stop["transit"] is not None:
                bucket["transits"].append(stop["transit"])
        teams = [
            {
                "team": b["team"], "color": b["color"], "stops": len(b["transits"]),
                "best": num(min(b["transits"]), 1), "median": num(float(np.median(b["transits"])), 1),
                "mean": num(float(np.mean(b["transits"])), 1),
            }
            for b in by_team.values() if b["transits"]
        ]
        teams.sort(key=lambda t: t["median"])
        stops.sort(key=lambda s: (s["lap"], s["driver"]))

        payload = {
            **ctx["meta"],
            "stops": stops,
            "teams": teams,
            "duels": duels,
            "unavailable": {
                "stationary": (
                    "Stationary time in the box is not published in F1's open data: timing only "
                    "marks entry to and exit from the pit lane. What is shown is the complete "
                    "transit of the lane, which includes driving in and driving out."
                ),
            },
            "methodology": {
                "source": "Pit lane entry and exit marks, lap times and positions from official timing via FastF1.",
                "filtering": "Transits outside the 5\u2013180 s range are discarded, as they indicate inconsistent data or a stop under a red flag.",
                "calculation": "Transit = pit lane exit minus entry. Net cost = (in lap + out lap) minus two laps at the driver's own representative pace. The gap on rejoining is the elapsed-time difference to the car immediately ahead on the out lap.",
                "assumptions": "The driver's representative pace approximates what they would have done on those two laps without stopping.",
                "limitations": "Stationary time cannot be separated from the lane transit. Under a Safety Car the real cost of stopping drops a lot and these figures overstate it.",
            },
        }
        return (payload, session), None

    return _cached("pitanalysis", build)


def _gap_to_car_ahead(elapsed, position, abbr, lap):
    """Seconds to the car classified one place ahead on the given lap."""
    pos = position.get(abbr, {}).get(lap)
    mine = elapsed.get(abbr, {}).get(lap)
    if pos is None or mine is None or pos <= 1:
        return None
    ahead = next((d for d, laps in position.items() if laps.get(lap) == pos - 1), None)
    theirs = elapsed.get(ahead, {}).get(lap) if ahead else None
    if theirs is None:
        return None
    return num(mine - theirs, 2)


def _undercut_duels(stops, position, elapsed, df):
    """Pairs where one car pitted and a direct rival did not, and what happened.

    An undercut is the earlier stopper coming out ahead; an overcut is the later
    stopper doing so. Only pairs that were genuinely racing each other — within
    one position of one another before the first of the two stops — are counted.
    """
    total_laps = int(df["LapNumber"].max())
    by_driver = {}
    for stop in stops:
        by_driver.setdefault(stop["driver"], []).append(stop)

    duels = []
    for stop in stops:
        abbr, lap = stop["driver"], stop["lap"]
        pos_before = stop["posBefore"]
        if pos_before is None:
            continue
        for rival, laps in position.items():
            if rival == abbr:
                continue
            rival_pos = laps.get(lap)
            if rival_pos is None or abs(rival_pos - pos_before) != 1:
                continue
            # The rival must still be out when this car pits.
            rival_stops = [s["lap"] for s in by_driver.get(rival, [])]
            rival_next = next((l for l in sorted(rival_stops) if lap < l <= lap + 6), None)
            if rival_next is None:
                continue
            settle = min(rival_next + 2, total_laps)
            after_mine = position.get(abbr, {}).get(settle)
            after_rival = position.get(rival, {}).get(settle)
            if after_mine is None or after_rival is None:
                continue
            # Margin in positions, positive when this car is the one ahead.
            margin_before = rival_pos - pos_before
            margin_after = after_rival - after_mine
            gained = margin_after - margin_before
            was_ahead = margin_before > 0
            now_ahead = margin_after > 0
            if was_ahead != now_ahead:
                outcome = "undercut worked" if now_ahead else "overcut by the rival"
            elif gained > 0:
                outcome = "holds and extends"
            elif gained < 0:
                outcome = "holds but loses ground"
            else:
                outcome = "no change"
            duels.append({
                "driver": abbr, "rival": rival, "color": stop["color"],
                "stopLap": lap, "rivalStopLap": rival_next, "settledLap": settle,
                "posBefore": pos_before, "rivalPosBefore": rival_pos,
                "posAfter": after_mine, "rivalPosAfter": after_rival,
                "gained": gained,
                "outcome": outcome,
            })
    # One row per pair of drivers: the first, decisive encounter.
    seen = set()
    unique = []
    for d in duels:
        key = tuple(sorted((d["driver"], d["rival"])))
        if key in seen:
            continue
        seen.add(key)
        unique.append(d)
    unique.sort(key=lambda d: d["stopLap"])
    return unique


# --------------------------------------------------------------------------- #
# 11. Degradation — observed pace against tyre age, raw or fuel corrected
# --------------------------------------------------------------------------- #
@bp.route("/degradation")
def degradation_v2():
    def build():
        ctx, err = _prepare()
        if err:
            return None, err
        session, df, kind = ctx["session"], ctx["df"], ctx["kind"]
        cleaned, report = clean_laps(df, kind)
        if cleaned.empty:
            return None, api_error("There are no representative laps to analyse degradation.", 404)

        coeff, coeff_source = fuel_coefficient(df, kind)
        total_laps = int(df["LapNumber"].max())

        groups = {}
        for compound, grp in cleaned.groupby("Compound"):
            if not isinstance(compound, str):
                continue
            points = []
            for _, r in grp.iterrows():
                age = num(r["tyreAge"], 0)
                secs = num(r["secs"], 3)
                lap_no = int(r["LapNumber"]) if pd.notna(r.get("LapNumber")) else None
                if age is None or secs is None:
                    continue
                # Correct to end-of-session fuel so only tyre behaviour is left.
                corrected = num(secs - coeff * (total_laps - lap_no), 3) if lap_no else None
                points.append({
                    "driver": r["Driver"], "lap": lap_no, "age": age,
                    "raw": secs, "corrected": corrected,
                })
            if len(points) < MIN_DEG_SAMPLES:
                continue
            entry = {
                "compound": compound,
                "compoundShort": COMPOUND_SHORT.get(compound.upper()),
                "color": compound_color(compound, session),
                "points": points,
                "n": len(points),
            }
            for mode in ("raw", "corrected"):
                values = [p[mode] for p in points if p[mode] is not None]
                ages = [p["age"] for p in points if p[mode] is not None]
                slope, intercept, n_fit = linear_slope(ages, values)
                entry[mode] = {
                    "slope": slope, "intercept": intercept, "n": n_fit,
                    "stats": dist_stats(values),
                }
            groups[compound] = entry

        if not groups:
            return None, api_error(
                f"No compound reaches {MIN_DEG_SAMPLES} representative laps.", 404)

        payload = {
            **ctx["meta"],
            "compounds": groups,
            "fuel": {"coefficient": coeff, "source": coeff_source, "modelled": True},
            "totalLaps": total_laps,
            "filtering": report,
            "methodology": {
                "source": "Lap times, compound and tyre life from official timing via FastF1.",
                "filtering": f"Representative laps only. A compound needs at least {MIN_DEG_SAMPLES} for a trend to be fitted.",
                "calculation": f"The slope is a least-squares regression over (tyre life, lap time). In corrected mode the fuel effect is subtracted first: {coeff:.3f} s for every lap still to come ({coeff_source}).",
                "assumptions": "The fuel effect is assumed to be linear and common to every car.",
                "limitations": "Degradation and fuel act at the same time; without the correction, the car getting lighter can cancel real degradation and make the slope look negative. The corrected version is MODELLED, not observed.",
            },
        }
        return (payload, session), None

    return _cached("degradation", build)


# --------------------------------------------------------------------------- #
# Canonical telemetry comparison across sessions and seasons
# --------------------------------------------------------------------------- #
_COMPARISON_SERVICE = ComparisonService()
_LAP_ANALYSIS_SERVICE = LapAnalysisService()


@bp.route("/telemetry/compare", methods=["POST"])
def telemetry_compare():
    """Compare explicit LapRefs without inheriting legacy endpoint semantics."""
    try:
        request_model = ComparisonRequest.from_payload(request.get_json(silent=True))
        cache_key = comparison_cache_key(request_model)
    except ComparisonValidationError as exc:
        return jsonify(exc.payload()), exc.status

    cached = payload_cache_get(cache_key)
    if cached is not None:
        payload = deepcopy(cached)
        performance = payload.setdefault("performance", {})
        performance["cachedProcessingMs"] = performance.get("processingMs")
        performance["processingMs"] = 0.0
        performance["resultCacheHit"] = True
        performance["sessionLoadCalls"] = 0
        performance["sessionsLoaded"] = 0
        performance["sessionCacheHits"] = 0
        performance["sessionCacheUpgrades"] = 0
        return jsonify(payload)

    try:
        result = _COMPARISON_SERVICE.compare(request_model)
    except ComparisonValidationError as exc:
        return jsonify(exc.payload()), exc.status

    if not result.provisional:
        payload_cache_put(cache_key, result.payload)
    return jsonify(result.payload)


@bp.route("/racetrace")
def racetrace():
    """The whole race, lap by lap, from ONE session load.

    Deliberately one endpoint rather than one per view: positions, gaps, pit
    events, flags and stints are all read off the same lap frame, and asking for
    them separately would load the same race several times and give several
    chances to disagree about who was leading.
    """
    def build():
        ctx, err = _prepare(code_default="R")
        if err:
            return None, err
        if ctx["kind"] != "race":
            return None, api_error(
                "The race trace only exists for races and sprints.", 422)
        payload = build_race_trace(
            ctx["session"], year=ctx["year"], round_number=ctx["round"],
            session_code=ctx["code"], event_key=canonical_event_key(
                ctx["meta"].get("location") or ctx["meta"].get("event") or ""),
            colors=ctx["colors"])
        payload["event"] = ctx["meta"].get("event")
        payload["location"] = ctx["meta"].get("location")
        if not payload.get("available"):
            return None, api_error(payload.get("reason") or "No race trace.", 404)
        return (payload, ctx["session"]), None

    return _cached("racetrace", build)


@bp.route("/lapanalysis/compare", methods=["POST"])
def lap_analysis_compare():
    """Driving, braking and corner metrics for an explicit set of LapRefs.

    One endpoint rather than one per analysis: the tabs that consume this all
    need the same laps resolved and the same sessions loaded, and doing that
    once is both faster and the only way to guarantee every metric is looking
    at the same lap.
    """
    try:
        request_model = ComparisonRequest.from_payload(request.get_json(silent=True))
        cache_key = f"lapanalysis:{comparison_cache_key(request_model)}"
    except ComparisonValidationError as exc:
        return jsonify(exc.payload()), exc.status

    cached = payload_cache_get(cache_key)
    if cached is not None:
        payload = deepcopy(cached)
        performance = payload.setdefault("performance", {})
        performance["cachedProcessingMs"] = performance.get("processingMs")
        performance["processingMs"] = 0.0
        performance["resultCacheHit"] = True
        performance["sessionLoadCalls"] = 0
        performance["sessionCacheHits"] = 0
        return jsonify(payload)

    try:
        result = _LAP_ANALYSIS_SERVICE.analyse(request_model)
    except ComparisonValidationError as exc:
        return jsonify(exc.payload()), exc.status

    if not result.provisional:
        payload_cache_put(cache_key, result.payload)
    return jsonify(result.payload)


# --------------------------------------------------------------------------- #
# 9. Lap compare — distance-synchronised telemetry traces
# --------------------------------------------------------------------------- #
@bp.route("/lapcompare")
def lapcompare():
    def build():
        ctx, err = _prepare(telemetry=True)
        if err:
            return None, err
        session, df = ctx["session"], ctx["df"]
        wanted = [d.strip().upper() for d in (request.args.get("drivers") or "").split(",") if d.strip()]
        picks = []
        for item in wanted[:MAX_COMPARE_DRIVERS]:
            picks.append(_parse_lap_pick(item))
        # Only an empty request falls back to a default pair. Asking for one
        # driver means one driver: telemetry is worth reading on its own, and
        # silently adding a second car is the app choosing the question.
        if not picks:
            fastest = df.dropna(subset=["secs"]).sort_values("secs").drop_duplicates("Driver")
            picks = [(d, None) for d in fastest["Driver"].head(2)]

        n = 600
        frac = np.linspace(0.0, 1.0, n)
        tel_key = (ctx["year"], ctx["round"], ctx["code"])
        entries, dropped = [], []
        for abbr, lap_no in picks:
            lap, tel = _lap_telemetry(session, abbr, lap_no, tel_key)
            if tel is None:
                dropped.append(abbr)
                continue
            dist = tel["Distance"].to_numpy(dtype=float)
            d = dist / dist[-1]
            info = ctx["colors"].get(abbr, {})
            secs = td_to_seconds(lap.get("LapTime"))
            entries.append({
                "driver": abbr, "color": info.get("color"), "styleIndex": info.get("styleIndex", 0),
                "lap": clean(lap.get("LapNumber")),
                "lapSeconds": secs, "lapTime": secs_to_str(secs),
                "compound": lap.get("Compound") if isinstance(lap.get("Compound"), str) else None,
                "tyreAge": num(lap.get("TyreLife"), 0),
                "lapDistance": num(float(dist[-1]), 1),
                # Race-control context belongs to THIS lap of THIS driver, so
                # it travels with the series and never with the comparison.
                "raceContext": race_context(lap, ctx["code"]),
                "sectorTimes": {
                    "s1": td_to_seconds(lap.get("Sector1Time")),
                    "s2": td_to_seconds(lap.get("Sector2Time")),
                    "s3": td_to_seconds(lap.get("Sector3Time")),
                },
                "_d": d, "_tel": tel, "_lap": lap,
            })
        if not entries:
            return None, api_error("None of the requested laps has usable telemetry.", 404)
        single = len(entries) == 1

        ref = entries[0]
        grid = frac * float(ref["lapDistance"])
        ref_time = np.interp(frac, ref["_d"], ref["_tel"]["Time"].dt.total_seconds().to_numpy(dtype=float))

        out = []
        for e in entries:
            tel, d = e["_tel"], e["_d"]
            g = lambda col: np.interp(frac, d, tel[col].to_numpy(dtype=float))  # noqa: E731
            t = np.interp(frac, d, tel["Time"].dt.total_seconds().to_numpy(dtype=float))
            row = {k: v for k, v in e.items() if not k.startswith("_")}
            row.update({
                "speed": [num(v, 1) for v in g("Speed")],
                "throttle": [num(v, 0) for v in g("Throttle")],
                "brake": [int(v > 0.5) for v in g("Brake")],
                "gear": [int(round(v)) for v in g("nGear")],
                "rpm": [int(v) for v in g("RPM")],
                "drs": [int(v >= 10) for v in g("DRS")],
                # Elapsed time on the shared grid drives playback, and the
                # position drives the marker each car leaves on the track map,
                # so the traces and the map are one synchronised workspace.
                "time": [num(v, 3) for v in t],
            })
            if not single:
                row["delta"] = [num(v, 3) for v in (t - ref_time)]
            accel = derived_accelerations(tel)
            if accel:
                row["aLong"] = [num(v, 2) for v in np.interp(frac, d, accel["aLong"])]
                if accel.get("aLat") is not None:
                    row["aLat"] = [num(v, 2) for v in np.interp(frac, d, accel["aLat"])]
            # Derived pedal-state phase, using the SAME thresholds and the same
            # priority as the cross-session comparison service, so the channel
            # means exactly one thing wherever it appears. Without this the
            # workspace could offer Fase for a historical comparison and not for
            # the current session, which is the same question asked twice.
            # This is pedal state, NOT power-unit deployment.
            quality = telemetry_quality(tel)
            if quality.get("throttle") and quality.get("brake"):
                phase = []
                for thr_v, brk_v in zip(g("Throttle"), g("Brake")):
                    if not (np.isfinite(thr_v) and np.isfinite(brk_v)):
                        phase.append(None)
                    elif brk_v > DRIVING_STATE["brake_active"]:
                        phase.append("braking")
                    elif thr_v >= DRIVING_STATE["full_throttle_pct"]:
                        phase.append("full_throttle")
                    elif thr_v <= DRIVING_STATE["coast_throttle_pct"]:
                        phase.append("coasting")
                    else:
                        phase.append("partial_throttle")
                row["phase"] = phase
            if "X" in tel and "Y" in tel:
                row["x"] = [num(v, 1) for v in g("X")]
                row["y"] = [num(v, 1) for v in g("Y")]
            out.append(row)

        payload = {
            **ctx["meta"],
            "reference": ref["driver"],
            "excluded": dropped,
            # Whether this response can answer comparative questions at all,
            # stated rather than inferred from array lengths by the client.
            "comparative": {
                "available": not single,
                "seriesCount": len(entries),
                "reason": None if not single
                          else "Only one lap selected: delta and dominance need a second lap",
            },
            "distance": [num(v, 1) for v in grid],
            "lapDistance": num(float(ref["lapDistance"]), 1),
            "referenceTime": [num(v, 3) for v in ref_time],
            "drivers": out,
            "corners": _corners(session),
            "sectorBounds": _sector_bounds(ref["_lap"], ref["_tel"], float(ref["lapDistance"])),
            "deltaConvention": {
                "reference": ref["driver"],
                "positive": f"above 0 = {ref['driver']} is ahead",
                "negative": f"below 0 = the other driver is ahead",
            },
            "methodology": {
                "source": "Car and position telemetry from FastF1 for the selected laps.",
                "filtering": "Laps chosen by the user; by default each driver's quickest.",
                "calculation": "Every channel is resampled onto a common grid of lap FRACTION (0\u20131) and drawn against the reference lap's distance. The delta is the difference in elapsed time at each point.",
                "assumptions": "Both laps start and end on the finish line; normalising by fraction guarantees that the final delta matches the real lap-time difference.",
                "limitations": "Telemetry is sampled at irregular intervals and interpolated; very short peaks may be smoothed slightly. Longitudinal and lateral acceleration are NOT broadcast: they are derived from speed and from the curvature of the recorded line, so they are estimates comparable between drivers in the same session, not the team's own telemetry values. The driving phase is a classification DERIVED from the pedals (braking, full throttle, lifting, partial); it is not power unit deployment.",
            },
        }
        return (payload, session), None

    return _cached("lapcompare", build)


def _sector_bounds(lap, tel, lap_distance):
    """Distance at which each sector ends, from the EXPLICIT reference lap.

    Reading the session's fastest lap here instead would draw the dividers of a
    different lap across a comparison whose reference is not that lap, which is
    exactly the explicit-reference guarantee the workspace is built on. This
    matches ``comparison.py::_sector_bounds`` so both request paths agree.
    """
    try:
        if lap is None:
            return []
        s1 = lap.get("Sector1Time")
        s2 = lap.get("Sector2Time")
        if pd.isna(s1) or pd.isna(s2):
            return []
        t = tel["Time"].dt.total_seconds().to_numpy(dtype=float)
        d = tel["Distance"].to_numpy(dtype=float)
        t0 = t[0]
        marks = []
        for label, cut in (("S1", s1.total_seconds()), ("S2", (s1 + s2).total_seconds())):
            marks.append({"label": label, "distance": num(float(np.interp(t0 + cut, t, d)), 1)})
        marks.append({"label": "S3", "distance": num(lap_distance, 1)})
        return marks
    except Exception:  # noqa: BLE001
        return []


# --------------------------------------------------------------------------- #
# 10. Energy & ERS — estimated 2026 energy management
#
# The whole section runs off ONE model evaluation per session, driver and lap.
# `energy.prepare_session` resolves the regulation, calibrates every team and
# builds every deployment baseline once; each lap analysis then reads from that.
# Recomputing it per chart would cost a FastF1 telemetry assembly per chart,
# which is the expensive call in the entire application.
#
# The cache key carries the model version AND the regulation version, so
# changing either invalidates every stored payload without anybody having to
# remember to clear anything.
# --------------------------------------------------------------------------- #
log = logging.getLogger("rlo.api_v2")

_ENERGY_CTX: OrderedDict[tuple, object] = OrderedDict()
_ENERGY_CTX_MAX = 4
# Guards both dicts below. The calibration itself runs OUTSIDE this lock —
# holding a global mutex for 29 s would serialise every other endpoint.
_ENERGY_CTX_LOCK = threading.Lock()
# key -> Event, set when the in-flight build for that key finishes.
_ENERGY_CTX_BUILDING: dict[tuple, threading.Event] = {}
# Long enough for a cold calibration, short enough that a wedged build does not
# hold a request thread for ever.
_ENERGY_CTX_WAIT_S = 180.0


def _energy_regulation_supported(ctx) -> bool:
    """Is there a transcribed rule set for this session at all.

    A pure configuration lookup — no telemetry, no calibration — so the roster
    can answer "the model does not cover 2024" without building a session model
    it would then throw away.
    """
    return get_energy_regulation(
        ctx["year"], ctx["meta"].get("event"), ctx["code"]).version != "unsupported"


def _energy_context_key(ctx):
    return (ctx["year"], ctx["round"], ctx["code"],
            ENERGY_MODEL_VERSION, REGULATION_VERSION)


def _energy_context_cached(key):
    with _ENERGY_CTX_LOCK:
        hit = _ENERGY_CTX.get(key)
        if hit is not None:
            _ENERGY_CTX.move_to_end(key)
        return hit


def _energy_context(ctx):
    """The session's energy model, built once and re-used.

    Every team is calibrated, always, even when the request only asks about two
    cars. The context is shared between the detail, ranking and race endpoints
    and keyed only by the session, so building a two-driver context first would
    leave the ranking endpoint reading a model in which twenty cars have no
    calibration at all — and it would do it silently, because an uncalibrated
    car still produces numbers, just worse ones.

    Building it is the expensive part of the whole Energy view: profiled at
    29.0 s against 0.27 s for the per-lap solve it feeds. The server is
    threaded and three endpoints reach this function, so a plain
    check-then-build let two concurrent misses each run a full calibration —
    two 29 s solves competing for the same CPU, which on a one-core host is
    worse than twice as slow. Callers that arrive while a build is in flight
    now WAIT for that build instead of starting their own.
    """
    key = _energy_context_key(ctx)
    hit = _energy_context_cached(key)
    if hit is not None:
        return hit

    with _ENERGY_CTX_LOCK:
        hit = _ENERGY_CTX.get(key)
        if hit is not None:
            _ENERGY_CTX.move_to_end(key)
            return hit
        event = _ENERGY_CTX_BUILDING.get(key)
        builder = event is None
        if builder:
            event = threading.Event()
            _ENERGY_CTX_BUILDING[key] = event

    if not builder:
        # Someone else is already paying for this exact calibration.
        event.wait(timeout=_ENERGY_CTX_WAIT_S)
        hit = _energy_context_cached(key)
        if hit is not None:
            return hit
        # The builder failed or timed out. Fall through and build it here
        # rather than leaving the caller with nothing.
        with _ENERGY_CTX_LOCK:
            if key not in _ENERGY_CTX_BUILDING:
                _ENERGY_CTX_BUILDING[key] = threading.Event()
            event = _ENERGY_CTX_BUILDING[key]

    def loader(year, rnd, code):
        return load_session(year, rnd, code, laps=True, telemetry=True)

    try:
        built = prepare_session(
            ctx["session"], ctx["year"], ctx["round"], ctx["code"],
            ctx["meta"].get("event"), load_session_fn=loader)
    finally:
        # Released whatever happened: a waiter must never hang on a build that
        # raised.
        with _ENERGY_CTX_LOCK:
            _ENERGY_CTX_BUILDING.pop(key, None)
        event.set()

    with _ENERGY_CTX_LOCK:
        _ENERGY_CTX[key] = built
        _ENERGY_CTX.move_to_end(key)
        while len(_ENERGY_CTX) > _ENERGY_CTX_MAX:
            _ENERGY_CTX.popitem(last=False)
    return built


def _energy_context_state(ctx):
    """ready / building / cold, without starting anything."""
    key = _energy_context_key(ctx)
    with _ENERGY_CTX_LOCK:
        if key in _ENERGY_CTX:
            return "ready"
        return "building" if key in _ENERGY_CTX_BUILDING else "cold"


def _energy_cache_key(name: str) -> str:
    return f"{name}|m{ENERGY_MODEL_VERSION}|r{REGULATION_VERSION}"


def _energy_picks(df, limit=MAX_COMPARE_DRIVERS):
    """The (driver, lap) pairs asked for, or the two fastest cars by default."""
    wanted = [d.strip().upper() for d in (request.args.get("drivers") or "").split(",") if d.strip()]
    picks = []
    for item in wanted[:limit]:
        abbr, _, lap_txt = item.partition(":")
        try:
            lap_no = int(lap_txt) if lap_txt else None
        except ValueError:
            lap_no = None
        picks.append((abbr, lap_no))
    if not picks:
        fastest = df.dropna(subset=["secs"]).sort_values("secs").drop_duplicates("Driver")
        picks = [(d, None) for d in fastest["Driver"].head(2)]
    return picks


VALID_ENERGY_RULES = {"fastest", "representative", "manual"}


def _resolve_energy_lap(session, df, kind, abbr, lap_no, rule):
    """Resolve ONE lap for the energy model under the canonical selection rules.

    The same three rules Telemetry uses, with the same refusal: an explicitly
    requested lap that does not exist is an error, never the fastest lap wearing
    the requested lap's number. Energy used to fall through to pick_fastest()
    here, which meant opening "ALO lap 18" could silently analyse lap 5.
    """
    laps = session.laps.pick_drivers(abbr)
    if laps is None or laps.empty:
        raise ComparisonValidationError(
            f"There are no laps for {abbr} in this session.",
            code="driver_not_found", status=422, details={"driver": abbr})

    if rule == "manual" or lap_no:
        if not lap_no:
            raise ComparisonValidationError(
                f"The manual rule needs a lap number for {abbr}.",
                code="missing_lap_number", status=400, details={"driver": abbr})
        sub = laps[laps["LapNumber"] == lap_no]
        if sub.empty:
            raise ComparisonValidationError(
                f"Lap {lap_no} for {abbr} does not exist in this session.",
                code="manual_lap_not_found", status=422,
                details={"driver": abbr, "requestedLapNumber": lap_no})
        return sub.iloc[0], "manual"

    if rule == "representative":
        # The canonical clean-lap filter, then the quickest lap it retained.
        cleaned, _report = clean_laps(df, kind)
        candidates = cleaned[cleaned["Driver"].astype(str).str.upper() == abbr]
        candidates = candidates[candidates["secs"].notna()]
        if candidates.empty:
            raise ComparisonValidationError(
                f"There is no representative lap for {abbr}.",
                code="representative_lap_not_found", status=422, details={"driver": abbr})
        number = int(candidates.loc[candidates["secs"].idxmin()]["LapNumber"])
        sub = laps[laps["LapNumber"] == number]
        if sub.empty:
            raise ComparisonValidationError(
                f"The representative lap for {abbr} could not be resolved.",
                code="representative_lap_not_found", status=422, details={"driver": abbr})
        return sub.iloc[0], "representative"

    try:
        lap = laps.pick_fastest()
    except Exception:  # noqa: BLE001
        lap = None
    if lap is None or pd.isna(lap.get("LapNumber")):
        raise ComparisonValidationError(
            f"There is no usable quickest lap for {abbr}.",
            code="fastest_lap_not_found", status=422, details={"driver": abbr})
    return lap, "fastest"


@bp.route("/energyrules")
def energy_rules():
    """Next season's energy limits beside this one's. Needs no session."""
    return jsonify(rules_2027())


@bp.route("/energy/prepare")
def energy_prepare():
    """Start the session's energy calibration in the background, and say so.

    The calibration costs about 29 s and the per-lap solve it feeds costs 0.27,
    so the Energy tab's cold wait is almost entirely this one shared step. It
    does not depend on which driver or lap is selected, so it does not have to
    wait until someone picks one: the overview calls this once the session is
    usable, and by the time the tab is clicked the work is either done or
    already running — and `_energy_context` makes the click ATTACH to that run
    rather than start a second one.

    Returns immediately in every case. Nothing on the page waits for this, and
    a session that never opens Energy simply pays for a thread that finishes
    unobserved.
    """
    ctx, err = _prepare(telemetry=False)
    if err:
        return err
    state = _energy_context_state(ctx)
    if state != "cold":
        return jsonify({**ctx["meta"], "status": state})

    year, rnd, code = ctx["year"], ctx["round"], ctx["code"]
    event = ctx["meta"].get("event")

    def warm():
        try:
            # Re-loading here rather than closing over ctx["session"]: the
            # request's session was loaded WITHOUT telemetry, and the
            # calibration needs it. load_session upgrades in place and is
            # itself locked, so this cannot race the foreground.
            session = load_session(year, rnd, code, laps=True, telemetry=True)
            _energy_context({"session": session, "year": year, "round": rnd,
                             "code": code, "meta": {"event": event}})
        except Exception:  # noqa: BLE001
            # A failed prefetch must be silent: the tab will try again for
            # itself and report properly there.
            log.info("energy prefetch failed for %s/%s/%s", year, rnd, code)

    threading.Thread(target=warm, name=f"energy-prefetch-{year}-{rnd}-{code}",
                     daemon=True).start()
    return jsonify({**ctx["meta"], "status": "building"})


@bp.route("/energy")
def energy_detail():
    """Full energy analysis for the selected laps: traces, states, balance, map."""
    def build():
        ctx, err = _prepare(telemetry=True, weather=True)
        if err:
            return None, err
        session, df = ctx["session"], ctx["df"]
        picks = _energy_picks(df)
        rule = (request.args.get("rule") or "fastest").strip().lower()
        if rule not in VALID_ENERGY_RULES:
            return None, api_error(f"Invalid lap rule: {rule!r}.", 400)
        model = _energy_context(ctx)
        if model.regulation.version == "unsupported":
            return None, api_error(
                "The energy model covers the 2026 regulations. "
                f"{ctx['year']} uses a different power unit and is not estimated.", 404)

        corners = _corners(session)
        lap_distance = _lap_distance(session)
        drivers, dropped = [], []
        bounds_cache = None
        for abbr, lap_no in picks:
            # A lap the caller named explicitly is resolved or refused; it is
            # never quietly replaced, and the rule that produced it travels with
            # the payload so the UI can state which lap it is showing.
            lap, applied_rule = _resolve_energy_lap(
                session, df, ctx["kind"], abbr, lap_no, "manual" if lap_no else rule)
            if bounds_cache is None:
                try:
                    bounds_cache = _sector_bounds(lap, lap.get_telemetry(),
                                                  lap_distance or 0.0)
                except Exception:  # noqa: BLE001
                    bounds_cache = []
            payload = analyse_driver_lap(session, model, abbr, lap,
                                         corners=corners, sector_bounds=bounds_cache)
            if payload is None:
                dropped.append(abbr)
                continue
            info = ctx["colors"].get(abbr, {})
            payload["color"] = info.get("color")
            payload["styleIndex"] = info.get("styleIndex", 0)
            payload["lapTime"] = secs_to_str(td_to_seconds(lap.get("LapTime")))
            payload["compound"] = (lap.get("Compound")
                                   if isinstance(lap.get("Compound"), str) else None)
            payload["selectionRule"] = applied_rule
            payload["requestedLapNumber"] = lap_no
            payload["lapRef"] = {
                "year": ctx["year"], "round": ctx["round"], "session": ctx["code"],
                "driver": abbr, "lapNumber": payload.get("lap"), "selectionRule": applied_rule,
            }
            drivers.append(payload)

        if not drivers:
            return None, api_error(
                "There is no usable telemetry to estimate energy for these laps.", 404)

        # Manual-lap choices for the drivers on screen. The lap frame is already
        # loaded, so this costs nothing and saves the UI a second round trip.
        # Every driver in the session, not only the ones on screen: the selector
        # needs a lap to offer the moment a driver is added, and the frame is
        # already in memory so the extra rows cost nothing.
        lap_options = {}
        timed = df[df["secs"].notna()]
        for abbr, rows in timed.groupby(timed["Driver"].astype(str).str.upper()):
            lap_options[str(abbr)] = [
                {"lap": int(r["LapNumber"]), "time": secs_to_str(r["secs"])}
                for _, r in rows.sort_values("LapNumber").iterrows()
            ]

        payload = {
            **ctx["meta"],
            "model": model.to_json(),
            "regulationCard": regulation_card(model.regulation),
            "drivers": drivers,
            "lapOptions": lap_options,
            "excluded": dropped,
            "corners": corners,
            "sectorBounds": bounds_cache or [],
            "lapDistance": num(lap_distance, 1),
            "stateLabels": STATE_LABELS,
            "thresholds": dict(ENERGY_THRESHOLDS),
            "methodology": energy_methodology(model),
        }
        return (payload, session), None

    return _cached(_energy_cache_key("energy"), build)


@bp.route("/ideallap")
def ideal_lap_endpoint():
    """Best valid S1 + S2 + S3 per driver, with the lap each sector came from.

    Validity rule, applied before any sector is considered: a lap the stewards
    DELETED contributes none of its sectors. A deleted lap is not a slow lap, it
    is a lap that did not legally happen, and letting its sector stand would put
    a time in the ideal that the driver was not allowed to keep.

    Pit in/out laps are NOT excluded wholesale — an out lap's third sector can
    be a perfectly legal flying sector — but a sector is only used when its own
    time exists. Nothing is stitched: this is arithmetic over sector times, and
    no telemetry trace is synthesised from it.
    """
    def build():
        ctx, err = _prepare()
        if err:
            return None, err
        session, df = ctx["session"], ctx["df"]
        if df is None or df.empty:
            return None, laps_unavailable_error(session)

        valid = df[~df["isDeleted"]] if "isDeleted" in df else df
        excluded_deleted = int(len(df) - len(valid))

        rows = []
        for abbr, laps in valid.groupby(valid["Driver"].astype(str).str.upper()):
            result = ideal_lap(laps)
            if result["ideal"] is None and result["fastest"] is None:
                continue
            info = ctx["colors"].get(abbr, {})
            rows.append({
                "driver": str(abbr),
                "team": laps["Team"].iloc[0] if "Team" in laps else None,
                "color": info.get("color"), "styleIndex": info.get("styleIndex", 0),
                "fastest": result["fastest"],
                "fastestText": secs_to_str(result["fastest"]),
                "ideal": result["ideal"],
                "idealText": secs_to_str(result["ideal"]),
                # Negative or zero: the ideal can never be slower than the real lap.
                "potential": result["potential"],
                "sameLap": result["sameLap"],
                "sectors": [
                    {"sector": "S1", "seconds": result["s1"], "lap": result["s1Lap"]},
                    {"sector": "S2", "seconds": result["s2"], "lap": result["s2Lap"]},
                    {"sector": "S3", "seconds": result["s3"], "lap": result["s3Lap"]},
                ],
            })
        rows.sort(key=lambda r: (r["ideal"] is None, r["ideal"] if r["ideal"] is not None else 0))

        payload = {
            **ctx["meta"],
            "drivers": rows,
            "deletedLapsExcluded": excluded_deleted,
            "methodology": {
                "source": "Sector times from FastF1 for every lap of the session.",
                "filtering": "Laps deleted by the stewards are excluded entirely. A sector is "
                             "only used if it has a time of its own.",
                "calculation": "Ideal lap = best S1 + best S2 + best S3, which normally come "
                               "from three different laps. "
                               "Potential = ideal minus the real best lap.",
                "assumptions": "The three sectors can be combined as a sum of times.",
                "limitations": "It is arithmetic on sector times, not a reconstructed lap: there "
                               "is no continuous telemetry of the ideal lap and none is "
                               "synthesised.",
            },
        }
        return (payload, session), None

    return _cached("ideallap", build)


@bp.route("/energyroster")
def energy_roster():
    """Which drivers the energy model can analyse, and why not when it cannot.

    Populating a selector must not cost one full energy solve per driver, so
    this runs only the cheap input check: the channels ``condition_lap`` reads
    and the sample-count floor it enforces. The expensive model runs once, for
    the driver and lap actually chosen.
    """
    def build():
        ctx, err = _prepare(telemetry=True)
        if err:
            return None, err
        session, df = ctx["session"], ctx["df"]
        model_supported = _energy_regulation_supported(ctx)
        frame = df.dropna(subset=["secs"]).sort_values("secs")
        order = order_by_results(session, list(frame["Driver"].drop_duplicates()))

        drivers = []
        for abbr in order:
            laps = session.laps.pick_drivers(abbr)
            if laps is None or laps.empty:
                drivers.append({"driver": abbr, "available": False,
                                "reason": "No laps in this session", "laps": []})
                continue
            if not model_supported:
                drivers.append({
                    "driver": abbr, "available": False,
                    "reason": f"The energy model does not cover the {ctx['year']} regulations",
                    "laps": []})
                continue
            try:
                probe = laps.pick_fastest()
            except Exception:  # noqa: BLE001
                probe = None
            if probe is None:
                drivers.append({"driver": abbr, "available": False,
                                "reason": "No usable timed lap", "laps": []})
                continue
            eligibility = lap_energy_eligibility(probe)
            info = ctx["colors"].get(abbr, {})
            drivers.append({
                "driver": abbr,
                "team": probe.get("Team") if isinstance(probe.get("Team"), str) else None,
                "color": info.get("color"),
                "styleIndex": info.get("styleIndex", 0),
                "available": eligibility["available"],
                "reason": eligibility["reason"],
                # The lap the check was run against, so a UI can say what it
                # tested rather than implying every lap was verified.
                "probedLap": int(probe["LapNumber"]) if pd.notna(probe.get("LapNumber")) else None,
                "validSamples": eligibility["samples"],
            })

        payload = {
            **ctx["meta"],
            "drivers": drivers,
            "availableCount": sum(1 for d in drivers if d["available"]),
            "requiredChannels": list(ENERGY_REQUIRED_CHANNELS),
            "minSamples": ENERGY_THRESHOLDS["min_samples"],
            "methodology": {
                "source": "FastF1 car channels for each driver's quickest lap.",
                "filtering": "Input check only: channels present and at least "
                             f"{ENERGY_THRESHOLDS['min_samples']} valid samples.",
                "calculation": "The energy model is not run to populate this list; only its "
                               "inputs are checked.",
                "assumptions": "The quickest lap acts as a probe for the driver. A specific lap "
                               "is validated when it is analysed.",
                "limitations": "Inputs existing does not guarantee that the model converges for "
                               "a given lap.",
            },
        }
        return (payload, session), None

    return _cached("energyroster", build)


@bp.route("/energyranking")
def energy_ranking():
    """One row per driver: how each car managed its energy on its best lap.

    This is the view that answers "who clips, who superclips, who recovers
    most". Every driver's fastest usable lap goes through the same model with
    the same calibration, so the comparison is between cars rather than between
    assumptions — and a driver the model cannot defend is listed as such rather
    than dropped silently.
    """
    def build():
        ctx, err = _prepare(telemetry=True, weather=True)
        if err:
            return None, err
        session, df = ctx["session"], ctx["df"]
        model = _energy_context(ctx)
        if model.regulation.version == "unsupported":
            return None, api_error(
                "The energy model covers the 2026 regulations.", 404)

        fastest = df.dropna(subset=["secs"]).sort_values("secs").drop_duplicates("Driver")
        order = order_by_results(session, list(fastest["Driver"]))
        rows, refused = [], []
        for abbr in order[:MAX_COMPARE_DRIVERS]:
            sub = fastest[fastest["Driver"] == abbr]
            if sub.empty:
                continue
            # The ranking names each driver's own fastest lap explicitly. If
            # that exact lap cannot be found the driver is omitted from the
            # ranking — never swapped for a different lap of theirs.
            try:
                lap, _rule = _resolve_energy_lap(
                    session, df, ctx["kind"], abbr, int(sub.iloc[0]["LapNumber"]), "manual")
            except ComparisonValidationError:
                continue
            payload = analyse_driver_lap(session, model, abbr, lap,
                                         with_traces=False, with_sensitivity=True)
            if payload is None:
                continue
            info = ctx["colors"].get(abbr, {})
            base = {
                "driver": abbr, "team": payload.get("team"),
                "color": info.get("color"), "styleIndex": info.get("styleIndex", 0),
                "lap": payload.get("lap"),
                "lapTime": secs_to_str(td_to_seconds(lap.get("LapTime"))),
                "confidence": (payload.get("confidence") or {}).get("level"),
            }
            if not payload.get("available"):
                base["available"] = False
                base["reason"] = payload.get("reason")
                refused.append(base)
                continue
            base.update({
                "available": True,
                "deployedMj": payload["deployment"]["totalMj"],
                "recoveredMj": payload["recovery"]["totalMj"],
                "bySource": payload["recovery"]["bySource"],
                "clippingPct": payload["clipping"]["lapTimePct"],
                "clippingSeconds": payload["clipping"]["seconds"],
                "clippingEnergyMj": payload["clipping"]["energyMj"],
                "superclipPct": payload["superclipping"]["lapTimePct"],
                "superclipMj": payload["superclipping"]["energyMj"],
                "superclipEvents": payload["superclipping"]["events"],
                "taperPct": payload["taper"]["lapTimePct"],
                "socStartPct": payload["soc"]["startPct"],
                "socMinPct": payload["soc"]["minPct"],
                "socEndPct": payload["soc"]["endPct"],
                "socAbsolute": payload["soc"]["absolute"],
                "socBandPct": payload["soc"]["bandPct"],
                "peakDeployKw": payload["deployment"]["peakKw"],
                "peakRegenKw": payload["recovery"]["peakKw"],
                "deployBandMj": (payload.get("sensitivity") or {}).get("band", {}).get("deployedMj"),
                "recoverBandMj": (payload.get("sensitivity") or {}).get("band", {}).get("recoveredMj"),
                "states": {k: v["timePct"] for k, v in payload["states"].items()},
            })
            rows.append(base)

        if not rows:
            return None, api_error(
                "No lap in this session supports an energy estimate.", 404)

        payload = {
            **ctx["meta"],
            "model": model.to_json(),
            "regulationCard": regulation_card(model.regulation),
            "drivers": rows,
            "refused": refused,
            "stateLabels": STATE_LABELS,
            "methodology": energy_methodology(model),
        }
        return (payload, session), None

    return _cached(_energy_cache_key("energyranking"), build)


@bp.route("/energyrace")
def energy_race():
    """Lap by lap through a stint: where the energy strategy changes.

    A single lap says what a driver did once. A stint says what the team was
    doing, and a change of pattern part-way through one is the interesting
    thing — a car that stops superclipping on lap 12 has been told something.
    """
    def build():
        ctx, err = _prepare(telemetry=True, weather=True)
        if err:
            return None, err
        session, df = ctx["session"], ctx["df"]
        if ctx["kind"] != "race":
            return None, api_error(
                "Lap-by-lap evolution only makes sense in a race or sprint.", 400)
        picks = _energy_picks(df, limit=4)
        model = _energy_context(ctx)
        if model.regulation.version == "unsupported":
            return None, api_error("The energy model covers the 2026 regulations.", 404)

        max_laps = min(int(request.args.get("laps", 20) or 20), 40)
        drivers = []
        for abbr, _ in picks:
            laps = session.laps.pick_drivers(abbr)
            if laps is None or laps.empty:
                continue
            usable = laps[laps["LapTime"].notna() & laps["PitInTime"].isna()
                          & laps["PitOutTime"].isna()].sort_values("LapNumber")
            rows = []
            for _, lap in usable.head(max_laps).iterrows():
                payload = analyse_driver_lap(session, model, abbr, lap,
                                             with_traces=False, with_sensitivity=False)
                if payload is None:
                    continue
                entry = {
                    "lap": payload.get("lap"),
                    "lapTime": secs_to_str(td_to_seconds(lap.get("LapTime"))),
                    "compound": lap.get("Compound") if isinstance(lap.get("Compound"), str) else None,
                    "confidence": (payload.get("confidence") or {}).get("level"),
                    "available": bool(payload.get("available")),
                }
                if payload.get("available"):
                    entry.update({
                        "socStartPct": payload["soc"]["startPct"],
                        "socEndPct": payload["soc"]["endPct"],
                        "socMinPct": payload["soc"]["minPct"],
                        "deployMj": payload["deployment"]["totalMj"],
                        "recoverMj": payload["recovery"]["totalMj"],
                        "bySource": payload["recovery"]["bySource"],
                        "clippingPct": payload["clipping"]["lapTimePct"],
                        "superclipPct": payload["superclipping"]["lapTimePct"],
                    })
                rows.append(entry)
            if not rows:
                continue
            info = ctx["colors"].get(abbr, {})
            drivers.append({
                "driver": abbr, "color": info.get("color"),
                "styleIndex": info.get("styleIndex", 0),
                "team": rows and None, "laps": rows,
            })

        if not drivers:
            return None, api_error("There are no usable laps for the energy evolution.", 404)
        payload = {
            **ctx["meta"],
            "model": model.to_json(),
            "regulationCard": regulation_card(model.regulation),
            "drivers": drivers,
            "stateLabels": STATE_LABELS,
            "methodology": energy_methodology(model),
        }
        return (payload, session), None

    return _cached(_energy_cache_key("energyrace"), build)
