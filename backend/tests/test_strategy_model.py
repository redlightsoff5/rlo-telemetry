"""What the Strategy Lab's pace model does, pinned.

Written as characterisation tests before Phase 1 and updated by it. Fifteen of
the original twenty-six assertions changed, every one of them because the
behaviour they pinned was a defect the audit of 2026-09-02 named and Phase 1
corrected; each of those now asserts the correction and says what it replaced,
so the file reads as a record of what moved and why rather than as a set of
assertions that quietly drifted.

Every fixture is deterministic and generated from known truth, which is what
separates "the fit reproduces" from "the fit is right" — a distinction the
model turns out to need, since it reproduces exactly and recovers the truth
only as well as the field's pit-lap spread allows.
"""

from __future__ import annotations

import sys
import unittest
from pathlib import Path
from unittest.mock import patch

import numpy as np
import pandas as pd

BACKEND = Path(__file__).resolve().parents[1]
if str(BACKEND) not in sys.path:
    sys.path.insert(0, str(BACKEND))

import app as flaskapp  # noqa: E402
import strategy_model as sm  # noqa: E402
from metrics import lap_frame  # noqa: E402

FRONTEND = BACKEND.parent / "frontend"

# The truth the fixture is generated from.
TRUE = {
    "base": 90.0,
    "offset": {"SOFT": 0.0, "MEDIUM": 0.8},
    "slope": {"SOFT": 0.10, "MEDIUM": 0.04},
    "fuel": -0.05,          # negative: the car gets lighter as the race goes on
    "pitLoss": 21.0,
    "laps": 40,
}


def synthetic_race(*, drivers=12, neutral_laps=(), deleted_laps=(), pace_noise=0.0,
                   seed=7, pit_lap=20, fuel=None, start_age=1.0, short_stint=False):
    """A race whose lap times follow TRUE exactly, plus optional contamination.

    ``pit_lap=None`` spreads the stops, which is what lets the fit tell tyre age
    and lap number apart at all. ``start_age`` puts the field on a used set.
    """
    rng = np.random.default_rng(seed)
    fuel = TRUE["fuel"] if fuel is None else fuel
    rows = []
    for d in range(drivers):
        abbr = f"D{d:02d}"
        driver_offset = 0.12 * d          # kept inside the 107 % pace gate
        stop = pit_lap if pit_lap is not None else int(np.clip(
            20 + ((d * 7) % 17) - 8, 8, TRUE["laps"] - 6))
        second_stop = TRUE["laps"] - 2 if short_stint else None
        for lap in range(1, TRUE["laps"] + 1):
            if second_stop is not None and lap > second_stop:
                stint, compound, life = 3, "SOFT", float(lap - second_stop)
            elif lap <= stop:
                stint, compound, life = 1, "SOFT", float(lap) + (start_age - 1.0)
            else:
                stint, compound, life = 2, "MEDIUM", float(lap - stop)
            secs = (TRUE["base"] + driver_offset + TRUE["offset"][compound]
                    + TRUE["slope"][compound] * life + fuel * lap)
            if pace_noise:
                secs += float(rng.normal(0, pace_noise))
            status = "1"
            if lap in neutral_laps:
                secs += 25.0
                status = "4"
            pit_laps = {stop} | ({second_stop} if second_stop else set())
            out_laps = {p + 1 for p in pit_laps}
            pit_in = pd.Timedelta(seconds=1) if lap in pit_laps else pd.NaT
            pit_out = pd.Timedelta(seconds=1) if lap in out_laps else pd.NaT
            if lap in pit_laps or lap in out_laps:
                secs += TRUE["pitLoss"] / 2
            rows.append({
                "Driver": abbr, "Team": f"T{d // 2}", "LapNumber": float(lap),
                "LapTime": pd.Timedelta(seconds=secs), "Compound": compound,
                "TyreLife": life, "Stint": float(stint),
                "PitInTime": pit_in, "PitOutTime": pit_out,
                "TrackStatus": status, "IsAccurate": True,
                "Deleted": lap in deleted_laps,
                "Position": float(d + 1), "Time": pd.Timedelta(seconds=secs * lap),
            })
    return pd.DataFrame(rows)


