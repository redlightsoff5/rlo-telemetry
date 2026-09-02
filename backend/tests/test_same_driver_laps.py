"""Two laps of one driver, in one session, are two series (TD-07).

The selection model used to identify a series by session and driver, on the
reasoning that a driver cannot appear twice in one session. True of drivers,
false of laps — and it made the single most-wanted comparison in a qualifying
session impossible: this lap against that one.

The backend never had the bug; a LapRef always carried its lap. What these tests
pin is that it still does not, that the two laps stay separable all the way
through every metric, and that asking for two laps of one driver does not turn
into two loads of one session.
"""

from __future__ import annotations

import sys
import unittest
from pathlib import Path

import pandas as pd

BACKEND = Path(__file__).resolve().parents[1]
if str(BACKEND) not in sys.path:
    sys.path.insert(0, str(BACKEND))

from comparison import ComparisonService  # noqa: E402
from lap_analysis import LapAnalysisService  # noqa: E402
from tests.telemetry_fixtures import telemetry_lap  # noqa: E402


def lap_record(driver, lap, seconds):
    return {
        "Driver": driver, "Team": f"{driver} Team", "LapNumber": lap,
        "LapTime": pd.Timedelta(seconds=seconds),
        "Sector1Time": pd.Timedelta(seconds=seconds * 0.32),
        "Sector2Time": pd.Timedelta(seconds=seconds * 0.34),
        "Sector3Time": pd.Timedelta(seconds=seconds * 0.34),
        "PitInTime": pd.NaT, "PitOutTime": pd.NaT, "Deleted": False,
        "TrackStatus": "1", "Stint": 1, "TyreLife": float(lap),
        "IsAccurate": True, "IsPersonalBest": lap == 8, "Compound": "SOFT",
    }


class FakeSession:
    """ALO has three laps; lap 8 is the quickest, lap 5 is not."""

    date = None
    name = "Qualifying"

    def __init__(self):
        self.event = {"EventName": "British Grand Prix", "OfficialEventName": "British Grand Prix",
                      "Location": "Silverstone", "Country": "United Kingdom"}
        self.laps = pd.DataFrame([
            lap_record("ALO", 5, 93.0),
            lap_record("ALO", 8, 92.0),
            lap_record("NOR", 10, 92.5),
        ])
        self.results = pd.DataFrame([
            {"Abbreviation": "ALO", "FullName": "Fernando Alonso", "TeamName": "Aston Martin"},
            {"Abbreviation": "NOR", "FullName": "Lando Norris", "TeamName": "McLaren"},
        ])
        # Different sample counts, so the two ALO laps cannot be confused for
        # one another by accident anywhere downstream.
        self.telemetry = {
            ("ALO", 5): telemetry_lap(93.0, lap_distance=5000.0, samples=161),
            ("ALO", 8): telemetry_lap(92.0, lap_distance=5000.0, samples=181),
            ("NOR", 10): telemetry_lap(92.5, lap_distance=5000.0, samples=171),
        }


