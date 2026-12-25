"""Metric definitions for RLO·TELEMETRY.

One definition, one place. Every chart that talks about "clean laps", "median
pace", "consistency", "ideal lap", "degradation" or "full throttle" resolves it
through this module, so two views can never disagree about what a number means.

Conventions used throughout:

* A missing measurement stays missing (``None``). Nothing here ever substitutes
  0 for "no data".
* Anything *modelled* (fuel correction, degradation slope, aero proxy) is
  returned alongside the parameters it was computed with, so the UI can label it
  as derived rather than observed.
* Filters never drop data silently: every filtered set reports how many laps it
  removed and why.
"""

from __future__ import annotations

import math

import numpy as np
import pandas as pd

from core import (
    COMPOUND_SHORT,
    compound_color,
    num,
    secs_to_str,
    session_kind,
    td_to_seconds,
    td_to_str,
)

# --------------------------------------------------------------------------- #
# Tunables — every threshold in one place, and every one of them is reported to
# the UI through the "methodology" payloads so nothing is a hidden constant.
# --------------------------------------------------------------------------- #
# A lap slower than this multiple of the session benchmark is not representative
# of the car's pace (in-lap after a spin, cool-down, aborted push, traffic).
PACE_THRESHOLD = {
    "quali":    1.07,   # the classic 107% rule: everything else is not a push lap
    "practice": 1.10,   # practice mixes push laps and heavy-fuel running
    "race":     1.07,   # relative to the race's own clean median, not to the best lap
}

# Minimum laps before a distribution/stat is worth showing at all.
MIN_LAPS_DISTRIBUTION = 3
# Minimum consecutive clean laps for a stint to count as a "long run".
MIN_LONG_RUN_LAPS = 5
# Minimum samples before a degradation slope is fitted (below this a regression
# is noise dressed up as a trend).
MIN_DEG_SAMPLES = 4

# Fuel effect used when correcting practice long runs. F1 cars gain roughly this
# much lap time per lap of fuel still on board; it is a MODEL, not a measurement,
# and is always surfaced as such.
FUEL_EFFECT_S_PER_LAP = 0.035
# Bounds for the empirically fitted race fuel coefficient.
FUEL_COEFF_BOUNDS = (0.02, 0.12)

# Throttle is "full" at or above this percentage. Chosen explicitly because
# "max throttle" is ambiguous — telemetry rarely reads a clean 100.
FULL_THROTTLE_PCT = 99.0

# Track-status digits that make a lap unrepresentative.
FLAG_YELLOW, FLAG_SC, FLAG_RED, FLAG_VSC, FLAG_VSC_END = "2", "4", "5", "6", "7"
NEUTRALISED_FLAGS = (FLAG_SC, FLAG_RED, FLAG_VSC, FLAG_VSC_END)


# --------------------------------------------------------------------------- #
# Lap frame
# --------------------------------------------------------------------------- #
def lap_frame(session) -> pd.DataFrame:
    """Normalised copy of ``session.laps`` with the derived columns every
    analysis needs.

    Adds:
        secs        lap time in seconds (NaN when the lap has no time)
        isPitIn/Out whether the lap enters / leaves the pit lane
        isDeleted   lap deleted by the stewards
        hasYellow   a yellow flag was shown during the lap
        isNeutral   SC / VSC / red flag during the lap
        stintLap    1-based lap index within the stint (never NaN)
        tyreAge     TyreLife, falling back to stintLap when TyreLife is missing
    """
    if session is None or session.laps is None or session.laps.empty:
        return pd.DataFrame()
    df = session.laps.copy()
    df["secs"] = df["LapTime"].dt.total_seconds()
    df["isPitIn"] = df["PitInTime"].notna() if "PitInTime" in df else False
    df["isPitOut"] = df["PitOutTime"].notna() if "PitOutTime" in df else False
    df["isPit"] = df["isPitIn"] | df["isPitOut"]
    if "Deleted" in df:
        # .eq(True) keeps NaN out of the result without triggering pandas'
        # object-dtype downcasting warning that .fillna(False) does.
        df["isDeleted"] = df["Deleted"].eq(True)
    else:
        df["isDeleted"] = False
    status = df["TrackStatus"].astype(str) if "TrackStatus" in df else pd.Series("1", index=df.index)
    df["hasYellow"] = status.str.contains(FLAG_YELLOW, regex=False)
    df["isNeutral"] = status.apply(lambda s: any(f in s for f in NEUTRALISED_FLAGS))
    if "Stint" in df:
        df["stintLap"] = df.groupby(["Driver", "Stint"]).cumcount() + 1
    else:
        df["Stint"] = 1
        df["stintLap"] = df.groupby("Driver").cumcount() + 1
    life = df["TyreLife"] if "TyreLife" in df else pd.Series(np.nan, index=df.index)
    df["tyreAge"] = life.fillna(df["stintLap"]).astype(float)
    if "IsAccurate" not in df:
        df["IsAccurate"] = True
    df["IsAccurate"] = df["IsAccurate"].eq(True)
    return df


def _benchmark(df: pd.DataFrame, kind: str) -> float | None:
    """The reference a pace threshold is measured against.

    Practice/qualifying compare to the session's fastest lap. A race has no
    meaningful "fastest lap" benchmark for pace (it is set on low fuel at the
    end), so it compares to the median of the field's timed laps instead.
    """
    timed = df["secs"].dropna()
    if timed.empty:
        return None
    if kind == "race":
        base = df[~df["isPit"] & ~df["isNeutral"]]["secs"].dropna()
        return float(base.median()) if not base.empty else float(timed.median())
    return float(timed.min())


def clean_laps(df: pd.DataFrame, kind: str, *, exclude_yellow: bool = True,
               threshold: float | None = None) -> tuple[pd.DataFrame, dict]:
    """Representative laps for pace analysis, plus a breakdown of what was cut.

    Removed, in this order: laps without a time, pit in/out laps, deleted laps,
    laps run under SC/VSC/red flag, laps run under a yellow flag (optional), and
    finally laps slower than the session-aware pace threshold.

    Returns ``(laps, report)`` where ``report`` explains every exclusion so the
    UI can show it — filtering is never silent.
    """
    if df is None or df.empty:
        return df, {"total": 0, "kept": 0, "removed": {}}
    thr = threshold if threshold is not None else PACE_THRESHOLD.get(kind, 1.07)
    total = len(df)
    removed = {}

    step = df[df["secs"].notna()]
    removed["noTime"] = total - len(step)

    before = len(step)
    step = step[~step["isPit"]]
    removed["pitLap"] = before - len(step)

    before = len(step)
    step = step[~step["isDeleted"]]
    removed["deleted"] = before - len(step)

    before = len(step)
    step = step[~step["isNeutral"]]
    removed["neutralised"] = before - len(step)

    if exclude_yellow:
        before = len(step)
        step = step[~step["hasYellow"]]
        removed["yellow"] = before - len(step)

    bench = _benchmark(step if not step.empty else df, kind)
    cutoff = bench * thr if bench else None
    if cutoff:
        before = len(step)
        step = step[step["secs"] <= cutoff]
        removed["offPace"] = before - len(step)

    report = {
        "total": total,
        "kept": len(step),
        "removed": {k: int(v) for k, v in removed.items() if v},
        "threshold": thr,
        "benchmark": num(bench, 3),
        "cutoff": num(cutoff, 3),
        "basis": "the session median" if kind == "race" else "the session’s fastest lap",
    }
    return step, report


# --------------------------------------------------------------------------- #
# Descriptive statistics
# --------------------------------------------------------------------------- #
def dist_stats(values) -> dict | None:
    """Robust summary of a sample. ``None`` when there is nothing to summarise.

    ``iqr`` — the width of the middle 50 % of the sample, presented in the UI as
    "variación central" — is the consistency measure used across the app: unlike the
    standard deviation it is not destroyed by a single traffic-ruined lap.
    ``std`` is still reported for reference.
    """
    arr = np.asarray([v for v in values if v is not None and np.isfinite(v)], dtype=float)
    if arr.size == 0:
        return None
    q1, med, q3 = (float(np.percentile(arr, p)) for p in (25, 50, 75))
    return {
        "n": int(arr.size),
        "min": num(arr.min(), 3),
        "q1": num(q1, 3),
        "median": num(med, 3),
        "q3": num(q3, 3),
        "max": num(arr.max(), 3),
        "mean": num(arr.mean(), 3),
        "std": num(arr.std(ddof=1), 3) if arr.size > 1 else None,
        "iqr": num(q3 - q1, 3),
        "mad": num(np.median(np.abs(arr - med)), 3) if arr.size > 2 else None,
        "p90": num(np.percentile(arr, 90), 3) if arr.size >= 4 else None,
        "p95": num(np.percentile(arr, 95), 3) if arr.size >= 5 else None,
    }


def kde(values, grid_size: int = 64, pad: float = 0.12) -> dict | None:
    """Gaussian kernel density estimate for the distribution ridge.

    Silverman's rule for the bandwidth, with a floor so a tight cluster of
    near-identical laps still draws a visible shape instead of a spike.
    """
    arr = np.asarray([v for v in values if v is not None and np.isfinite(v)], dtype=float)
    if arr.size < 2:
        return None
    lo, hi = float(arr.min()), float(arr.max())
    span = hi - lo
    if span <= 0:
        span = max(abs(hi) * 1e-3, 0.05)
    lo -= span * pad
    hi += span * pad
    std = float(arr.std(ddof=1)) or span / 4
    iqr = float(np.percentile(arr, 75) - np.percentile(arr, 25))
    sigma = min(std, iqr / 1.349) if iqr > 0 else std
    bw = max(0.9 * sigma * arr.size ** (-0.2), span / 25, 0.01)
    xs = np.linspace(lo, hi, grid_size)
    z = (xs[:, None] - arr[None, :]) / bw
    dens = np.exp(-0.5 * z ** 2).sum(axis=1) / (arr.size * bw * np.sqrt(2 * np.pi))
    peak = float(dens.max()) or 1.0
    return {
        "x": [num(v, 4) for v in xs],
        "y": [num(v / peak, 4) for v in dens],  # normalised 0..1 per driver row
        "bandwidth": num(bw, 4),
    }


