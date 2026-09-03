"""The Phase 2 pit-loss model: measured per race state, not pooled.

Phase 1 pooled every stop of every race state into one 20th-percentile number
against each driver's whole-race median, and leaned on the low percentile to
dodge the contamination. On the 15 cached races that predicts a held-out stop
at 7.4 s MAE; the green-only median against a local same-state baseline predicts
a held-out green stop at 2.7 s, and its 2-sigma band covers 93 % of green stops
(Gaussian reference 95 %).

The fixtures below build a race whose stops sit in known states with a known
cost, so the correct answer is known by construction.
"""

from __future__ import annotations

import sys
import unittest
from pathlib import Path

import numpy as np
import pandas as pd

BACKEND = Path(__file__).resolve().parents[1]
if str(BACKEND) not in sys.path:
    sys.path.insert(0, str(BACKEND))

from strategy_model import (  # noqa: E402
    PIT_LOSS, _loo_sigma, _regime_estimate, _stop_regime,
    delta_uncertainty, pit_loss_model,
)

GREEN, SC, VSC, RED = "1", "4", "6", "5"


def race(*, green_stops=0, sc_stops=0, vsc_stops=0, red_stops=0,
         green_cost=22.0, sc_cost=11.0, vsc_cost=18.0, jitter=0.0,
         laps=40, seed=1):
    """A race where each driver runs green laps at a fixed pace and takes one
    stop in an assigned state, costing that state's cost split across the in and
    out lap. Baselines are flat by design, so the recovered loss is the cost."""
    rng = np.random.default_rng(seed)
    base = 90.0
    rows = []
    plan = ([("green", green_cost, GREEN)] * green_stops
            + [("sc", sc_cost, SC)] * sc_stops
            + [("vsc", vsc_cost, VSC)] * vsc_stops
            + [("red", 0.0, RED)] * red_stops)
    for d, (regime, cost, flag) in enumerate(plan):
        driver = f"D{d:02d}"
        stop = laps // 2
        for lap in range(1, laps + 1):
            status = "1"
            secs = base
            # The stop's neighbourhood carries the state flag, so the local
            # baseline is measured in that state.
            if regime != "green" and abs(lap - stop) <= 5:
                status = flag
                secs = base + 20.0  # everyone is slow under a neutralisation
            pit_in = pd.Timedelta(seconds=1) if lap == stop else pd.NaT
            pit_out = pd.Timedelta(seconds=1) if lap == stop + 1 else pd.NaT
            secs_here = secs
            if lap == stop:
                secs_here = secs + cost / 2 + (rng.normal(0, jitter) if jitter else 0.0)
                status = flag
            elif lap == stop + 1:
                secs_here = secs + cost / 2 + (rng.normal(0, jitter) if jitter else 0.0)
                status = flag
            rows.append({
                "Driver": driver, "LapNumber": float(lap),
                "secs": secs_here, "isPit": lap in (stop, stop + 1),
                "PitInTime": pit_in, "PitOutTime": pit_out,
                "TrackStatus": status,
            })
    cols = ["Driver", "LapNumber", "secs", "isPit", "PitInTime", "PitOutTime", "TrackStatus"]
    df = pd.DataFrame(rows, columns=cols)
    if df.empty:
        return df, pd.DataFrame(columns=["Driver", "LapNumber"])
    # The "strategy dataset" green-usable set: every non-pit green lap.
    green_laps = df[(~df["isPit"]) & (df["TrackStatus"] == "1")]
    data = green_laps[["Driver", "LapNumber"]].copy()
    return df, data


class Regime(unittest.TestCase):
    def test_the_stop_state_comes_from_both_bracketing_laps(self):
        self.assertEqual(_stop_regime("1", "1"), "green")
        self.assertEqual(_stop_regime("1", "4"), "sc")   # SC deployed on the out-lap
        self.assertEqual(_stop_regime("6", "1"), "vsc")
        self.assertEqual(_stop_regime("5", "1"), "red")

    def test_the_strictest_flag_wins(self):
        self.assertEqual(_stop_regime("4", "6"), "sc")   # SC outranks VSC
        self.assertEqual(_stop_regime("5", "4"), "red")


