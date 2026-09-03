"""The pace model behind the Strategy Lab.

Extracted from the /api/stratsim route so the maths can be tested without a
Flask client, and so the audit of 2026-09-02 has somewhere to land. The
endpoint keeps its shape; what moved is lap selection, fitting, the
negative-slope rule and the uncertainty estimate.

Four corrections, each measured on the 15 races in the cache before it was
written (grouped cross-validation holding out whole stints — a lap-wise split
leaks, because two consecutive laps of one stint are nearly the same
observation):

* canonical cleaning.  The route used to keep every lap that was ``IsAccurate``
  and not a pit lap: Safety Car laps, deleted laps, yellows and laps ten
  seconds off the pace all reached the fit. Using ``clean_laps()`` — the rules
  every other v2 endpoint already applies — cut held-out error by 35 % across
  12 of 15 races.

* warm-up.  A tyre's first laps are cold, not worn, and reading that transient
  as degradation cost another 8 %. Two laps is the knee; a third buys nothing,
  which is the evidence that what is being removed is a real transient rather
  than just data.

* the lap coefficient.  Tyre age and lap number advance together inside a
  stint, so the split between them is identified only by variation in when the
  field stops. On noise-free synthetic races the free coefficient sent a true
  0.100 s/lap slope to 0.056 with all cars stopping on the same lap, and to
  0.220 with a one-lap spread. It also reached −0.248 s/lap on a drying
  Silverstone 2025, five times any physical fuel effect.

  Removing it outright was measured and REJECTED: 15 races worse out of 15,
  +36 % per lap and +90 % per stint, because the slopes then absorb the trend
  instead. Fixing it externally from ``fuel_coefficient()`` was also worse
  (+6 % / +17 %) in the races where that estimator hits its own bounds. What
  works is bounding it to the same physical range the rest of the app uses:
  identical accuracy (15/15 races equal or better), and the −0.248 pathology
  becomes the −0.120 bound. It is a nuisance parameter, it is no longer free,
  and it is never published as "fuel" nor allowed to reach the simulator —
  where it cancelled from the answer anyway.

* negative slopes.  They used to be clipped to exactly zero, which told the
  simulator a compound never wears out and made a 40-lap stint cost the same
  as a 10-lap one. See ``_resolve_slopes``.
"""

from __future__ import annotations

import numpy as np
import pandas as pd

from metrics import (
    FLAG_RED, FLAG_SC, FLAG_VSC, FLAG_VSC_END, FUEL_COEFF_BOUNDS, clean_laps,
)

# --------------------------------------------------------------------------- #
# Rules. Every threshold here is a decision, so every one of them is named.
# --------------------------------------------------------------------------- #
STRATEGY_MODEL = {
    # Laps of each stint dropped as tyre warm-up, and the floor that stops the
    # trim from emptying a short stint instead of trimming it.
    "warmup_trim_laps": 2,
    "min_stint_laps_kept": 3,
    # A compound needs this much evidence before it is modelled at all.
    "min_compound_laps": 10,
    "min_compound_stints": 2,
    # Below this the race is not fitted; the endpoint says so rather than
    # returning coefficients nobody should use.
    "min_fit_laps": 30,
    # A slope counts as measured when it stands this many standard errors above
    # zero. One is deliberately lenient: the test is "is there any evidence of
    # degradation at all", not "is it significant at 95 %".
    "slope_confidence_sigma": 1.0,
    # The lap coefficient, as a coefficient ON LAP NUMBER, so negative: the car
    # gets lighter and the track rubbers in. Bounds are the app's own
    # FUEL_COEFF_BOUNDS, mirrored.
    "lap_coefficient_bounds": (-FUEL_COEFF_BOUNDS[1], -FUEL_COEFF_BOUNDS[0]),
    "lap_coefficient_grid": 101,
    # Folds for the held-out error that becomes the published uncertainty.
    "cv_folds": 5,
    # A difference must clear this many sigma to be called a difference.
    "verdict_sigmas": 2.0,
}