class FakeSession:
    name = "Race"
    date = None

    def __init__(self, laps):
        self.laps = laps
        self.results = pd.DataFrame([
            {"Abbreviation": a, "Position": float(i + 1), "FullName": a, "TeamName": "T"}
            for i, a in enumerate(sorted(laps["Driver"].unique()))
        ])
        self.event = {"EventName": "Test Grand Prix", "Location": "Testville",
                      "Country": "Testland", "OfficialEventName": "Test Grand Prix"}


def call_stratsim(laps):
    session = FakeSession(laps)
    with patch.object(flaskapp, "_load_session", lambda *a, **k: session), \
         patch.object(flaskapp, "_compound_color", lambda *a, **k: "#fff"):
        return flaskapp.app.test_client().get("/api/stratsim?year=2026&round=1&session=R")


def dataset(laps):
    return sm.strategy_dataset(lap_frame(FakeSession(laps)), "race")


def source(*parts):
    return (FRONTEND.joinpath(*parts)).read_text(encoding="utf8")


# --------------------------------------------------------------------------- #
class CanonicalCleaning(unittest.TestCase):
    """The route used its own two-rule filter. It now uses clean_laps()."""

    def test_the_canonical_pipeline_is_used_rather_than_a_local_copy(self):
        model_src = (BACKEND / "strategy_model.py").read_text(encoding="utf8")
        self.assertIn("FUEL_COEFF_BOUNDS", model_src)
        self.assertIn("clean_laps", model_src)
        self.assertIn("clean_laps(df, kind)", model_src)
        route = (BACKEND / "app.py").read_text(encoding="utf8")
        block = route.split('@app.route("/api/stratsim")')[1].split("@app.route")[0]
        # PREVIOUSLY: this exact expression was the whole of the filtering.
        self.assertNotIn('clean = df[(df.get("IsAccurate", True)) & (~df["is_pit"])]', block)
        self.assertIn("strategy_dataset(df", block)

    def test_safety_car_laps_are_excluded(self):
        """PREVIOUSLY: kept, and five of them moved the published degradation."""
        _clean, report = dataset(synthetic_race(neutral_laps=(10, 11, 12, 13, 14)))
        self.assertGreater(report["removed"].get("neutralised", 0), 0)
        data, _r = dataset(synthetic_race(neutral_laps=(10, 11, 12, 13, 14)))
        self.assertFalse(data["isNeutral"].any(), "no neutralised lap reaches the fit")

    def test_deleted_laps_are_excluded(self):
        """PREVIOUSLY: a deleted lap still counted towards the fit."""
        _data, report = dataset(synthetic_race(deleted_laps=(5, 6)))
        self.assertGreater(report["removed"].get("deleted", 0), 0)

    def test_pit_laps_are_still_excluded(self):
        data, report = dataset(synthetic_race())
        self.assertGreater(report["removed"].get("pitLap", 0), 0)
        self.assertFalse(data["isPit"].any())

    def test_the_exclusions_are_reported_rather_than_silent(self):
        _data, report = dataset(synthetic_race(neutral_laps=(10, 11)))
        for key in ("total", "kept", "removed", "threshold", "benchmark"):
            self.assertIn(key, report)
        self.assertLess(report["kept"], report["total"])


class WarmUp(unittest.TestCase):
    """Two laps of each stint, and not blindly."""

    def test_the_first_two_usable_laps_of_each_stint_are_dropped(self):
        data, report = dataset(synthetic_race())
        self.assertEqual(sm.STRATEGY_MODEL["warmup_trim_laps"], 2)
        self.assertGreater(report["warmupTrimmed"], 0)
        for _key, stint in data.groupby("stintKey"):
            # Whatever the youngest surviving tyre is, two younger laps of that
            # stint were removed ahead of it.
            self.assertGreaterEqual(len(stint), sm.STRATEGY_MODEL["min_stint_laps_kept"])

    def test_a_short_stint_is_trimmed_less_rather_than_emptied(self):
        """The trim gives way to the floor: a two-lap stint is not deleted by a
        rule meant to remove warm-up from a twenty-lap one."""
        data, report = dataset(synthetic_race(short_stint=True))
        self.assertGreater(report["stints"]["kept"], 0)
        sizes = data.groupby("stintKey").size()
        self.assertTrue((sizes >= sm.STRATEGY_MODEL["min_stint_laps_kept"]).all())

    def test_a_stint_too_short_to_carry_a_slope_is_counted_not_hidden(self):
        _data, report = dataset(synthetic_race(short_stint=True))
        self.assertIn("tooShort", report["stints"])
        self.assertEqual(
            report["stints"]["total"],
            report["stints"]["kept"] + report["stints"]["tooShort"])

    def test_three_laps_is_the_floor(self):
        self.assertEqual(sm.STRATEGY_MODEL["min_stint_laps_kept"], 3)