class GreenIsPrimary(unittest.TestCase):
    def test_a_green_race_reports_a_measured_green_number(self):
        df, data = race(green_stops=12, green_cost=22.0)
        out = pit_loss_model(df, data)
        self.assertEqual(out["regime"], "green")
        self.assertEqual(out["status"], "measured")
        self.assertAlmostEqual(out["seconds"], 22.0, delta=0.6)
        self.assertEqual(out["regimes"]["green"]["status"], "measured")
        self.assertEqual(out["regimes"]["green"]["samples"], 12)

    def test_the_loss_is_measured_against_local_laps_not_the_race_median(self):
        """The whole point: an in-lap on old tyres and an out-lap on new ones
        are compared with the laps around them, so a flat-pace race returns the
        stop cost and nothing else."""
        df, data = race(green_stops=10, green_cost=25.0)
        out = pit_loss_model(df, data)
        self.assertAlmostEqual(out["seconds"], 25.0, delta=0.6)


class RegimeSeparation(unittest.TestCase):
    def test_sc_stops_are_measured_against_sc_laps_not_charged_for_the_car(self):
        """An SC stop's neighbours are also 20 s slow; a local same-state
        baseline cancels that, so the recovered SC loss is the stop, not the
        Safety Car."""
        df, data = race(green_stops=0, sc_stops=6, sc_cost=11.0)
        out = pit_loss_model(df, data)
        self.assertEqual(out["regimes"]["sc"]["status"], "measured")
        self.assertAlmostEqual(out["regimes"]["sc"]["seconds"], 11.0, delta=1.0)

    def test_vsc_stops_are_a_separate_state(self):
        df, data = race(green_stops=0, vsc_stops=6, vsc_cost=17.0)
        out = pit_loss_model(df, data)
        self.assertEqual(out["regimes"]["vsc"]["status"], "measured")
        self.assertAlmostEqual(out["regimes"]["vsc"]["seconds"], 17.0, delta=1.0)

    def test_states_are_never_pooled_into_one_number(self):
        """Green and SC in one race: the published number is green, and SC is
        its own line — not an average of 22 and 11."""
        df, data = race(green_stops=8, sc_stops=6, green_cost=22.0, sc_cost=11.0)
        out = pit_loss_model(df, data)
        self.assertEqual(out["regime"], "green")
        self.assertAlmostEqual(out["seconds"], 22.0, delta=0.8)
        self.assertAlmostEqual(out["regimes"]["sc"]["seconds"], 11.0, delta=1.0)
        self.assertNotAlmostEqual(out["seconds"], (22.0 + 11.0) / 2, delta=2.0)

    def test_a_state_below_the_minimum_is_unavailable_not_guessed(self):
        df, data = race(green_stops=10, sc_stops=2, green_cost=22.0)
        out = pit_loss_model(df, data)
        self.assertEqual(out["regimes"]["sc"]["status"], "unavailable")
        self.assertIsNone(out["regimes"]["sc"]["seconds"])
        self.assertEqual(out["regimes"]["sc"]["samples"], 2)


class Contamination(unittest.TestCase):
    def test_red_flag_stops_are_excluded_entirely(self):
        df, data = race(green_stops=8, red_stops=4)
        out = pit_loss_model(df, data)
        # Red never appears as a regime and never enters the pool.
        self.assertNotIn("red", out["regimes"])
        self.assertEqual(out["regimes"]["green"]["samples"], 8)

    def test_a_loss_outside_the_window_is_dropped(self):
        df, data = race(green_stops=8, green_cost=22.0)
        # Make one driver's stop a 200 s standstill (a red-flag-like anomaly).
        d0 = df["Driver"] == "D00"
        df.loc[d0 & df["isPit"], "secs"] += 100.0
        out = pit_loss_model(df, data)
        self.assertEqual(out["regimes"]["green"]["samples"], 7, "the anomaly is not counted")


class Robustness(unittest.TestCase):
    def test_the_median_ignores_an_outlier_a_mean_would_chase(self):
        df, data = race(green_stops=12, green_cost=22.0)
        # One slow stop, still inside the window.
        d0 = df["Driver"] == "D00"
        for lap in df.loc[d0 & df["isPit"], "LapNumber"]:
            df.loc[d0 & (df["LapNumber"] == lap), "secs"] += 12.0
        out = pit_loss_model(df, data)
        self.assertAlmostEqual(out["seconds"], 22.0, delta=1.0,
                               msg="the median holds where the mean would move ~1 s")

    def test_the_estimator_is_the_median(self):
        src = (BACKEND / "strategy_model.py").read_text(encoding="utf8")
        block = src.split("def _regime_estimate")[1].split("def pit_loss_model")[0]
        self.assertIn("median = float(np.median(a))", block)
        self.assertNotIn("percentile(a, 20)", block)