# Rules for the pit-loss estimate. Every threshold is a decision, so named.
PIT_LOSS = {
    # A stop is at least a pit lane and at most not a catastrophe. Outside this
    # the "stop" is a red-flag standstill, a lap timing glitch or a car that
    # stopped for good.
    "window_s": (8.0, 60.0),
    # Laps either side used to measure the regime the stop was taken in.
    "baseline_laps": 4,
    # A regime needs this much support before its own number is published; below
    # it, the regime is reported unavailable rather than guessed from two stops.
    "min_regime_samples": 4,
    # The published green estimate is clamped to a sane pit-lane range.
    "clamp_s": (12.0, 35.0),
    "min_sigma_s": 0.5,
    # Last resort when a race has no usable green stop and no historical
    # fallback: a number to keep the simulator running, flagged as such.
    "default_s": 22.0,
    "default_sigma_s": 6.0,
}


# --------------------------------------------------------------------------- #
# Dataset
# --------------------------------------------------------------------------- #
def strategy_dataset(df: pd.DataFrame, kind: str = "race") -> tuple[pd.DataFrame, dict]:
    """Laps the pace model may learn from, plus a full account of the rest.

    Takes a frame already through ``lap_frame()``. Cleaning is delegated to
    ``clean_laps()`` rather than reimplemented — a Strategy-specific copy is
    exactly how the two degradation models in this app came to disagree.

    The warm-up trim is deliberately not blind. Dropping a fixed two laps would
    delete a five-lap stint's evidence down to three laps and a three-lap stint
    entirely; instead the trim gives way to ``min_stint_laps_kept``, so a short
    stint contributes what it has.
    """
    if df is None or df.empty:
        return pd.DataFrame(), {"total": 0, "kept": 0, "removed": {}, "stints": {}}

    cleaned, report = clean_laps(df, kind)
    report = dict(report)
    if cleaned.empty:
        report["warmupTrimmed"] = 0
        report["stints"] = {"total": 0, "kept": 0, "tooShort": 0}
        return cleaned, report

    data = cleaned.copy()
    data["stintKey"] = data["Driver"].astype(str) + "|" + data["Stint"].astype(str)
    # Position within the stint AMONG SURVIVING LAPS. Ranking on the raw frame
    # would count laps the cleaning already removed and trim the wrong ones.
    data["usableStintLap"] = data.groupby("stintKey")["tyreAge"].rank(method="first")

    trim = STRATEGY_MODEL["warmup_trim_laps"]
    floor = STRATEGY_MODEL["min_stint_laps_kept"]
    sizes = data.groupby("stintKey")["tyreAge"].transform("size")
    # Trim up to `trim` laps, but never below `floor`, and never everything.
    allowance = np.clip(sizes - floor, 0, trim)
    keep = data["usableStintLap"] > allowance
    warmup_trimmed = int((~keep).sum())
    data = data[keep]

    stints_total = int(cleaned.groupby(["Driver", "Stint"]).ngroups)
    if data.empty:
        report["warmupTrimmed"] = warmup_trimmed
        report["stints"] = {"total": stints_total, "kept": 0, "tooShort": stints_total}
        return data, report

    # A stint too short to carry a slope is not evidence about degradation. It
    # is still counted, so the exclusion is visible rather than silent.
    sizes = data.groupby("stintKey")["tyreAge"].transform("size")
    short = sizes < floor
    stints_short = int(data.loc[short, "stintKey"].nunique())
    data = data[~short]

    if not data.empty:
        # Demean per driver: this is what removes car and driver pace, and it
        # is why the lab can only ever publish a DIFFERENCE for one car.
        median = data.groupby("Driver")["secs"].transform("median")
        data = data.assign(rel=data["secs"] - median)

    report["warmupTrimmed"] = warmup_trimmed
    report["stints"] = {
        "total": stints_total,
        "kept": int(data["stintKey"].nunique()) if not data.empty else 0,
        "tooShort": stints_short,
    }
    report["modelLaps"] = int(len(data))
    return data, report


