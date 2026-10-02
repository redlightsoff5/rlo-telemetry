"""Energy driver population and exact-lap semantics (Gate B).

Two guarantees are pinned here:

* the driver selector is populated by a CHEAP input check, never by running the
  energy model once per driver;
* a lap the caller named is analysed or refused, never silently replaced. Energy
  used to fall through to ``pick_fastest()``, which meant opening "ALO lap 18"
  could analyse lap 5 under lap 18's label.
"""

from __future__ import annotations

import sys
import unittest
from pathlib import Path
from unittest.mock import patch

import numpy as np
import pandas as pd
from flask import Flask

BACKEND = Path(__file__).resolve().parents[1]
if str(BACKEND) not in sys.path:
    sys.path.insert(0, str(BACKEND))

import api_v2  # noqa: E402
import core  # noqa: E402
from comparison import ComparisonValidationError  # noqa: E402
from energy import ENERGY_THRESHOLDS, lap_energy_eligibility  # noqa: E402


def car_data(samples=400, *, drop=None, speed_max=300.0, stall=False):
    """A lap's car channels, shaped like FastF1's get_car_data().add_distance()."""
    t = np.linspace(0.0, 90.0, samples)
    if stall:                      # a clock that does not advance carries no interval
        t[:] = 0.0
    frac = np.linspace(0.0, 1.0, samples)
    frame = pd.DataFrame({
        "Time": pd.to_timedelta(t, unit="s"),
        "Distance": frac * 5000.0,
        "Speed": 120.0 + (speed_max - 120.0) * np.abs(np.sin(frac * np.pi * 3)),
        "Throttle": np.where(np.sin(frac * np.pi * 6) > 0, 100.0, 20.0),
        "Brake": (np.sin(frac * np.pi * 6) < -0.7).astype(float),
        "nGear": np.clip(np.rint(frac * 8), 1, 8),
        "RPM": 9000.0 + frac * 3000.0,
    })
    for column in (drop or ()):
        frame = frame.drop(columns=[column])
    return frame


class FakeLap(pd.Series):
    """A lap row that can hand back its own car data, like a FastF1 Lap."""

    _metadata = ["_car"]

    @property
    def _constructor(self):
        return FakeLap

    def attach(self, car):
        self._car = car
        return self

    def get_car_data(self):
        if isinstance(getattr(self, "_car", None), Exception):
            raise self._car
        return _Addable(self._car)


class _Addable:
    def __init__(self, frame):
        self._frame = frame

    def add_distance(self):
        return self._frame


def lap_row(driver, number, seconds, car=None):
    row = FakeLap({
        "Driver": driver, "Team": f"{driver} Team", "LapNumber": number,
        "LapTime": pd.Timedelta(seconds=seconds),
        "Sector1Time": pd.Timedelta(seconds=seconds * 0.32),
        "Sector2Time": pd.Timedelta(seconds=seconds * 0.34),
        "Sector3Time": pd.Timedelta(seconds=seconds * 0.34),
        "PitInTime": pd.NaT, "PitOutTime": pd.NaT, "TrackStatus": "1",
        "Compound": "SOFT", "TyreLife": float(number), "Stint": 1,
        "IsAccurate": True, "Deleted": False,
    })
    return row.attach(car if car is not None else car_data())