def linear_slope(xs, ys) -> tuple[float | None, float | None, int]:
    """Least-squares slope & intercept, or ``(None, None, n)`` when unfittable."""
    x = np.asarray(xs, dtype=float)
    y = np.asarray(ys, dtype=float)
    ok = np.isfinite(x) & np.isfinite(y)
    x, y = x[ok], y[ok]
    if x.size < MIN_DEG_SAMPLES or np.ptp(x) == 0:
        return None, None, int(x.size)
    slope, intercept = np.polyfit(x, y, 1)
    return num(slope, 4), num(intercept, 3), int(x.size)


# --------------------------------------------------------------------------- #
# Per-lap payloads
# --------------------------------------------------------------------------- #
def lap_payload(row, session=None, *, benchmark: float | None = None) -> dict:
    """One lap as the UI needs it: enough for a tooltip, nothing more."""
    secs = num(row.get("secs"), 3)
    compound = row.get("Compound")
    compound = compound if isinstance(compound, str) else None
    return {
        "lap": int(row["LapNumber"]) if pd.notna(row.get("LapNumber")) else None,
        "seconds": secs,
        "time": secs_to_str(secs),
        "delta": num(secs - benchmark, 3) if (secs is not None and benchmark) else None,
        "compound": compound,
        "compoundShort": COMPOUND_SHORT.get((compound or "").upper()),
        "compoundColor": compound_color(compound, session) if compound else None,
        "tyreAge": num(row.get("tyreAge"), 0),
        "stint": int(row["Stint"]) if pd.notna(row.get("Stint")) else None,
        "personalBest": bool(row.get("IsPersonalBest")) if pd.notna(row.get("IsPersonalBest")) else None,
        "yellow": bool(row.get("hasYellow")),
        "neutral": bool(row.get("isNeutral")),
        "pit": bool(row.get("isPit")),
        "deleted": bool(row.get("isDeleted")),
        "speedST": num(row.get("SpeedST"), 1),
        "sectorTimes": {
            "s1": td_to_seconds(row.get("Sector1Time")),
            "s2": td_to_seconds(row.get("Sector2Time")),
            "s3": td_to_seconds(row.get("Sector3Time")),
        },
    }


# --------------------------------------------------------------------------- #
# Ideal lap
# --------------------------------------------------------------------------- #
def ideal_lap(driver_laps: pd.DataFrame) -> dict:
    """Theoretical best: personal-best S1 + S2 + S3.

    The three sectors routinely come from three *different* laps, which is why
    the payload keeps the source lap of each one and the UI labels the result
    "teórica".
    """
    out = {"s1": None, "s2": None, "s3": None, "ideal": None,
           "fastest": None, "potential": None, "sameLap": None,
           "s1Lap": None, "s2Lap": None, "s3Lap": None}
    if driver_laps is None or driver_laps.empty:
        return out
    lap_no = {}
    for key, col in (("s1", "Sector1Time"), ("s2", "Sector2Time"), ("s3", "Sector3Time")):
        if col not in driver_laps:
            continue
        valid = driver_laps[driver_laps[col].notna()]
        if valid.empty:
            continue
        best_row = valid.loc[valid[col].idxmin()]
        out[key] = td_to_seconds(best_row[col])
        lap_no[key] = int(best_row["LapNumber"]) if pd.notna(best_row.get("LapNumber")) else None
        out[key + "Lap"] = lap_no[key]
    timed = driver_laps[driver_laps["secs"].notna()]
    if not timed.empty:
        out["fastest"] = num(timed["secs"].min(), 3)
    if None not in (out["s1"], out["s2"], out["s3"]):
        out["ideal"] = num(out["s1"] + out["s2"] + out["s3"], 3)
        if out["fastest"] is not None:
            # The ideal lap can only be faster than or equal to the real one; a
            # positive number here means the sector data is inconsistent, so
            # clamp rather than publish a nonsense "improvement".
            out["potential"] = num(min(out["ideal"] - out["fastest"], 0.0), 3)
        out["sameLap"] = len({v for v in lap_no.values() if v is not None}) == 1
    return out


# --------------------------------------------------------------------------- #
# Stints & long runs
# --------------------------------------------------------------------------- #
# A long run is a *consecutive* block of laps run at a consistent pace. This is
# the tolerance that decides "consistent": every lap of the block must be within
# this multiple of the block's own fastest lap. Practice stints alternate push
# laps with cool-down laps at +40 s, so without this the "trend line" would be
# fitted through two different programmes at once.
LONG_RUN_TOLERANCE = 1.06


def _consistent_runs(g: pd.DataFrame, tol: float, min_laps: int,
                     contiguous: bool = True) -> list[pd.DataFrame]:
    """Maximal blocks of laps run at a consistent pace within one stint.

    A block breaks on any lap slower than ``tol`` times the block's own fastest
    lap and — in practice and qualifying — on a missing lap number, because
    there the removed lap (in-lap, deleted, yellow) marks the end of that run.
    In a race the stint continues across a removed lap: the tyre keeps ageing
    and the laps either side belong to the same run, so contiguity is not
    required. Only the longest qualifying block per stint is returned.
    """
    if g.empty:
        return []
    laps = g["LapNumber"].to_numpy(dtype=float)
    secs = g["secs"].to_numpy(dtype=float)
    n = len(g)
    best = None
    for i in range(n):
        run_min = secs[i]
        for j in range(i, n):
            if contiguous and j > i and laps[j] != laps[j - 1] + 1:
                break
            run_min = min(run_min, secs[j])
            if secs[j] > run_min * tol:
                break
            # Re-check earlier laps: a late fast lap can lower the block's floor
            # and retro-actively push an earlier lap out of tolerance.
            window = secs[i:j + 1]
            if window.max() > window.min() * tol:
                break
            length = j - i + 1
            if length >= min_laps and (best is None or length > best[1] - best[0]):
                best = (i, j + 1)
    return [g.iloc[best[0]:best[1]]] if best else []


# Finding the race run inside a practice stint.
RUN_BAND = 0.0175          # a lap of the run is within this of the run's median
RUN_BREAK = 1.10           # slower than this times the median is a cool-down, and ends it
RUN_MIN_SHARE = 0.70       # of the laps between its first and last, this many belong
RUN_MAX_GAP = 2            # laps in a row that may be left out inside it


def practice_run(stint: pd.DataFrame, min_laps: int = MIN_LONG_RUN_LAPS) -> set:
    """Index labels of the laps that make up the race run of a practice stint.

    A race run is a stretch of laps at one steady pace. It is found by pace, not
    by flags: a lap deleted for track limits, or run while a yellow was out at
    the other end of the circuit, is still a lap of the run if its time says so.
    Dropping those is what used to split a twelve-lap run into pieces too short
    to count. A lap lost to traffic is left out without ending the run; a
    cool-down lap, a neutralised lap or a lap with no time does end it, which is
    what keeps push-cool-push qualifying work from passing as race pace.
    """
    stint = stint.sort_values("LapNumber")
    secs = stint["secs"].to_numpy(dtype=float)
    usable = (np.isfinite(secs) & ~stint["isPit"].to_numpy(dtype=bool)
              & ~stint["isNeutral"].to_numpy(dtype=bool))
    laps = stint["LapNumber"].to_numpy(dtype=float)
    best, best_key = [], None
    for i in range(len(secs)):
        if not usable[i]:
            continue
        for j in range(i + 1, len(secs)):
            if not usable[j] or laps[j] != laps[j - 1] + 1:
                break
            window = secs[i:j + 1]
            if len(window) < min_laps:
                continue
            median = float(np.median(window))
            if window.max() > median * RUN_BREAK:
                continue
            kept = np.abs(window / median - 1) <= RUN_BAND
            if not (kept[0] and kept[-1]) or kept.sum() < min_laps or kept.mean() < RUN_MIN_SHARE:
                continue
            gaps = np.diff(np.flatnonzero(kept)) - 1
            if gaps.size and gaps.max() > RUN_MAX_GAP:
                continue
            key = (int(kept.sum()), -float(window[kept].std()))
            if best_key is None or key > best_key:
                best_key = key
                best = [i + int(k) for k in np.flatnonzero(kept)]
    return set(stint.index[best])