# --------------------------------------------------------------------------- #
# Fit
# --------------------------------------------------------------------------- #
def _design(sub: pd.DataFrame, compounds: list[str], *, shared_slope: bool = False) -> np.ndarray:
    """Per-compound offset and per-compound linear age slope. Nothing else.

    Quadratic age, per-driver slopes and per-team slopes were all measured and
    all made held-out error worse (+7 %, +24 %, +15 %). The simple form is not
    a placeholder; it is the one the evidence supports.

    ``shared_slope`` keeps the per-compound offsets but fits ONE age slope
    across them, which is the pooled fallback of ``_resolve_slopes``. The
    offsets have to stay per-compound there: collapsing them too lets a race
    that switched from intermediates to slicks charge the whole pace difference
    between the two to tyre age, which on Silverstone 2025 produced a pooled
    slope of 0.38 s/lap — a fallback worse than the problem it solves.
    """
    n, k = len(sub), len(compounds)
    index = {c: i for i, c in enumerate(compounds)}
    ci = sub["Compound"].map(index).to_numpy()
    age = sub["tyreAge"].to_numpy(dtype=float)
    offsets = np.zeros((n, k))
    offsets[np.arange(n), ci] = 1.0
    if shared_slope:
        return np.hstack([offsets, age.reshape(-1, 1)])
    slopes = np.zeros((n, k))
    slopes[np.arange(n), ci] = age
    return np.hstack([offsets, slopes])


def _pooled_slope(sub: pd.DataFrame, compounds: list[str]) -> tuple[float | None, float | None]:
    """One degradation slope for the whole race, with its standard error.

    Used only as a fallback, and only when it is itself distinguishable from
    zero — a pooled estimate is still an estimate, and a race that cannot
    measure any compound's degradation usually cannot measure their average
    either.
    """
    if len(sub) < STRATEGY_MODEL["min_fit_laps"]:
        return None, None
    X = _design(sub, compounds, shared_slope=True)
    y = sub["rel"].to_numpy(dtype=float)
    lap = sub["LapNumber"].to_numpy(dtype=float)
    lo, hi = STRATEGY_MODEL["lap_coefficient_bounds"]
    best = None
    for candidate in np.linspace(lo, hi, STRATEGY_MODEL["lap_coefficient_grid"]):
        target = y - candidate * lap
        beta, *_ = np.linalg.lstsq(X, target, rcond=None)
        residual = target - X @ beta
        rss = float(residual @ residual)
        if best is None or rss < best[0]:
            best = (rss, beta, residual)
    _rss, beta, residual = best
    errors = _standard_errors(X, residual)
    slope = float(beta[-1])
    se = float(errors[-1]) if np.isfinite(errors[-1]) else None
    return slope, se


def _solve(sub: pd.DataFrame, compounds: list[str]) -> tuple[np.ndarray, float, np.ndarray]:
    """Least squares with the lap coefficient profiled over its bounded range.

    One bounded parameter needs no optimiser: evaluate it on a grid, solve the
    remaining linear problem exactly at each point, keep the lowest residual
    sum of squares. Deterministic, dependency-free, and the coefficient can no
    longer wander to a value no fuel load could explain.
    """
    X = _design(sub, compounds)
    y = sub["rel"].to_numpy(dtype=float)
    lap = sub["LapNumber"].to_numpy(dtype=float)
    lo, hi = STRATEGY_MODEL["lap_coefficient_bounds"]
    grid = np.linspace(lo, hi, STRATEGY_MODEL["lap_coefficient_grid"])

    best = None
    for candidate in grid:
        target = y - candidate * lap
        beta, *_ = np.linalg.lstsq(X, target, rcond=None)
        residual = target - X @ beta
        rss = float(residual @ residual)
        if best is None or rss < best[0]:
            best = (rss, beta, float(candidate), residual)
    _rss, beta, coefficient, residual = best
    return beta, coefficient, residual