class LapCoefficient(unittest.TestCase):
    """No free, unidentified term is allowed to move the compound slopes."""

    def test_the_coefficient_is_bounded_to_the_apps_physical_range(self):
        from metrics import FUEL_COEFF_BOUNDS
        lo, hi = sm.STRATEGY_MODEL["lap_coefficient_bounds"]
        self.assertEqual((lo, hi), (-FUEL_COEFF_BOUNDS[1], -FUEL_COEFF_BOUNDS[0]))
        body = call_stratsim(synthetic_race(pit_lap=None)).get_json()
        coefficient = body["diagnostics"]["lapCoefficient"]
        self.assertGreaterEqual(coefficient, lo)
        self.assertLessEqual(coefficient, hi)

    def test_an_absurd_trend_is_held_at_the_bound_instead_of_being_believed(self):
        """PREVIOUSLY: free. On a drying Silverstone 2025 it reached -0.248 s per
        lap, five times any physical fuel effect, and the tyre slopes moved to
        match."""
        body = call_stratsim(synthetic_race(pit_lap=None, fuel=-0.35)).get_json()
        lo, _hi = sm.STRATEGY_MODEL["lap_coefficient_bounds"]
        self.assertAlmostEqual(body["diagnostics"]["lapCoefficient"], lo, places=6)
        self.assertTrue(body["diagnostics"]["lapCoefficientAtBound"])

    def test_bounding_costs_nothing_when_the_trend_is_physical(self):
        """The constraint has to be free when it is not needed, or it would be
        buying the pathology fix with accuracy everywhere else. Measured across
        the 15 cached races: identical held-out error, 15/15 equal or better.

        (The converse is not claimed and is not true: generate a race whose
        trend really is -0.35 s/lap and the FREE fit recovers the generating
        slopes better, because the data really was made that way. That is not
        an argument for the free fit — -0.35 is a drying track, not a fuel
        load, and the "tyre slope" recovered alongside it is a decomposition of
        a curve rather than a measurement of a tyre.)"""
        data, _r = dataset(synthetic_race(pit_lap=None))
        compounds = sorted(data["Compound"].unique())
        bounded, coefficient, _res = sm._solve(data, compounds)

        X = sm._design(data, compounds)
        lap = data["LapNumber"].to_numpy(dtype=float)
        free, *_ = np.linalg.lstsq(
            np.hstack([X, lap.reshape(-1, 1)]), data["rel"].to_numpy(dtype=float), rcond=None)

        lo, hi = sm.STRATEGY_MODEL["lap_coefficient_bounds"]
        self.assertGreater(coefficient, lo, "the bound is not binding here")
        self.assertLess(coefficient, hi)
        k = len(compounds)
        for i, compound in enumerate(compounds):
            self.assertAlmostEqual(
                float(bounded[k + i]), float(free[k + i]), places=2,
                msg=f"{compound}: an unbound constraint must not move the slope")

    def test_it_is_a_diagnostic_and_is_never_published_as_fuel(self):
        body = call_stratsim(synthetic_race()).get_json()
        self.assertNotIn("fuelPerLap", body, "PREVIOUSLY: published under that name")
        self.assertIn("lapCoefficient", body["diagnostics"])

    def test_it_never_reaches_the_simulator(self):
        """PREVIOUSLY: the client added it to both profiles, where it cancelled
        exactly — fitted, named in the methodology, and doing nothing at all."""
        lab = source("js", "views", "strategy.js").split("function strategyLab")[1]
        self.assertNotIn("fuelPerLap", lab)
        self.assertNotIn("lapCoefficient", lab.split("function cumulative()")[0])