class EligibilityTests(unittest.TestCase):
    """The cheap input check, which must agree with what condition_lap reads."""

    def test_a_complete_lap_is_eligible(self):
        result = lap_energy_eligibility(lap_row("ALO", 5, 90.0))
        self.assertTrue(result["available"])
        self.assertIsNone(result["reason"])
        self.assertGreaterEqual(result["samples"], ENERGY_THRESHOLDS["min_samples"])

    def test_each_missing_channel_is_named_in_the_reason(self):
        for column, needle in (("Brake", "freno"), ("RPM", "RPM"),
                               ("Throttle", "acelerador"), ("nGear", "marcha")):
            with self.subTest(column=column):
                result = lap_energy_eligibility(
                    lap_row("HAM", 6, 91.0, car=car_data(drop=[column])))
                self.assertFalse(result["available"])
                self.assertIn(needle, result["reason"])

    def test_too_few_valid_samples_is_refused_with_the_count(self):
        result = lap_energy_eligibility(lap_row("STR", 4, 92.0, car=car_data(samples=20)))
        self.assertFalse(result["available"])
        self.assertIn("20", result["reason"])
        self.assertIn(str(ENERGY_THRESHOLDS["min_samples"]), result["reason"])

    def test_a_stalled_clock_carries_no_intervals(self):
        result = lap_energy_eligibility(lap_row("BOT", 3, 95.0, car=car_data(stall=True)))
        self.assertFalse(result["available"])

    def test_unreadable_telemetry_is_reported_not_raised(self):
        row = lap_row("ZHO", 2, 99.0)
        row._car = RuntimeError("network gone")
        result = lap_energy_eligibility(row)
        self.assertFalse(result["available"])
        self.assertIn("could not be read", result["reason"])

    def test_the_check_never_runs_the_energy_model(self):
        """The whole point: eligibility costs inputs, not a solve."""
        with patch.object(api_v2, "analyse_driver_lap") as solve:
            for _ in range(22):
                lap_energy_eligibility(lap_row("ALO", 5, 90.0))
            solve.assert_not_called()


class FakeLaps(pd.DataFrame):
    @property
    def _constructor(self):
        return FakeLaps

    def pick_drivers(self, abbr):
        return FakeLaps(self[self["Driver"].astype(str).str.upper() == abbr])

    def pick_fastest(self):
        timed = self[self["LapTime"].notna()]
        if timed.empty:
            return None
        # Rows survive a DataFrame round trip as plain Series, so re-attach the
        # car data the real FastF1 Lap would carry.
        row = timed.loc[timed["LapTime"].idxmin()]
        return FakeLap(row).attach(car_data())


class FakeSession:
    def __init__(self):
        self.laps = FakeLaps(pd.DataFrame([
            dict(lap_row("ALO", 5, 92.0)), dict(lap_row("ALO", 8, 90.0)),
            dict(lap_row("ALO", 12, 91.0)), dict(lap_row("NOR", 7, 90.5)),
        ]))


class LapResolutionTests(unittest.TestCase):
    """fastest / representative / manual — and never a silent substitution."""

    def setUp(self):
        self.session = FakeSession()
        self.df = pd.DataFrame([
            {"Driver": "ALO", "LapNumber": 5, "secs": 92.0, "clean": True},
            {"Driver": "ALO", "LapNumber": 8, "secs": 90.0, "clean": False},
            {"Driver": "ALO", "LapNumber": 12, "secs": 91.0, "clean": True},
            {"Driver": "NOR", "LapNumber": 7, "secs": 90.5, "clean": True},
        ])

    def resolve(self, abbr, lap_no, rule):
        return api_v2._resolve_energy_lap(self.session, self.df, "quali", abbr, lap_no, rule)

    def test_fastest_returns_the_quickest_lap(self):
        lap, rule = self.resolve("ALO", None, "fastest")
        self.assertEqual(int(lap["LapNumber"]), 8)
        self.assertEqual(rule, "fastest")

    def test_manual_returns_exactly_the_requested_lap(self):
        for number in (5, 8, 12):
            with self.subTest(lap=number):
                lap, rule = self.resolve("ALO", number, "manual")
                self.assertEqual(int(lap["LapNumber"]), number)
                self.assertEqual(rule, "manual")

    def test_an_invalid_manual_lap_can_never_become_the_fastest_lap(self):
        with self.assertRaises(ComparisonValidationError) as caught:
            self.resolve("ALO", 999, "manual")
        self.assertEqual(caught.exception.code, "manual_lap_not_found")
        self.assertEqual(caught.exception.details["requestedLapNumber"], 999)
        self.assertEqual(caught.exception.status, 422)

    def test_manual_without_a_number_is_refused(self):
        with self.assertRaises(ComparisonValidationError) as caught:
            self.resolve("ALO", None, "manual")
        self.assertEqual(caught.exception.code, "missing_lap_number")

    def test_an_unknown_driver_is_refused(self):
        with self.assertRaises(ComparisonValidationError) as caught:
            self.resolve("XXX", None, "fastest")
        self.assertEqual(caught.exception.code, "driver_not_found")

    def test_representative_uses_the_canonical_clean_lap_rule(self):
        """Lap 8 is quickest but not clean, so representative must not pick it."""
        def fake_clean(frame, kind):
            return frame[frame["clean"]], {}
        with patch.object(api_v2, "clean_laps", side_effect=fake_clean):
            lap, rule = self.resolve("ALO", None, "representative")
        self.assertEqual(rule, "representative")
        self.assertEqual(int(lap["LapNumber"]), 12)   # quickest CLEAN lap
        self.assertNotEqual(int(lap["LapNumber"]), 8)

    def test_representative_without_a_clean_lap_is_refused_not_downgraded(self):
        def none_clean(frame, kind):
            return frame.iloc[0:0], {}
        with patch.object(api_v2, "clean_laps", side_effect=none_clean):
            with self.assertRaises(ComparisonValidationError) as caught:
                self.resolve("ALO", None, "representative")
        self.assertEqual(caught.exception.code, "representative_lap_not_found")

    def test_an_explicit_lap_number_always_means_manual(self):
        """Passing a lap number with rule=fastest still resolves that exact lap."""
        lap, rule = self.resolve("ALO", 5, "manual")
        self.assertEqual(int(lap["LapNumber"]), 5)
        self.assertEqual(rule, "manual")