def _standard_errors(X: np.ndarray, residual: np.ndarray) -> np.ndarray:
    """Coefficient standard errors from the usual OLS covariance.

    The lap coefficient is profiled rather than fitted, so it costs one degree
    of freedom and is otherwise not part of this covariance — which is the
    point of bounding it: the slopes are no longer free to trade against it.
    """
    n, k = X.shape
    dof = n - k - 1
    if dof <= 0:
        return np.full(k, np.nan)
    sigma2 = float(residual @ residual) / dof
    try:
        cov = np.linalg.pinv(X.T @ X) * sigma2
        return np.sqrt(np.clip(np.diag(cov), 0.0, None))
    except np.linalg.LinAlgError:
        return np.full(k, np.nan)


def _held_out_error(data: pd.DataFrame, compounds: list[str],
                    folds: int, seed: int = 0) -> tuple[float | None, float | None]:
    """Out-of-sample error, per lap and per stint total.

    Whole stints are held out. This is the number that becomes the published
    uncertainty, so it must not be the in-sample residual — the audit's whole
    point was that the in-sample fit looks far better than the model is.
    """
    keys = data["stintKey"].unique()
    if len(keys) < folds * 2:
        return None, None
    rng = np.random.default_rng(seed)
    order = keys.copy()
    rng.shuffle(order)

    lap_errors, stint_errors = [], []
    for held in np.array_split(order, folds):
        test = data[data["stintKey"].isin(held)]
        train = data[~data["stintKey"].isin(held)]
        if test.empty or len(train) < STRATEGY_MODEL["min_fit_laps"]:
            continue
        common = sorted(set(train["Compound"]) & set(test["Compound"]))
        if not common:
            continue
        tr = train[train["Compound"].isin(common)]
        te = test[test["Compound"].isin(common)]
        if tr.empty or te.empty:
            continue
        beta, coefficient, _res = _solve(tr, common)
        predicted = _design(te, common) @ beta + coefficient * te["LapNumber"].to_numpy(dtype=float)
        error = predicted - te["rel"].to_numpy(dtype=float)
        lap_errors.append(error ** 2)
        for _key, group in te.assign(err=error).groupby("stintKey"):
            stint_errors.append(float(group["err"].sum()) ** 2)
    if not lap_errors:
        return None, None
    per_lap = float(np.sqrt(np.concatenate(lap_errors).mean()))
    per_stint = float(np.sqrt(np.mean(stint_errors))) if stint_errors else None
    return per_lap, per_stint


def _resolve_slopes(fits: dict) -> dict:
    """Decide what each compound's degradation slope should be published as.

    The old rule was ``max(slope, 0)``. It is asymmetric — nothing caps a slope
    from above — so it can only ever bias degradation upward; and a zero slope
    is not a cautious answer but an absurd one, since the simulator prices a
    stint as ``offset + slope × age`` and therefore charges nothing at all for
    running a tyre forever.

    The rule here separates "we measured little degradation" from "we could not
    measure it", and never answers the second with a number that means the
    first:

      measured        the slope stands at least one standard error above zero.
                      Published as fitted.
      low_confidence  it does not. The compound almost certainly still degrades;
                      this race just cannot say by how much. A fallback is used.
      insufficient    too few laps or too few stints to fit at all.

    The fallback is evidence from the same race, in order of preference: the
    median of whatever compounds WERE measured here, else a pooled single-slope
    fit over every compound at once. Both are measurements. If neither exists,
    the compound is marked unsupported and carries no slope — the simulator
    must then decline to price it rather than invent one.
    """
    sigma = STRATEGY_MODEL["slope_confidence_sigma"]
    measured = [f["slopeFitted"] for f in fits.values() if f["status"] == "measured"]
    fallback, source = None, None
    if measured:
        fallback = float(np.median(measured))
        source = "mediana de los compuestos medidos en esta carrera"
    elif fits:
        pooled = next((f.get("pooledSlope") for f in fits.values()), None)
        pooled_se = next((f.get("pooledSlopeStdError") for f in fits.values()), None)
        # The pooled slope has to clear the same bar the per-compound slopes
        # did. Accepting it unconditionally would replace "we could not measure
        # this" with a number that was equally unmeasurable.
        if pooled is not None and pooled_se is not None and pooled > sigma * pooled_se:
            fallback = float(pooled)
            source = "pendiente agrupada de todos los compuestos de esta carrera"

    for fit in fits.values():
        if fit["status"] == "measured":
            fit["slope"] = fit["slopeFitted"]
            fit["fallbackUsed"] = False
            fit["fallbackSource"] = None
        elif fallback is not None:
            fit["slope"] = round(fallback, 4)
            fit["fallbackUsed"] = True
            fit["fallbackSource"] = source
        else:
            fit["slope"] = None
            fit["status"] = "unsupported"
            fit["fallbackUsed"] = False
            fit["fallbackSource"] = None
    return fits