class Identifiability(unittest.TestCase):
    """Reproducible is not the same as identified, and the gap is real."""

    def test_the_fit_is_deterministic(self):
        a = call_stratsim(synthetic_race()).get_json()
        b = call_stratsim(synthetic_race()).get_json()
        self.assertEqual(a["compounds"], b["compounds"])
        self.assertEqual(a["pitLoss"], b["pitLoss"])
        self.assertEqual(a["diagnostics"]["lapCoefficient"], b["diagnostics"]["lapCoefficient"])

    def test_varying_the_pit_laps_still_identifies_the_split_better(self):
        spread = call_stratsim(synthetic_race(pit_lap=None)).get_json()
        same = call_stratsim(synthetic_race()).get_json()

        def err(body):
            slope = body["compounds"]["SOFT"]["slope"]
            return abs(slope - TRUE["slope"]["SOFT"]) if slope is not None else 9e9

        self.assertLess(err(spread), err(same),
                        "a field that stops at different times is a better-posed problem")


class NegativeSlopes(unittest.TestCase):
    """The clip is gone. What replaced it must not be a disguised zero."""

    @staticmethod
    def falling_medium():
        """A MEDIUM that gets faster with age — what a trend leaking into the
        age term looks like — while SOFT still degrades normally."""
        laps = synthetic_race(pit_lap=None)
        mask = laps["Compound"].eq("MEDIUM")
        laps.loc[mask, "LapTime"] = laps.loc[mask].apply(
            lambda r: pd.Timedelta(seconds=r["LapTime"].total_seconds()
                                   - 0.22 * r["TyreLife"]), axis=1)
        return laps

    def test_a_negative_slope_is_not_published_as_zero(self):
        """PREVIOUSLY: max(slope, 0.0), which told the simulator the compound
        never wore out."""
        spec = call_stratsim(self.falling_medium()).get_json()["compounds"]["MEDIUM"]
        self.assertNotEqual(spec["slope"], 0.0)
        route = (BACKEND / "app.py").read_text(encoding="utf8")
        block = route.split('@app.route("/api/stratsim")')[1].split("@app.route")[0]
        self.assertNotIn("max(float(beta[k + i]), 0.0)", block)

    def test_it_is_marked_low_confidence_rather_than_measured(self):
        spec = call_stratsim(self.falling_medium()).get_json()["compounds"]["MEDIUM"]
        self.assertEqual(spec["status"], "low_confidence")
        self.assertTrue(spec["fallbackUsed"])
        self.assertIsNotNone(spec["fallbackSource"])

    def test_the_fallback_comes_from_this_races_own_evidence(self):
        body = call_stratsim(self.falling_medium()).get_json()
        medium, soft = body["compounds"]["MEDIUM"], body["compounds"]["SOFT"]
        self.assertEqual(soft["status"], "measured")
        # Only one compound was measured, so the median of the measured slopes
        # is that compound's slope.
        self.assertAlmostEqual(medium["slope"], soft["slope"], places=4)
        self.assertIn("measured in this race", medium["fallbackSource"])

    def test_the_fallback_still_charges_for_running_a_tyre_longer(self):
        """The consequence that mattered: with a zero slope a 40-lap stint cost
        what a 10-lap one did."""
        spec = call_stratsim(self.falling_medium()).get_json()["compounds"]["MEDIUM"]
        cost_10 = spec["offset"] + spec["slope"] * 10
        cost_40 = spec["offset"] + spec["slope"] * 40
        self.assertGreater(cost_40, cost_10)

    def test_the_fallback_is_not_an_invented_large_number(self):
        spec = call_stratsim(self.falling_medium()).get_json()["compounds"]["MEDIUM"]
        self.assertLess(spec["slope"], 0.3,
                        "a fallback bigger than any measured degradation is not conservative")
        self.assertGreater(spec["slope"], 0.0)

    def test_a_race_with_no_measurable_degradation_says_so(self):
        """The terminal case. Every compound falling with age is a drying track,
        not a tyre that improves; the honest answer carries no slope at all."""
        laps = synthetic_race(pit_lap=None)
        laps["LapTime"] = laps.apply(
            lambda r: pd.Timedelta(seconds=r["LapTime"].total_seconds()
                                   - 0.25 * r["TyreLife"]), axis=1)
        body = call_stratsim(laps).get_json()
        self.assertTrue(body["diagnostics"]["unsupportedCompounds"])
        for name in body["diagnostics"]["unsupportedCompounds"]:
            self.assertIsNone(body["compounds"][name]["slope"])

    def test_the_client_refuses_to_price_a_compound_with_no_slope(self):
        """Phase 3 kept this and tightened it: the compound must clear BOTH the
        published slope and the support model's status, and the profile still
        declines a stint it has no slope for."""
        lab = source("js", "views", "strategy.js")
        self.assertIn("isNum(model.compounds[c].slope)", lab)
        self.assertIn('published[c].status !== "unsupported"', lab)
        self.assertIn("if (!spec || !isNum(spec.slope) || !isNum(end)) return;", lab)
        self.assertIn("function cannotPrice(", lab)