def stint_catalogue(df: pd.DataFrame, *, min_laps: int = MIN_LONG_RUN_LAPS, session=None) -> list[dict]:
    """Every practice stint with three or more timed laps, lap by lap.

    Each lap says whether it belongs to the race run (``auto``) and, if not,
    why, so the choice can be seen and changed instead of taken on trust.
    """
    out = []
    if df is None or df.empty:
        return out
    for (abbr, stint_no), grp in df.groupby(["Driver", "Stint"], dropna=True):
        grp = grp.sort_values("LapNumber")
        running = grp[grp["secs"].notna() & ~grp["isPit"]]
        if len(running) < 3:
            continue
        run = practice_run(grp, min_laps)
        base = grp.loc[sorted(run, key=lambda k: grp.at[k, "LapNumber"])] if run else running
        median = float(base["secs"].median())
        first, last = base["LapNumber"].min(), base["LapNumber"].max()
        laps = []
        for idx, r in grp.iterrows():
            seconds = r["secs"]
            auto = idx in run
            reason = None
            if not auto:
                if pd.isna(seconds):
                    reason = "no time"
                elif r["isPit"]:
                    reason = "in or out lap"
                elif r["isNeutral"]:
                    reason = "safety car or red flag"
                elif not run:
                    reason = "no steady run in this stint"
                elif seconds > median * RUN_BREAK:
                    reason = "cool-down lap"
                elif seconds > median * (1 + RUN_BAND):
                    reason = "slow: traffic or a mistake"
                elif seconds < median * (1 - RUN_BAND):
                    reason = "push lap"
                elif not first <= r["LapNumber"] <= last:
                    reason = "outside the run"
                else:
                    reason = "off the pace of the run"
            laps.append({
                "lap": int(r["LapNumber"]), "seconds": num(seconds, 3),
                "age": num(r["tyreAge"], 0), "stintLap": int(r["stintLap"]),
                "auto": auto, "reason": reason,
                "deleted": bool(r["isDeleted"]), "yellow": bool(r["hasYellow"]),
            })
        compound = grp.iloc[0].get("Compound")
        compound = compound if isinstance(compound, str) else None
        out.append({
            "driver": abbr, "team": grp.iloc[0].get("Team"),
            "stint": int(stint_no), "compound": compound,
            "compoundShort": COMPOUND_SHORT.get((compound or "").upper()),
            "compoundColor": compound_color(compound, session) if compound else None,
            "laps": laps,
        })
    return out


def detect_stints(df: pd.DataFrame, kind: str, *, min_laps: int = MIN_LONG_RUN_LAPS,
                  session=None, tolerance: float = LONG_RUN_TOLERANCE) -> list[dict]:
    """Real running stints, with pace and degradation per stint.

    Within each driver's stint the laps are reduced to those that could belong
    to a long run — no pit in/out, not deleted, no SC/VSC/red flag, no yellow —
    and then cut into consecutive consistent blocks (see ``_consistent_runs``).
    A stint only qualifies when such a block reaches ``min_laps``.

    Outside a race the run is found by its pace instead (see ``practice_run``).
    """
    if df is None or df.empty:
        return []
    out = []
    for (abbr, stint_no), grp in df.groupby(["Driver", "Stint"], dropna=True):
        grp = grp.sort_values("LapNumber")
        usable = grp[
            grp["secs"].notna() & ~grp["isPit"] & ~grp["isDeleted"]
            & ~grp["isNeutral"] & ~grp["hasYellow"]
        ]
        if kind == "race":
            runs = _consistent_runs(usable, tolerance, min_laps, contiguous=False) \
                if len(usable) >= min_laps else []
        else:
            chosen = practice_run(grp, min_laps)
            runs = [grp[grp.index.isin(chosen)]] if chosen else []
        for run in runs:
            secs = run["secs"].to_numpy(dtype=float)
            ages = run["tyreAge"].to_numpy(dtype=float)
            slope, intercept, n_fit = linear_slope(ages, secs)
            stats = dist_stats(secs)
            compound = run.iloc[0].get("Compound")
            compound = compound if isinstance(compound, str) else None
            fresh = run.iloc[0].get("FreshTyre")
            out.append({
                "driver": abbr,
                "team": run.iloc[0].get("Team"),
                "stint": int(stint_no) if pd.notna(stint_no) else None,
                "compound": compound,
                "compoundShort": COMPOUND_SHORT.get((compound or "").upper()),
                "compoundColor": compound_color(compound, session) if compound else None,
                "fresh": bool(fresh) if pd.notna(fresh) else None,
                "startLap": int(run["LapNumber"].min()),
                "endLap": int(run["LapNumber"].max()),
                "laps": int(len(run)),
                "ageStart": num(ages.min(), 0),
                "ageEnd": num(ages.max(), 0),
                "stats": stats,
                "degradation": slope,
                "degSamples": n_fit,
                "degIntercept": intercept,
                "points": [
                    {
                        "age": num(r["tyreAge"], 0),
                        "stintLap": int(r["stintLap"]),
                        "lap": int(r["LapNumber"]),
                        "seconds": num(r["secs"], 3),
                    }
                    for _, r in run.iterrows()
                ],
            })
    out.sort(key=lambda s: (s["stats"] or {}).get("median") or 9e9)
    return out


def fuel_coefficient(df: pd.DataFrame, kind: str) -> tuple[float, str]:
    """Fuel effect in seconds per lap of fuel, plus how it was obtained.

    In a race the whole-race lap-time trend is dominated by the car getting
    lighter (tyre stints reset), so the median per-driver slope is a decent
    empirical estimate. Practice runs are too short and too varied for that, so
    they use the documented model constant.
    """
    if kind == "race" and df is not None and not df.empty:
        clean = df[df["secs"].notna() & ~df["isPit"] & ~df["isNeutral"]]
        slopes = []
        for _abbr, g in clean.groupby("Driver"):
            if len(g) >= 8:
                s, _i, _n = linear_slope(g["LapNumber"], g["secs"])
                if s is not None:
                    slopes.append(s)
        if slopes:
            coeff = -float(np.median(slopes))
            lo, hi = FUEL_COEFF_BOUNDS
            return round(min(max(coeff, lo), hi), 4), "fitted from this race’s own laps"
    return FUEL_EFFECT_S_PER_LAP, "the RLO model constant (not fittable in short sessions)"


def fuel_correct_stint(points: list[dict], coeff: float) -> list[dict]:
    """Remove the fuel-burn trend inside a stint.

    Every lap is brought back to the fuel load of the stint's first lap, so what
    remains is tyre behaviour rather than a lighter car. Modelled, not measured.
    """
    if not points:
        return []
    base = min(p["stintLap"] for p in points)
    return [
        dict(p, seconds=num(p["seconds"] + coeff * (p["stintLap"] - base), 3))
        for p in points
    ]


# --------------------------------------------------------------------------- #
# Telemetry-derived metrics
# --------------------------------------------------------------------------- #
def full_throttle_share(tel: pd.DataFrame) -> dict | None:
    """Share of lap TIME spent at full throttle (>= FULL_THROTTLE_PCT).

    Weighted by the real elapsed time between samples — telemetry samples are
    not evenly spaced, so counting samples would quietly bias the number.
    """
    if tel is None or tel.empty or "Throttle" not in tel or "Time" not in tel:
        return None
    t = tel["Time"].dt.total_seconds().to_numpy(dtype=float)
    thr = tel["Throttle"].to_numpy(dtype=float)
    brk = np.asarray(tel["Brake"], dtype=float) if "Brake" in tel else np.zeros_like(thr)
    if t.size < 10:
        return None
    # Data-quality gate. Some laps come back with a flat, all-zero throttle
    # channel — that is a missing measurement, not a lap driven without
    # throttle, and reporting it as "0 % full throttle" would be a lie.
    finite = thr[np.isfinite(thr)]
    if finite.size < 10 or float(finite.max()) < 50 or float(finite.std()) < 1e-6:
        return None
    dt = np.clip(np.diff(t), 0, None)
    total = float(dt.sum())
    if total <= 0:
        return None
    thr_s, brk_s = thr[:-1], brk[:-1] > 0.5
    full = (~brk_s) & (thr_s >= FULL_THROTTLE_PCT)
    lift = (~brk_s) & (thr_s <= 3)
    partial = ~(brk_s | full | lift)
    pct = lambda m: num(dt[m].sum() / total * 100, 1)  # noqa: E731
    return {
        "full": pct(full), "brake": pct(brk_s), "lift": pct(lift), "partial": pct(partial),
        "seconds": num(total, 2),
    }


def smooth(x, window):
    """Centred moving average, length-preserving, edge-padded."""
    arr = np.asarray(x, dtype=float)
    if len(arr) < window or window < 2:
        return arr
    pad = window // 2
    return np.convolve(np.pad(arr, pad, mode="edge"), np.ones(window) / window, mode="valid")[:len(arr)]


# Physical guards for the derived accelerations. These are not display limits:
# they are the point at which the arithmetic stops describing a car and starts
# describing the noise in a position trace.
MIN_SAMPLE_STEP_M = 0.5      # two samples closer than this share a heading
MIN_SAMPLE_STEP_S = 0.005    # and, in time, carry no usable speed difference
MAX_CORNER_CURVATURE = 1 / 8.0   # a radius under 8 m is tighter than any F1 corner
G_LIMIT = 6.0                # last-resort clamp, in g


def _median_filter(x, window: int):
    """Length-preserving median filter. Kills isolated spikes without dragging
    the neighbours towards them the way a moving average does."""
    arr = np.asarray(x, dtype=float)
    if window < 3 or arr.size < window:
        return arr
    pad = window // 2
    padded = np.pad(arr, pad, mode="edge")
    strides = np.lib.stride_tricks.sliding_window_view(padded, window)
    return np.nanmedian(strides, axis=-1)[: arr.size]


def _bridge_clamped(x, limit: float):
    """Treat a value sitting on the physical clamp as a gap, not as a reading.

    Once curvature and sample steps are guarded, anything still reaching the
    limit is an artefact in the trace — a jump in the speed channel, a position
    sample in the wrong place. Holding it at the clamp would publish a 6 g
    braking event that never happened; bridging it says the truth, which is
    that this instant is unknown and lies between its neighbours.
    """
    arr = np.asarray(x, dtype=float).copy()
    arr[np.abs(arr) >= limit * 0.999] = np.nan
    return _fill_gaps(arr)