def fit_pace_model(data: pd.DataFrame) -> dict | None:
    """Compound offsets and degradation slopes, with diagnostics and an error.

    Returns ``None`` when the race cannot support a fit, which the endpoint
    turns into a refusal rather than into coefficients.
    """
    if data is None or data.empty or len(data) < STRATEGY_MODEL["min_fit_laps"]:
        return None

    counts = data.groupby("Compound").agg(
        laps=("secs", "size"), stints=("stintKey", "nunique"))
    eligible = [
        str(c) for c, row in counts.iterrows()
        if isinstance(c, str)
        and row["laps"] >= STRATEGY_MODEL["min_compound_laps"]
        and row["stints"] >= STRATEGY_MODEL["min_compound_stints"]
    ]
    excluded = {
        str(c): {"laps": int(row["laps"]), "stints": int(row["stints"]),
                 "status": "insufficient"}
        for c, row in counts.iterrows()
        if isinstance(c, str) and str(c) not in eligible
    }
    if not eligible:
        return None

    subset = data[data["Compound"].isin(eligible)]
    if len(subset) < STRATEGY_MODEL["min_fit_laps"]:
        return None

    compounds = sorted(eligible)
    beta, coefficient, residual = _solve(subset, compounds)
    errors = _standard_errors(_design(subset, compounds), residual)
    k = len(compounds)

    # One shared slope across compounds, as the second-tier fallback.
    try:
        pooled_slope, pooled_se = _pooled_slope(subset, compounds)
    except (np.linalg.LinAlgError, ValueError):
        pooled_slope, pooled_se = None, None

    sigma = STRATEGY_MODEL["slope_confidence_sigma"]
    fits = {}
    for i, compound in enumerate(compounds):
        rows = subset[subset["Compound"] == compound]
        slope = float(beta[k + i])
        slope_se = float(errors[k + i]) if np.isfinite(errors[k + i]) else None
        confident = slope_se is not None and slope > sigma * slope_se
        fits[compound] = {
            "offset": round(float(beta[i]), 3),
            "offsetStdError": round(float(errors[i]), 4) if np.isfinite(errors[i]) else None,
            "slopeFitted": round(slope, 4),
            "slopeStdError": round(slope_se, 4) if slope_se is not None else None,
            "status": "measured" if confident else "low_confidence",
            "laps": int(len(rows)),
            "stints": int(rows["stintKey"].nunique()),
            "pooledSlope": round(pooled_slope, 4) if pooled_slope is not None else None,
            "pooledSlopeStdError": round(pooled_se, 4) if pooled_se is not None else None,
        }
    fits = _resolve_slopes(fits)

    per_lap, per_stint = _held_out_error(subset, compounds, STRATEGY_MODEL["cv_folds"])
    in_sample = float(np.sqrt(float(residual @ residual) / max(1, len(residual))))
    lo, hi = STRATEGY_MODEL["lap_coefficient_bounds"]

    return {
        "compounds": fits,
        "excludedCompounds": excluded,
        "diagnostics": {
            "laps": int(len(subset)),
            "stints": int(subset["stintKey"].nunique()),
            "drivers": int(subset["Driver"].nunique()),
            "residualRmse": round(in_sample, 3),
            "heldOutRmsePerLap": round(per_lap, 3) if per_lap is not None else None,
            "heldOutRmsePerStint": round(per_stint, 2) if per_stint is not None else None,
            # Reported as a diagnostic and nothing else. It is not "fuel": it
            # mixes fuel burn, track evolution and conditions, and public race
            # data cannot separate them.
            "lapCoefficient": round(coefficient, 4),
            "lapCoefficientBounds": [lo, hi],
            "lapCoefficientAtBound": bool(
                abs(coefficient - lo) < 1e-9 or abs(coefficient - hi) < 1e-9),
            "fallbackCompounds": sorted(c for c, f in fits.items() if f["fallbackUsed"]),
            "unsupportedCompounds": sorted(
                c for c, f in fits.items() if f["status"] == "unsupported"),
        },
    }