class Diagnostics(unittest.TestCase):
    def test_every_compound_carries_its_evidence(self):
        body = call_stratsim(synthetic_race(pit_lap=None)).get_json()
        for spec in body["compounds"].values():
            for key in ("laps", "stints", "slopeFitted", "slopeStdError", "slope",
                        "status", "fallbackUsed", "fallbackSource", "offset"):
                self.assertIn(key, spec)

    def test_the_race_carries_its_fit_quality(self):
        d = call_stratsim(synthetic_race(pit_lap=None)).get_json()["diagnostics"]
        for key in ("laps", "stints", "drivers", "residualRmse", "heldOutRmsePerLap",
                    "heldOutRmsePerStint", "lapCoefficient", "lapCoefficientBounds",
                    "lapCoefficientAtBound", "fallbackCompounds", "unsupportedCompounds",
                    "filtering", "excludedCompounds", "pitLoss", "warmupTrimLaps"):
            self.assertIn(key, d)

    def test_held_out_error_is_reported_and_is_not_the_in_sample_residual(self):
        """The in-sample fit always looks better than the model is; publishing it
        as the uncertainty would rebuild the false precision one layer down."""
        d = call_stratsim(synthetic_race(pit_lap=None, pace_noise=0.4)).get_json()["diagnostics"]
        self.assertIsNotNone(d["heldOutRmsePerLap"])
        self.assertNotEqual(d["heldOutRmsePerLap"], d["residualRmse"])

    def test_a_compound_with_too_little_evidence_is_named_not_dropped_silently(self):
        laps = synthetic_race(pit_lap=None)
        rare = laps["Driver"].eq("D00") & laps["LapNumber"].le(4.0)
        laps.loc[rare, "Compound"] = "HARD"
        d = call_stratsim(laps).get_json()["diagnostics"]
        self.assertIn("HARD", d["excludedCompounds"])
        self.assertEqual(d["excludedCompounds"]["HARD"]["status"], "insufficient")