def _fill_gaps(x):
    """Linear interpolation across NaN runs, edges held.

    A gap is not a zero. Left as zero, a missing curvature sample reads as "the
    car was going straight here", which in the middle of a corner is a
    fabrication; interpolating across it says "we do not know, and it was
    between these two things we do know".
    """
    arr = np.asarray(x, dtype=float)
    bad = ~np.isfinite(arr)
    if not bad.any():
        return arr
    if bad.all():
        return np.zeros_like(arr)
    idx = np.arange(arr.size)
    arr[bad] = np.interp(idx[bad], idx[~bad], arr[~bad])
    return arr


def derived_accelerations(tel: pd.DataFrame) -> dict | None:
    """Longitudinal and lateral acceleration in g, derived from the public feed.

    Neither is transmitted. Longitudinal comes from differentiating speed once;
    lateral from the curvature of the logged racing line, which means
    differentiating position twice. That second one is the hard one: position is
    noisy, and a naive heading difference divided by a distance step blows up
    every time two samples land on top of each other — which is often enough
    that the result used to spend one percent of the lap pinned to the clamp.

    So the pipeline guards the arithmetic rather than the output: sample steps
    below a physical floor are treated as gaps and interpolated, curvature is
    limited to a radius no F1 corner is tighter than, and a median filter takes
    out the spikes before a moving average smooths what is left. The clamp at
    +/-6 g is still there, but it should almost never be what stops a value.

    These are ESTIMATES. They are consistent between drivers of the same
    session, which is what makes a comparison meaningful, but they are not the
    values on the team's own telemetry.
    """
    if tel is None or tel.empty or "Speed" not in tel or "Time" not in tel:
        return None
    t = tel["Time"].dt.total_seconds().to_numpy(dtype=float)
    v = tel["Speed"].to_numpy(dtype=float) / 3.6
    if t.size < 12:
        return None

    # Longitudinal: speed is a clean channel, so it only needs a gap guard and a
    # light smooth. Heavier smoothing would flatten the short braking peaks that
    # are the interesting part.
    dt = np.gradient(t)
    dt = np.where(np.abs(dt) < MIN_SAMPLE_STEP_S, np.nan, dt)
    a_long = _fill_gaps(np.gradient(v) / dt) / 9.81
    a_long = smooth(_median_filter(a_long, 3), 3)
    a_long = np.clip(_bridge_clamped(a_long, G_LIMIT), -G_LIMIT, G_LIMIT)

    if "X" not in tel or "Y" not in tel or "Distance" not in tel:
        return {"aLong": a_long, "aLat": None}

    dist = tel["Distance"].to_numpy(dtype=float)
    xs = smooth(tel["X"].to_numpy(dtype=float), 7)
    ys = smooth(tel["Y"].to_numpy(dtype=float), 7)
    heading = np.unwrap(np.arctan2(np.gradient(ys), np.gradient(xs)))

    step = np.gradient(dist)
    step = np.where(np.abs(step) < MIN_SAMPLE_STEP_M, np.nan, step)
    curvature = _fill_gaps(np.gradient(heading) / step)
    curvature = np.clip(curvature, -MAX_CORNER_CURVATURE, MAX_CORNER_CURVATURE)
    curvature = _median_filter(curvature, 5)

    a_lat = smooth(v ** 2 * curvature / 9.81, 9)
    a_lat = np.clip(_bridge_clamped(a_lat, G_LIMIT), -G_LIMIT, G_LIMIT)
    return {"aLong": a_long, "aLat": a_lat}


# The window a deceleration has to be held for before it counts as a peak.
# The public feed samples at roughly 8 Hz, so a single sample is one eighth of a
# second of evidence — enough for a differentiation artefact, not enough for a
# physical claim.
SUSTAINED_WINDOW_S = 0.25


def peak_sustained_deceleration(a_long, t, window_s: float = SUSTAINED_WINDOW_S):
    """The deepest deceleration HELD for at least `window_s`, in g (negative).

    Taking the single most negative sample of a differentiated 8 Hz speed trace
    and calling it "peak deceleration" reports the noise floor as a physical
    measurement: at that sample rate one bad pair of readings is worth several g.

    So a value only counts if every sample within the window is at least that
    deep — a rolling maximum over the window, then the minimum of that. An
    isolated spike cannot produce a result, because the samples on either side
    of it pull the window's maximum back up.

    On ANT's 2026 Dutch FP1 lap this is the difference between reporting -5.14 g
    (one sample) and -4.55 g (held for a quarter of a second). The second number
    is the one a brake trace supports.
    """
    a = np.asarray(a_long, dtype=float)
    tt = np.asarray(t, dtype=float)
    if a.size < 2 or a.size != tt.size:
        return None
    best = None
    j = 0
    for i in range(a.size):
        while tt[i] - tt[j] > window_s:
            j += 1
        if i <= j:
            continue
        held = float(np.nanmax(a[j:i + 1]))
        if np.isfinite(held) and (best is None or held < best):
            best = held
    return best


def resample_by_distance(tel: pd.DataFrame, grid_fraction: np.ndarray) -> dict | None:
    """Put one lap's channels on a shared normalised-distance grid.

    Comparing two laps sample-by-sample is wrong — the cars log at different
    rates and cover slightly different measured distances. Each lap is therefore
    interpolated onto the *fraction of lap completed*, which also guarantees the
    delta at the finish line equals the real lap-time difference.
    """
    if tel is None or tel.empty or "Distance" not in tel:
        return None
    dist = tel["Distance"].to_numpy(dtype=float)
    if dist.size < 10 or dist[-1] <= 0:
        return None
    frac = dist / dist[-1]
    out = {"lapDistance": num(dist[-1], 1)}
    channels = {
        "speed": "Speed", "throttle": "Throttle", "brake": "Brake",
        "rpm": "RPM", "gear": "nGear", "drs": "DRS",
    }
    for key, col in channels.items():
        if col in tel:
            out[key] = np.interp(grid_fraction, frac, tel[col].to_numpy(dtype=float))
    out["time"] = np.interp(grid_fraction, frac, tel["Time"].dt.total_seconds().to_numpy(dtype=float))
    if "X" in tel and "Y" in tel:
        out["x"] = np.interp(grid_fraction, frac, tel["X"].to_numpy(dtype=float))
        out["y"] = np.interp(grid_fraction, frac, tel["Y"].to_numpy(dtype=float))
    return out

def adaptive_mini_sector_count(lap_distance: float) -> int:
    """Current v2 resolution rule: approximately 150–200 m per mini-sector."""
    if not lap_distance or lap_distance <= 0:
        return 25
    return int(max(20, min(40, round(lap_distance / 170))))


def mini_sector_dominance(tels: list[pd.DataFrame], n_sectors: int) -> dict | None:
    """Who is quickest through each mini-sector, decided by TIME.

    The lap is cut into ``n_sectors`` equal-distance slices and each driver's
    transit time through a slice is compared at full float precision, before any
    rounding. Every slice is awarded to exactly one driver — there is no tie
    threshold, because a threshold turns a real (if small) advantage into a grey
    segment that belongs to nobody.

    Should two transit times come out bit-for-bit identical — which resampling
    onto a shared grid can produce — the slice goes to whoever reached its end
    first, i.e. the smaller cumulative time from the start of the lap.
    """
    if not tels or len(tels) < 2:
        return None
    bounds = np.linspace(0.0, 1.0, n_sectors + 1)
    transit, cumulative = [], []
    for tel in tels:
        if tel is None or tel.empty or "Distance" not in tel:
            return None
        d = tel["Distance"].to_numpy(dtype=float)
        if d.size < 10 or d[-1] <= 0:
            return None
        t = tel["Time"].dt.total_seconds().to_numpy(dtype=float)
        at = np.interp(bounds, d / d[-1], t)
        at = at - at[0]                      # elapsed from the start of the lap
        transit.append(np.diff(at))
        cumulative.append(at[1:])            # cumulative time at each slice's end
    mat = np.vstack(transit)
    cum = np.vstack(cumulative)

    # Lexicographic ranking down each column: transit time first, cumulative
    # time at the end of the slice as the tie-break. np.lexsort treats the LAST
    # key as primary, hence the order of the tuple.
    order = np.lexsort((cum, mat), axis=0)
    winner = order[0]
    best = np.take_along_axis(mat, order[:1], axis=0)[0]
    second = np.take_along_axis(mat, order[1:2], axis=0)[0] if mat.shape[0] > 1 else best
    margin = second - best

    wins = [int(np.count_nonzero(winner == i)) for i in range(mat.shape[0])]
    return {
        "bounds": [num(b, 4) for b in bounds],
        "winner": [int(w) for w in winner],
        # Kept at higher precision than the display needs: the adjudication runs
        # on the raw floats, and this is only the reported margin.
        "margin": [num(m, 4) for m in margin],
        "times": [[num(v, 3) for v in row] for row in mat],
        "cumulative": [[num(v, 3) for v in row] for row in cum],
        "wins": wins,
    }


# --------------------------------------------------------------------------- #
# Driving state, and the estimate of lift & coast
#
# Every threshold either analysis uses lives here, once. They are quoted back to
# the reader in the methodology of every chart built on them, so a number that
# is not written down here is a number nobody can check.
# --------------------------------------------------------------------------- #
DRIVING_STATE = {
    # Throttle at or above this counts as full. The pedal rarely reads a clean
    # 100 for long, so the last percent is noise, not lifting.
    "full_throttle_pct": 99.0,
    # Throttle at or below this, with no brake, is the car coasting.
    "coast_throttle_pct": 5.0,
    # FastF1 publishes Brake as 0/1; anything above this is the pedal down.
    "brake_active": 0.5,
}