class RosterEndpointTests(unittest.TestCase):
    """The selector is populated without solving, and states its refusals."""

    def setUp(self):
        self.app = Flask(__name__)
        self.app.register_blueprint(api_v2.bp)
        self.client = self.app.test_client()
        core._PAYLOAD_CACHE.clear()

        self.session = FakeSession()
        self.ctx = {
            "session": self.session, "kind": "quali",
            "year": 2026, "round": 9, "code": "Q",
            "df": pd.DataFrame([
                {"Driver": "ALO", "LapNumber": 8, "secs": 90.0},
                {"Driver": "NOR", "LapNumber": 7, "secs": 90.5},
            ]),
            "colors": {"ALO": {"color": "#00a19b", "styleIndex": 0},
                       "NOR": {"color": "#ff8700", "styleIndex": 1}},
            "meta": {"year": 2026, "round": 9, "session": "Q",
                     "event": "British Grand Prix", "location": "Silverstone"},
        }

    def _get(self):
        with (
            patch.object(api_v2, "_prepare", return_value=(self.ctx, None)),
            patch.object(api_v2, "order_by_results", side_effect=lambda s, names: list(names)),
            patch.object(api_v2, "session_is_provisional", return_value=True),
        ):
            return self.client.get("/api/v2/energyroster",
                                   query_string={"year": 2026, "round": 9, "session": "Q"})

    def test_every_session_driver_appears(self):
        payload = self._get().get_json()
        self.assertEqual({d["driver"] for d in payload["drivers"]}, {"ALO", "NOR"})
        self.assertEqual(payload["availableCount"], 2)

    def test_the_roster_never_runs_a_single_energy_solve(self):
        """Twenty-two drivers must not cost twenty-two model runs."""
        with patch.object(api_v2, "analyse_driver_lap") as solve, \
             patch.object(api_v2, "_energy_context") as context:
            response = self._get()
        self.assertEqual(response.status_code, 200)
        solve.assert_not_called()
        context.assert_not_called()

    def test_it_reports_the_probe_lap_and_the_requirements_it_applied(self):
        payload = self._get().get_json()
        self.assertEqual(payload["minSamples"], ENERGY_THRESHOLDS["min_samples"])
        self.assertIn("Brake", payload["requiredChannels"])
        alo = next(d for d in payload["drivers"] if d["driver"] == "ALO")
        self.assertEqual(alo["probedLap"], 8)
        self.assertGreater(alo["validSamples"], 0)

    def test_an_unsupported_regulation_year_disables_every_driver_with_a_reason(self):
        self.ctx["year"] = 2024
        self.ctx["meta"] = {**self.ctx["meta"], "year": 2024}
        payload = self._get().get_json()
        self.assertEqual(payload["availableCount"], 0)
        for driver in payload["drivers"]:
            self.assertFalse(driver["available"])
            self.assertIn("2024", driver["reason"])


if __name__ == "__main__":
    unittest.main()