class Uncertainty(unittest.TestCase):
    """A verdict may not be finer than the model that produced it."""

    def test_the_payload_carries_the_uncertainty_the_client_needs(self):
        body = call_stratsim(synthetic_race(pit_lap=None, pace_noise=0.4)).get_json()
        for key in ("stintSigma", "pitLossSigma", "verdictSigmas"):
            self.assertIn(key, body)
        self.assertIsNotNone(body["stintSigma"])

    def test_the_band_grows_with_the_stints_that_changed(self):
        wide = sm.delta_uncertainty(4.0, 3, 1.0, 0)
        narrow = sm.delta_uncertainty(4.0, 1, 1.0, 0)
        self.assertGreater(wide, narrow)

    def test_the_pit_term_only_appears_when_the_stop_counts_differ(self):
        same = sm.delta_uncertainty(4.0, 2, 3.0, 0)
        more = sm.delta_uncertainty(4.0, 2, 3.0, 1)
        self.assertAlmostEqual(same, 4.0 * np.sqrt(2), places=6)
        self.assertGreater(more, same)

    def test_a_difference_inside_the_band_is_called_similar(self):
        """PREVIOUSLY: the verdict switched at 0.05 s, against a measured
        race-scale error of seven to nineteen seconds."""
        self.assertEqual(sm.verdict(0.18, 4.0), "similar")
        self.assertEqual(sm.verdict(-3.0, 4.0), "similar")

    def test_a_difference_beyond_two_sigma_is_called(self):
        self.assertEqual(sm.verdict(-20.0, 4.0), "faster")
        self.assertEqual(sm.verdict(20.0, 4.0), "slower")

    def test_without_an_uncertainty_no_claim_is_made(self):
        self.assertEqual(sm.verdict(5.0, None), "unknown")

    def test_the_client_decides_on_the_band_and_not_on_tenths(self):
        lab = source("js", "views", "strategy.js").split("function strategyLab")[1]
        self.assertNotIn("final < -0.05", lab)
        self.assertIn("total < -band", lab)
        self.assertIn("the same within the model's uncertainty", lab)

    def test_the_raw_modelled_difference_is_still_shown(self):
        """Hiding the number would be its own dishonesty; it is labelled, not
        removed."""
        lab = source("js", "views", "strategy.js").split("function strategyLab")[1]
        self.assertIn("modelled difference: ", lab)
        self.assertIn("model band: ", lab)
        self.assertIn("csv: () => cumulative()", source("js", "views", "strategy.js"))

    def test_monte_carlo_was_not_reached_for(self):
        model_src = (BACKEND / "strategy_model.py").read_text(encoding="utf8")
        self.assertNotIn("random.normal", model_src)
        self.assertNotIn("n_simulations", model_src)


class TyreAge(unittest.TestCase):
    def test_tyre_age_comes_from_the_timing_feed(self):
        model_src = (BACKEND / "strategy_model.py").read_text(encoding="utf8")
        self.assertIn('sub["tyreAge"].to_numpy(dtype=float)', model_src)

    def test_the_real_starting_tyre_age_is_published(self):
        """PREVIOUSLY: absent, and the client started every stint at age 1 —
        including for the up-to-eleven cars a race that start on a used set."""
        body = call_stratsim(synthetic_race(start_age=6.0)).get_json()
        first = body["strategies"][0]["stints"][0]
        self.assertIn("startAge", first)
        self.assertAlmostEqual(first["startAge"], 6.0, places=3)

    def test_the_simulator_uses_it_for_every_stint_not_just_the_first(self):
        """STRENGTHENED in Phase 3. This used to pin the first stint only,
        because the Lab assumed a later stint was a fresh set by definition. It
        is not: 97 of 572 later stints in the cache (17 %) started used, up to
        age 13, so a sixth of all stints were modelled younger than they were.
        The plan now comes from observedPlan, which keeps every age."""
        lab = source("js", "views", "strategy.js").split("function strategyLab")[1]
        self.assertIn("return observedPlan((selected() || {}).stints || []);", lab)
        self.assertIn("const from = isNum(stint.startAge) ? stint.startAge : 1;", lab)
        self.assertNotIn("i === 0 && isNum(stint.startAge)", lab)
        self.assertNotIn("for (let life = 1; lap <= end; lap++, life++)", lab)

    def test_the_real_age_of_every_stint_is_published_not_only_the_first(self):
        body = call_stratsim(synthetic_race(start_age=6.0)).get_json()
        for strategy in body["strategies"]:
            for stint in strategy["stints"]:
                self.assertIn("startAge", stint)
                self.assertIn("fresh", stint)