LIFT_AND_COAST = {
    # The driver has to have been ON the throttle shortly before the lift,
    # otherwise a slow corner exit would read as an energy-saving decision.
    "prior_throttle_pct": 60.0,
    "prior_lookback_m": 90.0,
    # A coast has to last long enough to be a choice rather than a pedal
    # transition between throttle and brake.
    "min_duration_s": 0.30,
    "min_distance_m": 25.0,
    # And it has to lead somewhere: a coast that is not followed by braking is
    # a corner being managed, not a braking point being brought forward.
    "max_gap_to_brake_s": 3.0,
    "max_gap_to_brake_m": 250.0,
    # The car must actually be slowing during the coast.
    "min_speed_drop_kmh": 2.0,
}


def telemetry_quality(tel: pd.DataFrame) -> dict:
    """Which channels of one lap can be trusted, one flag each.

    A lap is rarely all good or all bad. RUS in the 2026 Dutch FP1 came back
    with speed and position intact and a throttle trace pinned flat at zero:
    that is a missing measurement, and reporting it as "0 % full throttle"
    would invent a fact. Each channel is judged on its own so the driver can
    still appear in the analyses his good channels support.
    """
    out = {"speed": False, "throttle": False, "brake": False, "gear": False, "position": False}
    if tel is None or tel.empty:
        return out
    n = len(tel)
    if n < 10:
        return out

    def varies(col, floor=None):
        if col not in tel:
            return False
        arr = pd.to_numeric(tel[col], errors="coerce").to_numpy(dtype=float)
        arr = arr[np.isfinite(arr)]
        if arr.size < 10 or float(arr.std()) < 1e-6:
            return False
        return True if floor is None else float(arr.max()) >= floor

    out["speed"] = varies("Speed", floor=50)
    # A real lap reaches most of the throttle range somewhere.
    out["throttle"] = varies("Throttle", floor=50)
    out["gear"] = varies("nGear", floor=2)
    if "Brake" in tel:
        brk = pd.to_numeric(tel["Brake"], errors="coerce").to_numpy(dtype=float)
        brk = brk[np.isfinite(brk)]
        # Brake is boolean, so "varies" is the wrong test: it just has to be
        # pressed at least once on a timed lap.
        out["brake"] = brk.size >= 10 and float(brk.max()) > DRIVING_STATE["brake_active"]
    out["position"] = "X" in tel and "Y" in tel and "Distance" in tel
    return out


def _shares_to_100(values: dict, digits: int = 1) -> dict:
    """Round shares so they still add up to exactly 100.

    Rounding four numbers independently gives 99.9 or 100.1 about half the
    time, and a stacked bar that does not close is a bar nobody trusts. Largest
    remainder: everything rounds down, then the spare units go to whoever lost
    the most in the rounding.
    """
    step = 10 ** -digits
    scaled = {k: (v or 0.0) / step for k, v in values.items()}
    floors = {k: math.floor(v) for k, v in scaled.items()}
    missing = int(round(sum(scaled.values()) - sum(floors.values())))
    order = sorted(scaled, key=lambda k: scaled[k] - floors[k], reverse=True)
    for k in order[:max(0, missing)]:
        floors[k] += 1
    return {k: round(v * step, digits) for k, v in floors.items()}


def driving_state(tel: pd.DataFrame, basis: str = "time") -> dict | None:
    """How one lap was driven, as four shares that add up to 100 %.

    Exactly one state per interval between samples, decided in priority order —
    braking beats everything, then full throttle, then coasting, and whatever is
    left is partial throttle. The states cannot overlap by construction, which
    is what lets the four numbers be read as one bar.

    ``basis`` weights each interval by the real elapsed time (default) or by the
    distance covered. Telemetry is not evenly sampled, so counting samples would
    quietly bias the result towards wherever the car was logging fastest.
    """
    if tel is None or tel.empty or "Time" not in tel:
        return None
    quality = telemetry_quality(tel)
    if not quality["throttle"]:
        return None

    t = tel["Time"].dt.total_seconds().to_numpy(dtype=float)
    thr = pd.to_numeric(tel["Throttle"], errors="coerce").to_numpy(dtype=float)
    brk = (pd.to_numeric(tel["Brake"], errors="coerce").to_numpy(dtype=float)
           if "Brake" in tel else np.zeros_like(thr))
    if t.size < 10:
        return None

    dt = np.clip(np.diff(t), 0, None)
    if "Distance" in tel:
        d = tel["Distance"].to_numpy(dtype=float)
        ds = np.clip(np.diff(d), 0, None)
    else:
        ds = None
    weight = ds if (basis == "distance" and ds is not None) else dt
    total = float(np.nansum(weight))
    if total <= 0:
        return None

    thr_s = thr[:-1]
    brk_s = brk[:-1] > DRIVING_STATE["brake_active"]
    braking = brk_s
    full = (~braking) & (thr_s >= DRIVING_STATE["full_throttle_pct"])
    coast = (~braking) & (thr_s <= DRIVING_STATE["coast_throttle_pct"])
    partial = ~(braking | full | coast)

    raw = {
        "full": float(np.nansum(weight[full])) / total * 100,
        "partial": float(np.nansum(weight[partial])) / total * 100,
        "coast": float(np.nansum(weight[coast])) / total * 100,
        "brake": float(np.nansum(weight[braking])) / total * 100,
    }
    shares = _shares_to_100(raw)
    return {
        **shares,
        # Full precision kept alongside the display values: the rounding is for
        # the bar, not for the arithmetic.
        "exact": {k: num(v, 4) for k, v in raw.items()},
        "basis": "distance" if weight is ds else "time",
        "seconds": num(float(np.nansum(dt)), 2),
        "metres": num(float(np.nansum(ds)), 1) if ds is not None else None,
        "samples": int(t.size),
        "thresholds": dict(DRIVING_STATE),
    }


def driving_state_bases(tel: pd.DataFrame) -> dict | None:
    """The same lap weighted both ways, from one telemetry frame.

    The share of a lap spent braking is a genuinely different number weighted by
    elapsed time than by distance covered — a braking zone is a large slice of
    the seconds and a small slice of the metres — and both readings are worth
    having. Computing them together here is what lets a caller offer the choice
    without resolving the lap a second time to ask the other question.

    Returns ``{"time": {...}, "distance": {...}}``, or None when the lap cannot
    be classified at all.
    """
    by_time = driving_state(tel, basis="time")
    if by_time is None:
        return None
    return {"time": by_time, "distance": driving_state(tel, basis="distance")}


CORNER_TABLE = {
    # How far a corner's analysis window may reach either side of the corner's
    # published reference point. Beyond this the metres belong to a straight,
    # not to the corner, whatever the neighbouring corner is doing.
    "max_before_m": 200.0,
    "max_after_m": 200.0,
    # Reuse the validated braking-detection rules verbatim, so a brake start in
    # the corner table and a brake point in the braking overview are the same
    # measurement read over different bounds.
    "brake_active": DRIVING_STATE["brake_active"],
    "brake_gap_m": 25.0,
    "brake_throttle_break_pct": 80.0,
    # Throttle is back on when it crosses this and STAYS across it — a single
    # sample above the line during a correction is not a recovery.
    "throttle_recovery_pct": 20.0,
    "throttle_hold_m": 15.0,
    "full_throttle_pct": DRIVING_STATE["full_throttle_pct"],
    # Below this many samples a window cannot support any of these readings.
    "min_samples": 4,
    # A region has to be worth more than this to be published as a place the
    # lap was won. Transit times are interpolated onto each series' own trace,
    # so a margin thinner than a few milliseconds is the interpolation talking,
    # not the driver. The segment is still ADJUDICATED below this — it is only
    # the headline list that stays quiet about it.
    "min_region_seconds": 0.005,
    # A region never spans more than this. Merging adjacent segments with the
    # same winner is what stops one gain being reported as several; without a
    # cap it does the opposite, and a lap where one series is quicker
    # everywhere collapses into a single region reading "T5-T18, 3.1 s", which
    # answers "where?" with "everywhere". A longer run of the same winner is
    # reported as consecutive regions instead.
    "max_region_m": 1200.0,
}


def corner_windows(corners: list, lap_distance: float) -> list:
    """One NON-OVERLAPPING analysis window per corner, from reference geometry.

    Each window is centred on the corner's published reference distance and cut
    at the midpoint to each neighbour, then capped at ``max_before_m`` /
    ``max_after_m`` so a corner at the end of a kilometre straight is not
    credited with the straight.

    Non-overlap is the whole point rather than a tidiness detail. These windows
    are both the rows of the corner table and the units that "where the time
    went" adds up, and two windows sharing metres would report the same tenth of
    a second twice — once for each corner that contained it.

    Windows are built from the REFERENCE session's geometry and applied to every
    series' own distance axis, which is the same Phase-1 convention the braking
    analysis already uses. Layout differences between seasons are reported by
    the compatibility block rather than silently rescaled here.
    """
    usable = [c for c in (corners or []) if c.get("distance") is not None]
    if not usable:
        return []
    span = float(lap_distance) if lap_distance and float(lap_distance) > 0 else None
    ordered = sorted(usable, key=lambda c: float(c["distance"]))
    out = []
    for position, corner in enumerate(ordered):
        centre = float(corner["distance"])
        start = centre - CORNER_TABLE["max_before_m"]
        end = centre + CORNER_TABLE["max_after_m"]
        if position > 0:
            start = max(start, (float(ordered[position - 1]["distance"]) + centre) / 2.0)
        if position < len(ordered) - 1:
            end = min(end, (centre + float(ordered[position + 1]["distance"])) / 2.0)
        if span is not None:
            start = max(0.0, start)
            end = min(span, end)
        if end - start <= 0:
            continue
        out.append({
            "number": corner.get("number"),
            "label": corner.get("label") or str(corner.get("number")),
            "distance": num(centre, 1),
            "start": num(start, 1),
            "end": num(end, 1),
        })
    return out