class InsufficientAndFallback(unittest.TestCase):
    def test_too_few_green_stops_and_no_history_is_low_confidence_default(self):
        df, data = race(green_stops=2, green_cost=22.0)
        out = pit_loss_model(df, data)
        self.assertEqual(out["status"], "low_confidence")
        self.assertEqual(out["seconds"], PIT_LOSS["default_s"])
        self.assertEqual(out["regimes"]["green"]["status"], "unavailable")

    def test_historical_same_circuit_fallback_when_the_race_is_thin(self):
        df, data = race(green_stops=2, green_cost=22.0)
        history = [23.0, 24.0, 22.5, 23.5, 24.5, 23.0]  # this circuit, earlier
        out = pit_loss_model(df, data, historical_green=history)
        self.assertEqual(out["status"], "historical")
        self.assertEqual(out["regime"], "historical")
        self.assertAlmostEqual(out["seconds"], float(np.median(history)), delta=0.6)

    def test_history_is_ignored_when_the_race_can_speak_for_itself(self):
        df, data = race(green_stops=12, green_cost=20.0)
        out = pit_loss_model(df, data, historical_green=[35.0] * 10)
        self.assertEqual(out["regime"], "green")
        self.assertAlmostEqual(out["seconds"], 20.0, delta=0.8)

    def test_no_stops_at_all_returns_the_flagged_default(self):
        df, data = race(green_stops=0)
        out = pit_loss_model(df, data)
        self.assertEqual(out["status"], "default")
        self.assertEqual(out["seconds"], PIT_LOSS["default_s"])
        self.assertEqual(out["samples"], 0)

    def test_thin_history_does_not_rescue_a_thin_race(self):
        df, data = race(green_stops=2)
        out = pit_loss_model(df, data, historical_green=[23.0, 24.0])  # < min
        self.assertEqual(out["status"], "low_confidence")


class Uncertainty(unittest.TestCase):
    def test_the_sigma_is_a_leave_one_out_prediction_error(self):
        vals = [22.0, 21.0, 23.0, 22.5, 21.5, 22.2]
        sig = _loo_sigma(vals)
        self.assertIsNotNone(sig)
        # Roughly the spread of the sample, not zero.
        self.assertGreater(sig, 0.3)
        self.assertLess(sig, 3.0)

    def test_a_tight_sample_gives_a_tight_band_and_a_spread_one_a_wide_band(self):
        df_tight, data_t = race(green_stops=12, green_cost=22.0, jitter=0.3, seed=2)
        df_wide, data_w = race(green_stops=12, green_cost=22.0, jitter=6.0, seed=2)
        tight = pit_loss_model(df_tight, data_t)["sigma"]
        wide = pit_loss_model(df_wide, data_w)["sigma"]
        self.assertGreater(wide, tight)

    def test_sigma_never_collapses_below_the_floor(self):
        est = _regime_estimate([22.0, 22.0, 22.0, 22.0, 22.0], clamp=True)
        self.assertGreaterEqual(est["sigma"], PIT_LOSS["min_sigma_s"])

    def test_it_reaches_the_verdict_band_only_when_stop_counts_differ(self):
        """§5: same-stop comparisons are not charged pit-loss uncertainty; a
        different stop count widens the band. delta_uncertainty is the backend
        mirror of the frontend's sigma()."""
        same = delta_uncertainty(4.0, 2, 3.0, 0)
        more = delta_uncertainty(4.0, 2, 3.0, 1)
        self.assertAlmostEqual(same, 4.0 * np.sqrt(2), places=6)  # no pit term
        self.assertGreater(more, same)
        # And a bigger pit sigma widens it further.
        wider = delta_uncertainty(4.0, 2, 6.0, 1)
        self.assertGreater(wider, more)


class Diagnostics(unittest.TestCase):
    def test_every_state_reports_its_support(self):
        df, data = race(green_stops=8, sc_stops=6)
        out = pit_loss_model(df, data)
        for key in ("green", "sc", "vsc"):
            self.assertIn(key, out["regimes"])
            self.assertIn("status", out["regimes"][key])
            self.assertIn("samples", out["regimes"][key])
        for key in ("seconds", "sigma", "samples", "median", "spread",
                    "regime", "status", "neutralised", "neutralisedShare", "source"):
            self.assertIn(key, out)

    def test_the_neutralised_share_describes_the_raw_pool(self):
        df, data = race(green_stops=6, sc_stops=6)
        out = pit_loss_model(df, data)
        self.assertEqual(out["neutralised"], 6)
        self.assertAlmostEqual(out["neutralisedShare"], 0.5, places=2)


if __name__ == "__main__":
    unittest.main()