# --------------------------------------------------------------------------- #
# Pit loss — deliberately unchanged, and now reported honestly
# --------------------------------------------------------------------------- #
def _stop_regime(status_in, status_out) -> str:
    """green / vsc / sc / red, from the TrackStatus of the in-lap and out-lap.

    A stop inherits the strictest flag shown across the two laps that bracket
    it: a car that pits as the Safety Car is deployed took an SC stop even if
    its in-lap was green.
    """
    both = str(status_in) + str(status_out)
    if FLAG_RED in both:
        return "red"
    if FLAG_SC in both:
        return "sc"
    if FLAG_VSC in both or FLAG_VSC_END in both:
        return "vsc"
    return "green"


def _pit_stops(df: pd.DataFrame, green_usable: set) -> list:
    """Every stop, with the regime it was taken in and its LOCAL loss.

    The loss is measured against the laps immediately around the stop that share
    its regime, not against the driver's whole-race median. An in-lap runs on
    the oldest tyre of a stint and an out-lap on the newest, and neither
    resembles a race average; a regime-matched local baseline cancels tyre age,
    fuel load and -- crucially -- the Safety Car itself, so an SC stop is
    measured against SC laps rather than charged for the neutralisation. A stop
    that cannot find a same-regime neighbour on each side is dropped rather than
    measured against the wrong thing.
    """
    if df is None or df.empty:
        return []
    window = PIT_LOSS["baseline_laps"]
    lo, hi = PIT_LOSS["window_s"]
    status = df["TrackStatus"].astype(str) if "TrackStatus" in df else pd.Series("1", index=df.index)
    frame = df.assign(_lapRegime=status.map(lambda v: _stop_regime(v, v)))

    stops = []
    for driver, group in frame.groupby("Driver"):
        rows = group.sort_values("LapNumber").reset_index(drop=True)
        for i in range(len(rows) - 1):
            if pd.isna(rows.loc[i, "PitInTime"]) or pd.isna(rows.loc[i + 1, "PitOutTime"]):
                continue
            t_in, t_out = rows.loc[i, "secs"], rows.loc[i + 1, "secs"]
            if pd.isna(t_in) or pd.isna(t_out):
                continue
            lap_in = float(rows.loc[i, "LapNumber"])
            lap_out = lap_in + 1
            regime = _stop_regime(rows.loc[i, "TrackStatus"], rows.loc[i + 1, "TrackStatus"])
            if regime == "red":
                continue

            def baseline(a, b):
                sel = rows[(rows["LapNumber"] >= a) & (rows["LapNumber"] <= b)]
                if sel.empty:
                    return None
                mask = (~sel["isPit"].to_numpy(dtype=bool)) & (sel["_lapRegime"].to_numpy() == regime)
                sel = sel[mask]
                if regime == "green" and not sel.empty:
                    # A green baseline is held to the same cleaning as the pace
                    # model: an off-pace or deleted green lap is not a fair
                    # reference for what a normal lap costs.
                    keep = np.array([(driver, ln) in green_usable for ln in sel["LapNumber"]], dtype=bool)
                    sel = sel[keep]
                vals = sel["secs"].dropna()
                return float(vals.median()) if len(vals) else None

            before = baseline(lap_in - window, lap_in - 1)
            after = baseline(lap_out + 1, lap_out + window)
            if before is None or after is None:
                continue
            loss = (float(t_in) - before) + (float(t_out) - after)
            if not (lo < loss < hi):
                continue
            stops.append({"driver": driver, "lap": int(lap_in),
                          "regime": regime, "loss": float(loss)})
    return stops