def lap_segments(windows: list, lap_distance: float) -> list:
    """The whole lap as consecutive, non-overlapping, gap-free pieces.

    Corner windows, plus the links between them, plus whatever is left at each
    end. Every metre of the lap belongs to exactly one piece, which is what
    makes a sum over pieces a sum over the lap and not an approximation of one.
    """
    span = float(lap_distance) if lap_distance and float(lap_distance) > 0 else None
    if not windows or span is None:
        return ([] if span is None
                else [{"kind": "link", "label": "Whole lap", "start": 0.0,
                       "end": num(span, 1), "corner": None, "after": None}])
    segments = []
    cursor = 0.0
    for window in windows:
        start = float(window["start"])
        if start - cursor > 1e-6:
            previous = segments[-1]["corner"] if segments and segments[-1]["corner"] else None
            segments.append({
                "kind": "link",
                # A link is named for the corner it leads out of, because that is
                # how a driver describes it: "the exit of 12", not "the bit
                # between 12 and 13".
                "label": f"Exit of T{previous}" if previous else "Up to T"
                         f"{window['number']}",
                "start": num(cursor, 1), "end": num(start, 1),
                "corner": None, "after": previous,
            })
        segments.append({
            "kind": "corner",
            "label": f"T{window['label']}",
            "start": num(start, 1), "end": num(float(window["end"]), 1),
            "corner": window["number"], "after": None,
        })
        cursor = float(window["end"])
    # Compared at the precision the edges are published at. A window's end is
    # already rounded to a tenth, the lap length is not, and comparing the two
    # raw emitted a 0.04 m "segment" whenever the last corner's window reached
    # the line — found on Madrid 2026, where it surfaced as a 0 m tramo.
    if num(span, 1) - cursor > 1e-6:
        previous = segments[-1]["corner"] if segments and segments[-1]["corner"] else None
        segments.append({
            "kind": "link",
            "label": f"Exit of T{previous}" if previous else "Up to the finish",
            "start": num(cursor, 1), "end": num(span, 1),
            "corner": None, "after": previous,
        })
    return segments


def _zero(value):
    """Fold -0.0 into 0.0. A distance of "minus zero metres" is a rounding
    artefact, and it reads as a measurement."""
    if value is None:
        return None
    return 0.0 if value == 0 else value


def _interp_at(distance, values, target):
    """A channel read at an exact distance, or None outside the trace."""
    if distance is None or len(distance) < 2:
        return None
    if target < distance[0] - 1e-6 or target > distance[-1] + 1e-6:
        return None
    return float(np.interp(target, distance, values))


def _first_sustained(dist, values, lo, hi, threshold, hold_m):
    """First index in [lo, hi] where ``values`` crosses and STAYS above.

    "Stays" means it does not drop back below the threshold before ``hold_m``
    further metres, or before the end of the window. Without that guard a single
    sample of throttle during a mid-corner correction reads as the throttle
    coming back on, which is the one thing this measurement is for.
    """
    for i in range(lo, hi + 1):
        if not np.isfinite(values[i]) or values[i] < threshold:
            continue
        limit = dist[i] + hold_m
        held = True
        j = i
        while j <= hi and dist[j] <= limit:
            if not np.isfinite(values[j]) or values[j] < threshold:
                held = False
                break
            j += 1
        # Running out of window is not a failure to hold: there is simply no
        # more evidence, and the crossing that was observed is what is reported.
        if held:
            return i
    return None


def corner_window_metrics(ch: dict, windows: list) -> list:
    """Per-corner numbers over the non-overlapping windows.

    One entry per window, or None where the window holds too little of the trace
    to support any reading. Inside an entry every field is independently None
    when that particular measurement is not there: a corner a driver took
    without braking has no brake start, and reporting 0 m would say he braked
    exactly at the apex.

    Definitions, all on the series' OWN distance and time axes:

    ``entrySpeed``   speed at the window's first metre.
    ``minSpeed``     the lowest speed reached inside the window.
    ``exitSpeed``    speed at the window's last metre.
    ``windowSeconds`` time to travel the window, interpolated at both bounds.
    ``brakeStart``   metres BEFORE the corner reference where the brake run
                     feeding the minimum first goes on. Same walk-back and the
                     same 25 m / 80 % break rule as the braking overview.
    ``brakeSeconds`` from that first brake sample to the last one of the same
                     run before the minimum.
    ``brakeRelease`` metres relative to the corner reference where that run
                     ends; negative is before the corner.
    ``throttleAt``   metres relative to the corner reference where throttle
                     first crosses 20 % after the minimum and holds it.
    ``fullThrottleAt`` the same, at the 99 % full-throttle threshold.
    """
    dist, elapsed = ch["dist"], ch["t"]
    speed, brake, throttle = ch["speed"], ch["brake"], ch["throttle"]
    rows = []
    for window in windows:
        centre = float(window["distance"])
        start, end = float(window["start"]), float(window["end"])
        inside = np.where((dist >= start) & (dist <= end))[0]
        if inside.size < CORNER_TABLE["min_samples"]:
            rows.append(None)
            continue
        lo, hi = int(inside[0]), int(inside[-1])
        entry_speed = _interp_at(dist, speed, start)
        exit_speed = _interp_at(dist, speed, end)
        t_start = _interp_at(dist, elapsed, start)
        t_end = _interp_at(dist, elapsed, end)
        min_i = int(inside[int(np.argmin(speed[inside]))])
        # A minimum sitting ON a boundary is not an apex: the car is still
        # slowing into the next window, or was still slowing in the last one.
        # In a quick sequence like Maggotts-Becketts the windows are 50 m wide
        # and this is the normal case, so it has to be stated rather than
        # papered over — everything defined "after the apex" is unmeasurable
        # here, and reporting it anyway would date it from an edge.
        apex_in_window = lo < min_i < hi

        brake_start = last_brake = None
        i = min_i
        while i >= lo:
            if brake[i] > CORNER_TABLE["brake_active"]:
                brake_start = last_brake = i
            elif last_brake is not None and (
                    (dist[last_brake] - dist[i]) > CORNER_TABLE["brake_gap_m"]
                    or throttle[i] >= CORNER_TABLE["brake_throttle_break_pct"]):
                break
            i -= 1
        brake_metres = brake_seconds = brake_release = None
        if brake_start is not None and brake_start < min_i:
            end_of_run = brake_start
            for j in range(brake_start, min_i + 1):
                if brake[j] > CORNER_TABLE["brake_active"]:
                    end_of_run = j
                else:
                    break
            brake_metres = _zero(num(centre - float(dist[brake_start]), 0))
            # A run of one sample means the pedal was down for less than the
            # gap between samples. How much less is not in the feed, and "0.00 s"
            # would claim it was down for no time at all.
            brake_seconds = (num(float(elapsed[end_of_run] - elapsed[brake_start]), 2)
                             if end_of_run > brake_start else None)
            brake_release = _zero(num(float(dist[end_of_run]) - centre, 0))

        throttle_i = full_i = None
        if apex_in_window:
            throttle_i = _first_sustained(dist, throttle, min_i, hi,
                                          CORNER_TABLE["throttle_recovery_pct"],
                                          CORNER_TABLE["throttle_hold_m"])
            full_i = _first_sustained(dist, throttle, min_i, hi,
                                      CORNER_TABLE["full_throttle_pct"],
                                      CORNER_TABLE["throttle_hold_m"])
        rows.append({
            "number": window["number"],
            "label": window["label"],
            "start": num(start, 1),
            "end": num(end, 1),
            "entrySpeed": num(entry_speed, 1),
            "minSpeed": num(float(speed[min_i]), 1),
            "exitSpeed": num(exit_speed, 1),
            "apexInWindow": bool(apex_in_window),
            "minAt": _zero(num(float(dist[min_i]) - centre, 0)) if apex_in_window else None,
            "windowSeconds": (num(t_end - t_start, 3)
                              if t_start is not None and t_end is not None else None),
            "brakeStart": brake_metres,
            "brakeSeconds": brake_seconds,
            "brakeRelease": brake_release,
            "throttleAt": (_zero(num(float(dist[throttle_i]) - centre, 0))
                           if throttle_i is not None else None),
            "fullThrottleAt": (_zero(num(float(dist[full_i]) - centre, 0))
                               if full_i is not None else None),
        })
    return rows


def segment_transit_times(ch: dict, segments: list) -> list:
    """Time to cross each segment, or None where the trace does not cover it."""
    dist, elapsed = ch["dist"], ch["t"]
    out = []
    for segment in segments:
        t_start = _interp_at(dist, elapsed, float(segment["start"]))
        t_end = _interp_at(dist, elapsed, float(segment["end"]))
        out.append(None if t_start is None or t_end is None
                   else num(float(t_end - t_start), 4))
    return out