class StrategyRules(unittest.TestCase):
    """Phase 3 added a rules layer; the maths of it is in test_strategy_rules.
    Here we pin only that the endpoint publishes what the client validates
    against — a client that has to guess at the rules is a second rule set."""

    def test_the_endpoint_publishes_the_rules_the_client_validates_with(self):
        body = call_stratsim(synthetic_race(pit_lap=None)).get_json()
        rules = body["rules"]
        for key in ("raceLaps", "tyreRule", "compounds", "extrapolation", "tyreSets"):
            self.assertIn(key, rules)
        self.assertEqual(rules["raceLaps"], body["laps"])
        self.assertEqual(rules["extrapolation"]["limitLaps"], 10)
        self.assertEqual(rules["extrapolation"]["sigmaBands"], [[5, 1.25], [10, 1.64]])

    def test_a_dry_synthetic_race_carries_the_two_compound_rule(self):
        rules = call_stratsim(synthetic_race(pit_lap=None)).get_json()["rules"]
        self.assertTrue(rules["tyreRule"]["applies"])
        self.assertEqual(rules["tyreRule"]["minSlickCompounds"], 2)
        self.assertEqual(rules["tyreRule"]["wetFieldShare"], 0.0)

    def test_every_compound_says_how_far_its_evidence_reaches(self):
        """There is no universal maximum stint, so the limit is per compound
        and per race: the oldest tyre age this race's fitted data contains."""
        rules = call_stratsim(synthetic_race(pit_lap=None)).get_json()["rules"]
        for name, spec in rules["compounds"].items():
            self.assertIn(spec["status"],
                          ("supported", "low_confidence", "unsupported"), name)
            if spec["status"] != "unsupported":
                self.assertGreater(spec["maxSupportedAge"], 0, name)
                self.assertEqual(spec["extrapolationLimit"],
                                 spec["maxSupportedAge"] + 10, name)
                self.assertLessEqual(spec["typicalAge"], spec["maxSupportedAge"], name)

    def test_every_real_strategy_validates(self):
        """The acceptance requirement, in miniature. On the 15 cached races the
        same check passes 309 of 309 real driver-strategies."""
        body = call_stratsim(synthetic_race(pit_lap=None)).get_json()
        self.assertTrue(body["strategies"])
        for strategy in body["strategies"]:
            check = strategy["validation"]
            self.assertTrue(check["valid"], f"{strategy['driver']}: {check['errors']}")
            self.assertEqual(check["errors"], [])

    def test_a_strategy_carries_the_distance_that_car_covered(self):
        """Not the winner's. 90 of 253 classified finishers in the cache were
        lapped, and a lapped car's strategy is complete over fewer laps."""
        body = call_stratsim(synthetic_race(pit_lap=None)).get_json()
        for strategy in body["strategies"]:
            self.assertIn("lastLap", strategy)
            self.assertIn("complete", strategy)
            self.assertEqual(strategy["lastLap"],
                             max(s["endLap"] for s in strategy["stints"]))

    def test_tyre_set_inventory_is_declared_unknown_rather_than_modelled(self):
        """FastF1 carries FreshTyre for all 309 stints in the cache and it agrees
        with TyreLife, so new-vs-used is observable. Set identifiers, the
        allocation and what practice scrubbed are not published anywhere, so no
        inventory is modelled."""
        sets = call_stratsim(synthetic_race(pit_lap=None)).get_json()["rules"]["tyreSets"]
        self.assertTrue(sets["newUsedKnown"])
        self.assertFalse(sets["inventoryKnown"])
        self.assertTrue(sets["note"].strip())


class PitLoss(unittest.TestCase):
    """Phase 2 rebuilt this; the detailed coverage is in test_pit_loss_model.
    Here we only pin that the stratsim payload carries the new shape."""

    def test_the_estimate_is_the_green_flag_median_not_a_percentile(self):
        """PREVIOUSLY: np.percentile(sample, 20) over every regime pooled. Phase
        2 publishes the median of GREEN-flag stops measured against local
        same-state laps, because a hypothetical stop is a green stop."""
        body = call_stratsim(synthetic_race()).get_json()
        self.assertAlmostEqual(body["pitLoss"], TRUE["pitLoss"], delta=2.5)
        model_src = (BACKEND / "strategy_model.py").read_text(encoding="utf8")
        self.assertNotIn("np.percentile(sample, 20)", model_src)
        self.assertIn("median = float(np.median(a))", model_src)

    def test_its_sample_is_described_and_split_by_state(self):
        """One number, plus n, spread, sigma, and a per-state breakdown so a
        Safety Car stop is never silently pooled with a green one."""
        pit = call_stratsim(synthetic_race()).get_json()["diagnostics"]["pitLoss"]
        for key in ("seconds", "samples", "median", "spread", "sigma",
                    "regime", "status", "regimes", "neutralised",
                    "neutralisedShare", "source"):
            self.assertIn(key, pit)
        for state in ("green", "sc", "vsc"):
            self.assertIn(state, pit["regimes"])
            self.assertIn("status", pit["regimes"][state])

    def test_the_published_number_is_the_green_state(self):
        pit = call_stratsim(synthetic_race()).get_json()["diagnostics"]["pitLoss"]
        # The synthetic race is all green, so green is measured and published.
        self.assertEqual(pit["regime"], "green")
        self.assertEqual(pit["regimes"]["green"]["status"], "measured")