def _loo_sigma(values) -> float | None:
    """Leave-one-out RMSE of the median: how well this sample predicts the
    NEXT stop, which is the question the Strategy Lab asks of it. Reported
    instead of the spread of the sample itself, which flatters a skewed set."""
    a = np.asarray(values, dtype=float)
    if a.size < 4:
        return None
    errs = [(float(np.median(np.delete(a, i))) - a[i]) ** 2 for i in range(a.size)]
    return float(np.sqrt(np.mean(errs)))


def _regime_estimate(losses, *, clamp=False) -> dict:
    """A published number for one regime, or a reason there is not one."""
    n = len(losses)
    if n < PIT_LOSS["min_regime_samples"]:
        return {"status": "unavailable", "samples": n, "seconds": None,
                "median": None, "spread": None, "sigma": None}
    a = np.asarray(losses, dtype=float)
    median = float(np.median(a))
    seconds = median
    if clamp:
        clo, chi = PIT_LOSS["clamp_s"]
        seconds = min(max(median, clo), chi)
    sigma = _loo_sigma(a)
    return {
        "status": "measured",
        "samples": n,
        "seconds": round(seconds, 1),
        "median": round(median, 1),
        "spread": round(float(np.percentile(a, 75) - np.percentile(a, 25)), 1),
        "sigma": round(max(sigma, PIT_LOSS["min_sigma_s"]), 2) if sigma is not None else None,
    }