def section_reading(ch: dict, start: float, end: float) -> dict | None:
    """One arbitrary section read off one trace, on the trace's OWN axis.

    The time is the reading ``segment_transit_times`` takes — the elapsed clock
    interpolated at both bounds, through that very function — so a section and a
    time-gain segment over the same metres cannot disagree. The speeds follow the
    corner table: entry and exit AT the bounds, the minimum anywhere between.

    ``boundaryGapM`` is the widest sampling interval that brackets either bound.
    Only the samples either side of a bound enter the time — everything in
    between telescopes away — so a hole INSIDE a section does not move its time,
    while a hole AT a bound does.

    ``boundaryErrorS`` says by how much, from the samples themselves. Time is
    linear-interpolated against distance, and the error of a linear
    interpolation over an interval h is at most h²·|t''|/8, where t'' = -a/v³
    (dt/dd is 1/v; differentiate again). A 15 m interval on a straight costs
    nothing; 60 m across a braking zone at 60 m/s costs a tenth of a second.
    It is reported so the caller can refuse a reading, never silently used.

    None when the trace does not cover the section.
    """
    dist = ch.get("dist")
    if dist is None or len(dist) < 2 or not float(end) > float(start):
        return None
    transit = segment_transit_times(ch, [{"start": float(start), "end": float(end)}])[0]
    if transit is None:
        return None
    inside = (dist > start) & (dist < end)
    elapsed = ch.get("t")
    speed = ch.get("speed")

    def bracket(target):
        """(interval length, interpolation error bound) around one bound."""
        j = int(np.searchsorted(dist, target, side="right"))
        if not 0 < j < len(dist):
            return None, None
        h = float(dist[j] - dist[j - 1])
        if speed is None or elapsed is None:
            return h, None
        v0, v1 = float(speed[j - 1]) / 3.6, float(speed[j]) / 3.6
        dt = float(elapsed[j] - elapsed[j - 1])
        v = (v0 + v1) / 2.0
        if not (np.isfinite(v) and v > 1.0 and np.isfinite(dt) and dt > 0):
            return h, None
        accel = (v1 - v0) / dt
        return h, h * h * abs(accel) / (8.0 * v ** 3)

    brackets = [bracket(float(start)), bracket(float(end))]
    gaps = [g for g, _ in brackets if g is not None]
    errors = [e for _, e in brackets if e is not None]
    entry = exit_ = minimum = maximum = None
    if speed is not None:
        entry = _interp_at(dist, speed, float(start))
        exit_ = _interp_at(dist, speed, float(end))
        values = [v for v in (entry, exit_) if v is not None and np.isfinite(v)]
        values += [float(v) for v in np.asarray(speed)[inside] if np.isfinite(v)]
        # Both ends are included on purpose: the highest speed on a straight is
        # normally the last metre of it, and the lowest in a corner is normally
        # not. Neither is ever read from outside the bounds.
        minimum = min(values) if values else None
        maximum = max(values) if values else None
    return {
        "seconds": float(transit),
        "samples": int(np.count_nonzero(inside)),
        "boundaryGapM": max(gaps) if gaps else None,
        "boundaryErrorS": max(errors) if errors else None,
        "entrySpeed": entry,
        "minSpeed": minimum,
        "maxSpeed": maximum,
        "exitSpeed": exit_,
    }


def time_gain_regions(segments: list, transit_by_series: list, series_ids: list,
                      *, limit: int = 5) -> list:
    """Where the lap was actually won, as non-overlapping regions.

    The lap is already partitioned into segments that do not overlap, so no
    metre can be counted for two regions. What remains is not to split ONE gain
    across the several segments it happens to span: consecutive segments won by
    the same series are merged into a single region and their margins added.

    A segment's margin is the gap from the quickest series to the next quickest
    — the same "how much was actually won here" that mini-sector dominance
    reports — not the gap to the reference, so with three series the answer does
    not change meaning depending on which one is the reference.

    A segment any series failed to cover is adjudicated to nobody and breaks the
    run, rather than being awarded by default to whoever did cover it.
    """
    if len(series_ids) < 2 or not segments:
        return []
    runs = []
    for index, segment in enumerate(segments):
        times = [row[index] for row in transit_by_series]
        if any(value is None for value in times):
            runs.append(None)
            continue
        order = sorted(range(len(times)), key=lambda i: (times[i], i))
        best, second = order[0], order[1]
        runs.append({
            "winner": best,
            "margin": float(times[second]) - float(times[best]),
            "segment": segment,
        })

    regions = []
    current = None
    for entry in runs:
        if entry is None:
            current = None
            continue
        extends = (current is not None and current["winner"] == entry["winner"]
                   and (float(entry["segment"]["end"]) - float(current["start"]))
                   <= CORNER_TABLE["max_region_m"])
        if extends:
            current["seconds"] += entry["margin"]
            current["segments"].append(entry["segment"])
            current["end"] = entry["segment"]["end"]
        else:
            current = {
                "winner": entry["winner"],
                "seconds": entry["margin"],
                "segments": [entry["segment"]],
                "start": entry["segment"]["start"],
                "end": entry["segment"]["end"],
            }
            regions.append(current)

    out = []
    for region in regions:
        corners = [s["corner"] for s in region["segments"] if s["corner"] is not None]
        if corners:
            label = (f"T{corners[0]}" if len(corners) == 1
                     else f"T{corners[0]}–T{corners[-1]}")
        else:
            label = region["segments"][0]["label"]
        out.append({
            "label": label,
            "seriesId": series_ids[region["winner"]],
            "seconds": num(region["seconds"], 3),
            "startDistance": num(region["start"], 1),
            "endDistance": num(region["end"], 1),
            "segments": [s["label"] for s in region["segments"]],
        })
    out = [item for item in out
           if (item["seconds"] or 0.0) >= CORNER_TABLE["min_region_seconds"]]
    out.sort(key=lambda item: (-(item["seconds"] or 0.0), item["startDistance"]))
    return out[:limit]


# A lap in any of these states cannot be read as an energy-management decision:
# the driver is lifting because the pit lane, the flag or the stewards told him
# to. Excluding the lap rather than the event is deliberate — the public feed
# carries no per-sample flag, so the honest granularity is the whole lap.
LIFT_COAST_EXCLUSIONS = ("pit", "neutral", "yellow", "deleted")


def lap_context(lap_row) -> dict:
    """The flags that decide whether a lap can carry a lift & coast reading."""
    def flag(*names):
        for n in names:
            try:
                v = lap_row.get(n)
            except Exception:  # noqa: BLE001
                v = None
            if v is not None and not (isinstance(v, float) and math.isnan(v)):
                if bool(v):
                    return True
        return False

    return {
        "pit": flag("isPit", "isPitIn", "isPitOut") or (
            lap_row.get("PitInTime") is not None and pd.notna(lap_row.get("PitInTime"))
        ) or (
            lap_row.get("PitOutTime") is not None and pd.notna(lap_row.get("PitOutTime"))
        ),
        "neutral": flag("isNeutral"),
        "yellow": flag("hasYellow"),
        "deleted": flag("isDeleted", "Deleted"),
    }


# FastF1 publishes TrackStatus as a string of single digits, one per status
# message seen during the lap. There is no time or distance offset attached, so
# a lap can be known to have been affected without it ever being knowable WHERE.
TRACK_STATUS_CODES = {
    "1": "clear", "2": "yellow", "4": "sc", "5": "red", "6": "vsc", "7": "vsc_ending",
}
RACE_SESSION_KINDS = ("R", "S")


def race_context(lap_row, session_code: str) -> dict | None:
    """Race-control context for ONE lap of ONE driver, at lap granularity.

    Returns None outside races and sprints, where safety cars and pit stops are
    not what the session is about.

    ``granularity`` is always ``"lap"`` and that is the point of this function.
    ``Laps.TrackStatus`` says the lap was run under a safety car; it does not
    say for which metres of it, and neither does anything else FastF1 exposes.
    Callers must therefore render this as a property OF THE LAP and never as a
    marker at a position along it — a band drawn at an invented distance would
    read as a measurement.
    """
    code = str(session_code or "").upper()
    if code not in RACE_SESSION_KINDS:
        return None

    raw = lap_row.get("TrackStatus")
    digits = "" if raw is None or (isinstance(raw, float) and math.isnan(raw)) else str(raw)
    seen = {TRACK_STATUS_CODES.get(ch) for ch in digits if ch in TRACK_STATUS_CODES}

    def has(field) -> bool:
        try:
            value = lap_row.get(field)
        except Exception:  # noqa: BLE001
            return False
        return value is not None and pd.notna(value)

    context = {
        "granularity": "lap",
        "trackStatus": digits or None,
        "sc": "sc" in seen,
        "vsc": "vsc" in seen or "vsc_ending" in seen,
        "red": "red" in seen,
        "yellow": "yellow" in seen,
        # Pit timestamps are per-lap facts too. PitInTime being present means
        # this lap ended in the pit lane; it is NOT a measured stationary time
        # and must not be presented as one.
        "pitIn": has("PitInTime"),
        "pitOut": has("PitOutTime"),
        "source": "FastF1 Laps.TrackStatus, Laps.PitInTime, Laps.PitOutTime",
    }
    context["green"] = not (context["sc"] or context["vsc"]
                            or context["red"] or context["yellow"])
    return context