class StintSegmentation(unittest.TestCase):
    """Deliberately untouched: it agreed with an independent pit-event
    reconstruction on 309 of 309 driver-races."""

    def test_stints_are_reported_per_driver_in_lap_order(self):
        body = call_stratsim(synthetic_race()).get_json()
        for strategy in body["strategies"]:
            starts = [s["startLap"] for s in strategy["stints"]]
            self.assertEqual(starts, sorted(starts))
            self.assertEqual(strategy["stints"][0]["startLap"], 1)
            self.assertEqual(strategy["stints"][-1]["endLap"], TRUE["laps"])

    def test_a_stint_is_still_a_stint_and_compound_pair(self):
        route = (BACKEND / "app.py").read_text(encoding="utf8")
        block = route.split('@app.route("/api/stratsim")')[1].split("@app.route")[0]
        self.assertIn('groupby(["Stint", "Compound"])', block)
        body = call_stratsim(synthetic_race()).get_json()
        first = body["strategies"][0]["stints"]
        self.assertEqual([s["compound"] for s in first], ["SOFT", "MEDIUM"])
        self.assertEqual([s["laps"] for s in first], [20, 20])


class ModelScope(unittest.TestCase):
    """What the model still does not know, stated as tests rather than prose."""

    def test_the_functional_form_stayed_simple(self):
        """Quadratic age, per-driver and per-team slopes were all measured and
        all made held-out error worse (+7 %, +24 %, +15 %)."""
        model_src = (BACKEND / "strategy_model.py").read_text(encoding="utf8")
        design = model_src.split("def _design(")[1].split("def _pooled_slope")[0]
        self.assertNotIn("age ** 2", design)
        self.assertNotIn("Driver", design)
        self.assertNotIn("Team", design)

    def test_no_race_rule_is_enforced_yet(self):
        lab = source("js", "views", "strategy.js").split("function strategyLab")[1]
        for rule in ("twoCompound", "mandatory", "tyreSets", "maxStint", "minStint"):
            self.assertNotIn(rule, lab)

    def test_the_output_is_a_difference_and_never_a_race_time(self):
        lab = source("js", "views", "strategy.js").split("function strategyLab")[1]
        self.assertIn("Cumulative Δ vs the real strategy", lab)
        self.assertNotIn("tiempo total de carrera estimado", lab)


class SessionScope(unittest.TestCase):
    def test_only_races_and_sprints_are_accepted(self):
        session = FakeSession(synthetic_race())
        with patch.object(flaskapp, "_load_session", lambda *a, **k: session):
            client = flaskapp.app.test_client()
            self.assertEqual(
                client.get("/api/stratsim?year=2026&round=1&session=Q").status_code, 400)

    def test_a_race_with_too_few_clean_laps_is_refused_rather_than_fitted(self):
        laps = synthetic_race(drivers=1)
        laps = laps[laps["LapNumber"] <= 20.0]
        self.assertEqual(call_stratsim(laps).status_code, 404)

    def test_an_empty_frame_does_not_raise(self):
        data, report = sm.strategy_dataset(pd.DataFrame(), "race")
        self.assertTrue(data.empty)
        self.assertEqual(report["kept"], 0)
        self.assertIsNone(sm.fit_pace_model(data))


if __name__ == "__main__":
    unittest.main()