class SameDriverTwoLapsTests(unittest.TestCase):
    def setUp(self):
        self.session = FakeSession()
        self.loads = []

        def load_session(year, round_number, code):
            self.loads.append((year, round_number, code))
            return self.session, {"cacheHit": False, "cacheUpgrade": False}

        schedule = pd.DataFrame([{"RoundNumber": 9, "Location": "Silverstone",
                                  "EventName": "British Grand Prix"}])
        wiring = dict(
            session_loader=load_session,
            schedule_loader=lambda _year: schedule,
            telemetry_loader=lambda session, lap: session.telemetry[
                (lap["Driver"], int(lap["LapNumber"]))],
            corners_loader=lambda _s: [
                {"number": n, "label": str(n), "distance": float(n) * 600.0, "x": 1.0, "y": 2.0}
                for n in range(1, 8)],
        )
        self.analysis = LapAnalysisService(**wiring)
        self.comparison = ComparisonService(**wiring)

    @staticmethod
    def ref(driver, lap):
        return {"year": 2026, "eventKey": "silverstone", "round": 9, "session": "Q",
                "driver": driver, "selectionRule": "manual", "lapNumber": lap}

    def two_alo_laps(self):
        return {"reference": self.ref("ALO", 5), "comparisons": [self.ref("ALO", 8)]}

    # ---- identity ---------------------------------------------------------
    def test_two_laps_of_one_driver_are_two_series(self):
        payload = self.analysis.analyse(self.two_alo_laps()).payload
        self.assertEqual(len(payload["series"]), 2)
        self.assertEqual([s["id"] for s in payload["series"]],
                         ["2026:silverstone:r9:Q:ALO:5", "2026:silverstone:r9:Q:ALO:8"])
        self.assertEqual([s["lap"] for s in payload["series"]], [5, 8])
        self.assertTrue(all(s["driver"] == "ALO" for s in payload["series"]),
                        "one driver, and still two series")

    def test_the_series_ids_differ_only_by_the_lap(self):
        payload = self.analysis.analyse(self.two_alo_laps()).payload
        first, second = (s["id"] for s in payload["series"])
        self.assertEqual(first.rsplit(":", 1)[0], second.rsplit(":", 1)[0])
        self.assertNotEqual(first, second)

    def test_the_exact_same_lap_twice_is_one_lap_twice_over(self):
        """The service answers what it was asked; refusing a duplicate is the
        client's job, and it must at least not merge them into one series."""
        payload = self.analysis.analyse({
            "reference": self.ref("ALO", 5),
            "comparisons": [self.ref("ALO", 5)]}).payload
        self.assertEqual(len(payload["series"]), 2)
        self.assertEqual(len({s["id"] for s in payload["series"]}), 1,
                         "identical laps carry the identical stable ID")

    # ---- one session, two laps -------------------------------------------
    def test_two_laps_of_one_driver_load_the_session_once(self):
        payload = self.analysis.analyse(self.two_alo_laps()).payload
        self.assertEqual(len(self.loads), 1, "exact lap identity is not a reason to reload")
        self.assertEqual(payload["performance"]["lapReferencesRequested"], 2)
        self.assertEqual(payload["performance"]["sessionsRequested"], 1)
        self.assertEqual(payload["performance"]["sessionLoadCalls"], 1)

    def test_it_costs_no_more_than_two_different_drivers(self):
        self.analysis.analyse({"reference": self.ref("ALO", 5),
                               "comparisons": [self.ref("NOR", 10)]})
        drivers_loads = len(self.loads)
        self.loads.clear()
        self.analysis.analyse(self.two_alo_laps())
        self.assertEqual(len(self.loads), drivers_loads)

    # ---- every metric keeps them apart ------------------------------------
    def test_the_corner_table_holds_both_laps_separately(self):
        payload = self.analysis.analyse(self.two_alo_laps()).payload
        first, second = payload["series"]
        rows_a = [r for r in first["corners"] if r]
        rows_b = [r for r in second["corners"] if r]
        self.assertTrue(rows_a and rows_b)
        self.assertEqual(len(rows_a), len(rows_b), "the same windows describe both")
        # The reference is zero against itself; the other is measured against it.
        self.assertTrue(all(r["deltaSeconds"] == 0.0 for r in rows_a))
        self.assertTrue(any(r["deltaSeconds"] not in (None, 0.0) for r in rows_b),
                        "two different laps do not take the same time through every corner")

    def test_where_the_time_went_can_name_either_lap(self):
        payload = self.analysis.analyse(self.two_alo_laps()).payload
        ids = {s["id"] for s in payload["series"]}
        self.assertTrue(payload["timeGain"], "one driver against himself is still a comparison")
        for region in payload["timeGain"]:
            self.assertIn(region["seriesId"], ids)

    def test_driving_state_is_computed_per_lap(self):
        payload = self.analysis.analyse(self.two_alo_laps()).payload
        for series in payload["series"]:
            self.assertIsNotNone(series["drivingState"])
            self.assertIsNotNone(series["drivingStateBases"]["distance"])

    def test_the_summary_compares_the_two_laps_and_not_the_driver_with_himself(self):
        payload = self.analysis.analyse(self.two_alo_laps()).payload
        summary = payload["summary"]
        self.assertEqual(summary["referenceSeriesId"], "2026:silverstone:r9:Q:ALO:5")
        self.assertEqual([e["seriesId"] for e in summary["series"]],
                         ["2026:silverstone:r9:Q:ALO:8"])

    def test_the_channel_traces_stay_separate_series(self):
        """The G-G chart and the channel traces read this payload."""
        payload = self.comparison.compare(self.two_alo_laps()).payload
        ids = [s["id"] for s in payload["series"]]
        self.assertEqual(ids, ["2026:silverstone:r9:Q:ALO:5", "2026:silverstone:r9:Q:ALO:8"])
        self.assertEqual(payload["referenceSeriesId"], "2026:silverstone:r9:Q:ALO:5")
        for series in payload["series"]:
            self.assertTrue(series.get("aLong"))
            self.assertTrue(series.get("aLat"))

    # ---- reference --------------------------------------------------------
    def test_the_reference_delta_is_zero_and_the_other_is_not(self):
        payload = self.comparison.compare(self.two_alo_laps()).payload
        reference, other = payload["series"]
        self.assertAlmostEqual(reference["delta"][-1], 0.0, places=3)
        self.assertNotAlmostEqual(other["delta"][-1], 0.0, places=3)

    def test_switching_the_reference_flips_the_sign_and_moves_the_zero(self):
        forward = self.comparison.compare(self.two_alo_laps()).payload
        backward = self.comparison.compare({
            "reference": self.ref("ALO", 8),
            "comparisons": [self.ref("ALO", 5)]}).payload
        self.assertEqual(forward["referenceSeriesId"], "2026:silverstone:r9:Q:ALO:5")
        self.assertEqual(backward["referenceSeriesId"], "2026:silverstone:r9:Q:ALO:8")
        there = forward["series"][1]["delta"][-1]
        back = backward["series"][1]["delta"][-1]
        self.assertAlmostEqual(there, -back, places=2)

    def test_switching_the_reference_leaves_the_absolute_data_alone(self):
        forward = self.comparison.compare(self.two_alo_laps()).payload
        backward = self.comparison.compare({
            "reference": self.ref("ALO", 8),
            "comparisons": [self.ref("ALO", 5)]}).payload
        by_id = {s["id"]: s for s in forward["series"]}
        for series in backward["series"]:
            twin = by_id[series["id"]]
            self.assertEqual(series["lap"], twin["lap"])
            self.assertEqual(series["lapTime"], twin["lapTime"])
            self.assertEqual(series["speed"], twin["speed"],
                             "the lap's own speed does not depend on what it is compared with")


if __name__ == "__main__":
    unittest.main()