def corner_braking(ch: dict, corners: list) -> list:
    """Braking behaviour at each corner, from one lap's full-resolution channels.

    Lifted unchanged out of the ``/api/braking`` route so the cross-session
    analysis service and the legacy same-session route compute the SAME thing.
    Every threshold here — the 200 m/40 m search window, the 25 m throttle gap,
    the 80 % throttle break, the 0.5 g floor, the 97th-percentile lateral G — is
    the one that was already validated; this move changes none of them.

    Returns one entry per corner, ``None`` where no braking event is detectable
    rather than a row of zeros.
    """
    dist, spd, brk, thr = ch["dist"], ch["speed"], ch["brake"], ch["throttle"]
    alat = ch["aLat"]
    # Peak braking lives in the first half-second of the zone — use the raw
    # speed gradient (clean channel) so smoothing doesn't clip the peak.
    along = np.clip(np.gradient(spd / 3.6, ch["t"], edge_order=1) / 9.81, -6, 6)
    rows = []
    for c in corners:
        cd = c["distance"]
        win = (dist >= cd - 200) & (dist <= cd + 40)
        if not win.any():
            rows.append(None)
            continue
        idx = np.where(win)[0]
        apex_i = idx[int(np.argmin(spd[idx]))]
        latg = round(float(np.percentile(np.abs(alat[idx]), 97)), 2)
        # Walk back from the apex through the braking run feeding it; stop at
        # a real throttle gap (>25 m without braking) so an adjacent corner's
        # braking can't be mistaken for this one's.
        brake_start = last_brake = None
        i = apex_i
        while i >= idx[0]:
            if brk[i] > 0.5:
                brake_start = last_brake = i
            elif last_brake is not None and ((dist[last_brake] - dist[i]) > 25 or thr[i] >= 80):
                break  # throttle burst / real gap => start of the previous corner
            i -= 1
        bp = entry = decel = None
        if brake_start is not None and brake_start < apex_i:
            bp = round(float(cd - dist[brake_start]), 0)
            entry = round(float(spd[brake_start]), 1)
            # The deepest deceleration HELD through the braking run, not
            # the single deepest sample: at ~8 Hz one sample is an artefact
            # away from being several g out.
            sustained = peak_sustained_deceleration(
                along[brake_start:apex_i + 1], ch["t"][brake_start:apex_i + 1])
            dv = -sustained if sustained is not None else None
            decel = round(dv, 2) if dv is not None and dv >= 0.5 else None
        rows.append({
            "brakePoint": bp, "entry": entry, "peakDecel": decel,
            "apex": round(float(spd[apex_i]), 1), "latG": latg,
        })
    return rows

def estimate_lift_and_coast(tel: pd.DataFrame, corners: list | None = None,
                            context: dict | None = None) -> dict | None:
    """Coasting that looks like an energy-management lift, per braking zone.

    The public feed carries no "save fuel/energy" flag, so this cannot be
    observed — only inferred, and the inference is deliberately narrow. A coast
    counts only when the driver was on the throttle just before it, the car
    actually slows during it, and a real braking event follows soon after. That
    excludes the two things that otherwise flood the result: pedal transitions,
    and a driver managing the car through a long corner.

    Everything it returns is an ESTIMATE and is labelled as one wherever it is
    shown.
    """
    if tel is None or tel.empty or "Distance" not in tel or "Time" not in tel:
        return None
    quality = telemetry_quality(tel)
    if not (quality["throttle"] and quality["brake"] and quality["speed"]):
        return None

    # A lap run behind a safety car, under yellow, in or out of the pits, or
    # struck out by the stewards produces plenty of lifting that has nothing to
    # do with saving energy. Rather than publish those as estimates, the lap is
    # refused and says why.
    excluded = [k for k in LIFT_COAST_EXCLUSIONS if (context or {}).get(k)]
    if excluded:
        return {
            "events": [], "count": 0, "totalDistance": 0.0, "totalTime": 0.0,
            "excludedBy": excluded,
            "thresholds": dict(LIFT_AND_COAST),
        }

    cfg = LIFT_AND_COAST
    t = tel["Time"].dt.total_seconds().to_numpy(dtype=float)
    d = tel["Distance"].to_numpy(dtype=float)
    v = pd.to_numeric(tel["Speed"], errors="coerce").to_numpy(dtype=float)
    thr = pd.to_numeric(tel["Throttle"], errors="coerce").to_numpy(dtype=float)
    brk = pd.to_numeric(tel["Brake"], errors="coerce").to_numpy(dtype=float) > DRIVING_STATE["brake_active"]
    if t.size < 20:
        return None

    # Where the brake pedal first goes down in each braking event.
    onsets = [i for i in range(1, len(brk)) if brk[i] and not brk[i - 1]]
    if not onsets:
        return {"events": [], "totalDistance": 0.0, "totalTime": 0.0, "count": 0,
                "excludedBy": [], "thresholds": dict(cfg)}

    coasting = (~brk) & (thr <= DRIVING_STATE["coast_throttle_pct"])
    events = []
    i = 0
    while i < len(coasting):
        if not coasting[i]:
            i += 1
            continue
        start = i
        while i < len(coasting) and coasting[i]:
            i += 1
        end = i - 1
        if end <= start:
            continue

        duration = float(t[end] - t[start])
        distance = float(d[end] - d[start])
        if duration < cfg["min_duration_s"] or distance < cfg["min_distance_m"]:
            continue
        # Was the driver actually going before the lift?
        back = d >= (d[start] - cfg["prior_lookback_m"])
        prior = thr[back & (np.arange(len(thr)) < start)]
        if prior.size == 0 or float(np.nanmax(prior)) < cfg["prior_throttle_pct"]:
            continue
        # Is the car slowing?
        if float(v[start] - v[end]) < cfg["min_speed_drop_kmh"]:
            continue
        # Does a braking event follow, and soon?
        nxt = next((o for o in onsets if o > end), None)
        if nxt is None:
            continue
        gap_s = float(t[nxt] - t[end])
        gap_m = float(d[nxt] - d[end])
        if gap_s > cfg["max_gap_to_brake_s"] or gap_m > cfg["max_gap_to_brake_m"]:
            continue

        corner = _corner_after(corners, float(d[nxt]))
        events.append({
            "corner": corner,
            "liftDistance": num(d[start], 1),
            "brakeDistance": num(d[nxt], 1),
            "liftBeforeBrake": num(float(d[nxt] - d[start]), 1),
            "coastDistance": num(distance, 1),
            "coastTime": num(duration, 2),
            "speedIn": num(float(v[start]), 1),
            "speedOut": num(float(v[end]), 1),
        })

    return {
        "events": events,
        "count": len(events),
        "totalDistance": num(sum(e["coastDistance"] for e in events), 1),
        "totalTime": num(sum(e["coastTime"] for e in events), 2),
        "excludedBy": [],
        "thresholds": dict(cfg),
    }


def _corner_after(corners: list | None, distance: float):
    """Label of the first corner at or after a distance, for attribution."""
    if not corners:
        return None
    best = None
    for c in corners:
        cd = c.get("distance")
        if cd is None:
            continue
        if cd >= distance - 30 and (best is None or cd < best.get("distance", 1e9)):
            best = c
    if best is None:
        best = min(corners, key=lambda c: abs((c.get("distance") or 0) - distance))
    return best.get("label")


# --------------------------------------------------------------------------- #
# Session-level helpers
# --------------------------------------------------------------------------- #
def team_aggregate(driver_rows: list[dict], value_key: str = "laps") -> list[dict]:
    """Pool BOTH drivers' laps into one team sample.

    Averaging two drivers' medians is not the same statistic as the median of
    the team's laps, and it is the pooled one that answers "how quick is that
    car"; so the sample is concatenated, never averaged.
    """
    by_team = {}
    for row in driver_rows:
        team = row.get("team")
        if not team:
            continue
        bucket = by_team.setdefault(team, {"team": team, "color": row.get("color"),
                                           "drivers": [], "values": []})
        bucket["drivers"].append(row.get("driver"))
        bucket["values"].extend(row.get(value_key) or [])
    out = []
    for bucket in by_team.values():
        stats = dist_stats(bucket["values"])
        if not stats:
            continue
        out.append({
            "team": bucket["team"], "color": bucket["color"],
            "drivers": sorted(bucket["drivers"]), "stats": stats,
            "values": bucket["values"],
        })
    out.sort(key=lambda t: t["stats"]["median"])
    return out


def order_by_results(session, fallback: list[str]) -> list[str]:
    """Classification order when the session has one, else the given order."""
    res = getattr(session, "results", None)
    if res is None or res.empty or "Position" not in res:
        return fallback
    ranked = res.dropna(subset=["Position"]).sort_values("Position")
    order = [a for a in ranked["Abbreviation"] if a in fallback]
    order += [a for a in fallback if a not in order]
    return order


def format_gap(delta: float | None) -> str | None:
    if delta is None:
        return None
    return f"{delta:+.3f}"


__all__ = [
    "PACE_THRESHOLD", "MIN_LAPS_DISTRIBUTION", "MIN_LONG_RUN_LAPS", "MIN_DEG_SAMPLES",
    "FUEL_EFFECT_S_PER_LAP", "FULL_THROTTLE_PCT",
    "LONG_RUN_TOLERANCE", "RUN_BAND", "RUN_BREAK", "RUN_MIN_SHARE",
    "lap_frame", "clean_laps", "dist_stats", "kde", "linear_slope", "lap_payload",
    "ideal_lap", "detect_stints", "fuel_coefficient", "fuel_correct_stint",
    "full_throttle_share", "resample_by_distance", "adaptive_mini_sector_count", "mini_sector_dominance",
    "CORNER_TABLE", "corner_windows", "lap_segments", "corner_window_metrics",
    "segment_transit_times", "section_reading", "time_gain_regions",
    "smooth", "derived_accelerations", "peak_sustained_deceleration",
    "SUSTAINED_WINDOW_S",
    "DRIVING_STATE", "LIFT_AND_COAST", "race_context", "TRACK_STATUS_CODES",
    "corner_braking",
    "driving_state", "telemetry_quality", "estimate_lift_and_coast",
    "lap_context", "LIFT_COAST_EXCLUSIONS",
    "team_aggregate", "order_by_results", "format_gap",
]