def pit_loss_model(df: pd.DataFrame, data: pd.DataFrame,
                   *, historical_green=None) -> dict:
    """What a pit stop costs, per race state, measured not pooled.

    Phase 1 pooled every stop of every race state into one 20th-percentile
    number against a whole-race baseline. Two things were wrong with that, and
    Phase 2 fixes both:

    * a Safety Car stop is cheaper in reality and measured as more expensive,
      because the whole field is slow; pooling it with green stops moved the
      published number and the low percentile only dodged the mixture. Stops are
      now separated by race state and measured against same-state neighbours, so
      an SC stop is priced against SC laps.

    * the estimator was a 20th percentile, chosen to lean under the
      contamination. With the contamination gone the right estimator is the
      median: on the 15 cached races, leave-one-stop-out MAE is 2.88 s for the
      median against 3.50 s for the old percentile -- a 17.7 % improvement,
      better in 11 of 14 races.

    Green is the primary number, because a hypothetical stop in the Strategy Lab
    is a green-flag stop unless stated otherwise, and because it is the only
    state with reliable support: across the cache, green is well sampled in
    14 of 15 races while SC and VSC almost never gather four same-state stops
    with same-state neighbours. Those states are therefore reported
    ``unavailable`` rather than estimated from two stops.

    The published uncertainty is the green sample's leave-one-out sigma, honest
    where Phase 1's percentile half-range was tight by construction. It feeds
    the verdict band only when two plans stop a different number of times.
    """
    default = {
        "seconds": PIT_LOSS["default_s"], "sigma": PIT_LOSS["default_sigma_s"],
        "samples": 0, "median": None, "spread": None,
        "regime": "default", "status": "default",
        "neutralised": 0, "neutralisedShare": None,
        "regimes": {"green": {"status": "unavailable", "samples": 0},
                    "vsc": {"status": "unavailable", "samples": 0},
                    "sc": {"status": "unavailable", "samples": 0}},
        "source": "valor por defecto: no se observaron paradas verdes utilizables",
    }
    if df is None or df.empty:
        return default

    green_usable = set()
    if data is not None and not data.empty:
        green_usable = set(zip(data["Driver"].tolist(), data["LapNumber"].tolist()))

    stops = _pit_stops(df, green_usable)
    if not stops:
        return default

    by_regime = {"green": [], "sc": [], "vsc": []}
    for stop in stops:
        by_regime.setdefault(stop["regime"], []).append(stop["loss"])

    regimes = {
        "green": _regime_estimate(by_regime["green"], clamp=True),
        "vsc": _regime_estimate(by_regime["vsc"]),
        "sc": _regime_estimate(by_regime["sc"]),
    }
    total = len(stops)
    neutralised = len(by_regime["sc"]) + len(by_regime["vsc"])

    green = regimes["green"]
    if green["status"] == "measured":
        published = {
            "seconds": green["seconds"], "sigma": green["sigma"],
            "samples": green["samples"], "median": green["median"],
            "spread": green["spread"], "regime": "green", "status": "measured",
            "source": "mediana de las paradas en verde, base local por régimen",
        }
    elif historical_green and len(historical_green) >= PIT_LOSS["min_regime_samples"]:
        # Circuit-specific fallback: green stops from earlier runnings of THIS
        # circuit, used only when the current race cannot support its own
        # estimate. Never a global constant.
        hist = _regime_estimate(list(historical_green), clamp=True)
        published = {
            "seconds": hist["seconds"], "sigma": hist["sigma"],
            "samples": hist["samples"], "median": hist["median"],
            "spread": hist["spread"], "regime": "historical", "status": "historical",
            "source": "sin paradas verdes suficientes en esta carrera; "
                      "mediana historica de este circuito",
        }
    else:
        published = {
            "seconds": PIT_LOSS["default_s"], "sigma": PIT_LOSS["default_sigma_s"],
            "samples": green["samples"], "median": green["median"],
            "spread": green["spread"], "regime": "default", "status": "low_confidence",
            "source": "paradas verdes insuficientes y sin historico; valor por defecto",
        }

    return {
        **published,
        "neutralised": int(neutralised),
        "neutralisedShare": round(neutralised / total, 3) if total else None,
        "regimes": regimes,
    }


# --------------------------------------------------------------------------- #
# Uncertainty
# --------------------------------------------------------------------------- #
def delta_uncertainty(stint_sigma: float | None, stints: int,
                      pit_sigma: float | None, stop_difference: int) -> float | None:
    """One sigma on a modelled difference between two strategies.

    The simplest composition the evidence supports. Held-out stint error is
    what the backtest actually measured, and those errors do not cancel across
    a race, so they add in quadrature over the stints a plan runs; the pit-loss
    term only appears when the two plans stop a different number of times,
    because an equal number of identical stops cancels exactly.

    Deliberately not Monte Carlo: with two independent terms there is nothing
    for a simulation to discover that this line does not already say.
    """
    if stint_sigma is None:
        return None
    pace = float(stint_sigma) ** 2 * max(1, int(stints))
    pit = (float(pit_sigma) * abs(int(stop_difference))) ** 2 if pit_sigma else 0.0
    return float(np.sqrt(pace + pit))


def verdict(delta: float, sigma: float | None,
            sigmas: float = STRATEGY_MODEL["verdict_sigmas"]) -> str:
    """Which of three things a modelled difference is allowed to claim.

    The old rule switched at ±0.05 s. Measured race-scale error is ±7 to ±19 s,
    so that verdict was two to three orders of magnitude finer than the model
    can support, and it was the least defensible number the app printed.
    """
    if sigma is None or not np.isfinite(sigma):
        return "unknown"
    threshold = sigmas * sigma
    if delta < -threshold:
        return "faster"
    if delta > threshold:
        return "slower"
    return "similar"


__all__ = [
    "STRATEGY_MODEL", "PIT_LOSS", "strategy_dataset", "fit_pace_model",
    "pit_loss_model", "delta_uncertainty", "verdict",
]
