"""Deterministic tests for canonical cross-season telemetry comparison."""

from __future__ import annotations

import sys
import unittest
from pathlib import Path

import numpy as np
import pandas as pd

BACKEND = Path(__file__).resolve().parents[1]
if str(BACKEND) not in sys.path:
    sys.path.insert(0, str(BACKEND))

from comparison import (  # noqa: E402
    ComparisonService,
    ComparisonValidationError,
    comparison_cache_key,
)
from metrics import mini_sector_dominance  # noqa: E402
from tests.telemetry_fixtures import telemetry_lap  # noqa: E402


def lap_record(driver, lap, seconds, *, deleted=False, clean=True):
    return {
        "Driver": driver,
        "Team": f"{driver} Team",
        "LapNumber": lap,
        "LapTime": pd.Timedelta(seconds=seconds),
        "Sector1Time": pd.Timedelta(seconds=seconds * 0.32),
        "Sector2Time": pd.Timedelta(seconds=seconds * 0.34),
        "Sector3Time": pd.Timedelta(seconds=seconds * 0.34),
        "PitInTime": pd.NaT,
        "PitOutTime": pd.NaT,
        "Deleted": deleted,
        "TrackStatus": "1",
        "Stint": 1,
        "TyreLife": float(lap),
        "IsAccurate": clean,
        "IsPersonalBest": lap == 1,
        "Compound": "SOFT",
    }


class FakeSession:
    date = None
    name = "Qualifying"

    def __init__(self, year, round_number, *, location="Zandvoort", event="Dutch Grand Prix",
                 base_seconds=90.0, lap_distance=5000.0, samples=81, missing=()):
        self.year = year
        self.round_number = round_number
        self.event = {
            "EventName": event,
            "OfficialEventName": event,
            "Location": location,
            "Country": "Netherlands" if location == "Zandvoort" else "United Kingdom",
        }
        rows = [
            lap_record("ALO", 1, base_seconds, deleted=True),
            lap_record("ALO", 2, base_seconds + 0.5),
            lap_record("ALO", 3, base_seconds + 1.0),
            lap_record("NOR", 7, base_seconds + 1.4),
        ]
        self.laps = pd.DataFrame(rows)
        self.results = pd.DataFrame([
            {"Abbreviation": "ALO", "FullName": "Fernando Alonso", "TeamName": "Aston Martin"},
            {"Abbreviation": "NOR", "FullName": "Lando Norris", "TeamName": "McLaren"},
        ])
        self.telemetry = {
            ("ALO", 1): telemetry_lap(base_seconds, lap_distance=lap_distance,
                                       samples=samples, missing=missing),
            ("ALO", 2): telemetry_lap(base_seconds + 0.5, lap_distance=lap_distance,
                                       samples=samples + 12, missing=missing),
            ("ALO", 3): telemetry_lap(base_seconds + 1.0, lap_distance=lap_distance,
                                       samples=samples + 24, missing=missing),
            ("NOR", 7): telemetry_lap(base_seconds + 1.4, lap_distance=lap_distance,
                                       samples=samples + 18, missing=missing),
        }


class MultiSessionComparisonTests(unittest.TestCase):
    def setUp(self):
        self.sessions = {
            (2026, 5, "Q"): FakeSession(2026, 5, base_seconds=90.0,
                                           lap_distance=5000.0, samples=61),
            (2025, 15, "Q"): FakeSession(2025, 15, base_seconds=91.0,
                                            lap_distance=5010.0, samples=97,
                                            missing=("RPM", "DRS")),
            (2024, 12, "Q"): FakeSession(2024, 12, base_seconds=92.0,
                                            lap_distance=4995.0, samples=143),
            (2025, 10, "Q"): FakeSession(2025, 10, location="Silverstone",
                                            event="British Grand Prix", base_seconds=89.0,
                                            lap_distance=5891.0),
        }
        self.load_calls = []

        schedules = {
            2026: pd.DataFrame([{"RoundNumber": 5, "Location": "Zandvoort",
                                 "EventName": "Dutch Grand Prix"}]),
            2025: pd.DataFrame([
                {"RoundNumber": 10, "Location": "Silverstone", "EventName": "British Grand Prix"},
                {"RoundNumber": 15, "Location": "Zandvoort", "EventName": "Dutch Grand Prix"},
            ]),
            2024: pd.DataFrame([{"RoundNumber": 12, "Location": "Zandvoort",
                                 "EventName": "Dutch Grand Prix"}]),
        }

        def load_session(year, round_number, code):
            key = (year, round_number, code)
            self.load_calls.append(key)
            return self.sessions[key], {
                "key": f"{year}|{round_number}|{code}",
                "cacheHit": year == 2025 and round_number == 15,
                "cacheUpgrade": False,
            }

        def load_schedule(year):
            return schedules[year]

        def load_telemetry(session, lap):
            return session.telemetry[(lap["Driver"], int(lap["LapNumber"]))]

        self.service = ComparisonService(
            session_loader=load_session,
            schedule_loader=load_schedule,
            telemetry_loader=load_telemetry,
            corners_loader=lambda _session: [
                {"number": 1, "label": "1", "distance": 250.0, "x": 1.0, "y": 2.0},
                {"number": 2, "label": "2", "distance": 750.0, "x": 2.0, "y": 3.0},
            ],
        )

    @staticmethod
    def ref(year, *, driver="ALO", rule="fastest", lap=None, event="zandvoort",
            round_number=None, session="Q"):
        out = {
            "year": year,
            "eventKey": event,
            "session": session,
            "driver": driver,
            "selectionRule": rule,
        }
        if round_number is not None:
            out["round"] = round_number
        if lap is not None:
            out["lapNumber"] = lap
        return out

    def compare(self, reference, comparisons):
        return self.service.compare({"reference": reference, "comparisons": comparisons}).payload

    def test_three_seasons_resolve_same_event_at_different_rounds(self):
        payload = self.compare(
            self.ref(2026),
            [self.ref(2025), self.ref(2024)],
        )
        self.assertEqual([item["round"] for item in payload["series"]], [5, 15, 12])
        self.assertEqual([item["year"] for item in payload["series"]], [2026, 2025, 2024])
        self.assertEqual(payload["compatibility"]["eventKey"], "zandvoort")
        self.assertEqual(payload["referenceSeriesId"], "2026:zandvoort:r5:Q:ALO:1")
        self.assertEqual(payload["performance"]["sessionsRequested"], 3)
        self.assertEqual(payload["performance"]["sessionLoadCalls"], 3)
        self.assertEqual(payload["performance"]["sessionCacheHits"], 1)
        self.assertEqual(len(self.load_calls), 3)

    def test_sampling_frequency_normalizes_and_final_delta_closes(self):
        payload = self.compare(self.ref(2026), [self.ref(2025), self.ref(2024)])
        self.assertEqual(len(payload["distance"]), 600)
        self.assertEqual(payload["series"][0]["delta"][-1], 0.0)
        self.assertAlmostEqual(payload["series"][1]["delta"][-1], 1.0, places=3)
        self.assertAlmostEqual(payload["series"][2]["delta"][-1], 2.0, places=3)

    def test_reference_is_explicit_and_changes_delta(self):
        payload = self.compare(self.ref(2025), [self.ref(2026)])
        self.assertEqual(payload["referenceSeriesId"], "2025:zandvoort:r15:Q:ALO:1")
        self.assertEqual(payload["series"][0]["delta"][-1], 0.0)
        self.assertAlmostEqual(payload["series"][1]["delta"][-1], -1.0, places=3)

    def test_fastest_representative_and_manual_rules(self):
        fastest = self.compare(self.ref(2026, rule="fastest"),
                               [self.ref(2026, driver="NOR")])
        representative = self.compare(self.ref(2026, rule="representative"),
                                      [self.ref(2026, driver="NOR")])
        manual = self.compare(self.ref(2026, rule="manual", lap=3),
                              [self.ref(2026, driver="NOR")])
        self.assertEqual(fastest["series"][0]["lap"], 1)
        self.assertEqual(representative["series"][0]["lap"], 2)
        self.assertEqual(manual["series"][0]["lap"], 3)
        self.assertEqual(manual["series"][0]["selectionRule"], "manual")

    def test_invalid_manual_lap_never_falls_back(self):
        with self.assertRaises(ComparisonValidationError) as error:
            self.compare(self.ref(2026, rule="manual", lap=99),
                         [self.ref(2026, driver="NOR")])
        self.assertEqual(error.exception.code, "manual_lap_not_found")

    def test_optional_channels_remain_missing_and_are_reported(self):
        payload = self.compare(self.ref(2026), [self.ref(2025)])
        old = payload["series"][1]
        self.assertFalse(old["channelAvailability"]["rpm"]["available"])
        self.assertFalse(old["channelAvailability"]["drs"]["available"])
        self.assertNotIn("rpm", old)
        self.assertNotIn("drs", old)
        self.assertEqual(
            payload["channelAvailability"]["rpm"]["unavailableFor"],
            ["2025:zandvoort:r15:Q:ALO:1"],
        )

    def test_multiple_laps_from_one_session_load_it_once(self):
        payload = self.compare(self.ref(2026), [self.ref(2026, driver="NOR")])
        self.assertEqual(payload["performance"]["sessionsRequested"], 1)
        self.assertEqual(payload["performance"]["sessionLoadCalls"], 1)
        self.assertEqual(self.load_calls, [(2026, 5, "Q")])

    def test_dominance_is_the_existing_time_based_calculation(self):
        payload = self.compare(self.ref(2026), [self.ref(2025)])
        expected = mini_sector_dominance(
            [self.sessions[(2026, 5, "Q")].telemetry[("ALO", 1)],
             self.sessions[(2025, 15, "Q")].telemetry[("ALO", 1)]],
            payload["dominance"]["miniSectorCount"],
        )
        self.assertEqual(payload["dominance"]["miniSectors"], expected)

    def test_source_identity_corners_sectors_and_phase_are_complete(self):
        payload = self.compare(self.ref(2026), [self.ref(2025)])
        source = payload["series"][0]["source"]
        self.assertEqual(source["driver"]["name"], "Fernando Alonso")
        self.assertEqual(source["sessionRef"]["event"], "Dutch Grand Prix")
        self.assertEqual(source["lap"]["selectionRule"], "fastest")
        self.assertEqual(source["lap"]["sectorTimes"]["s1"], 28.8)
        self.assertEqual(source["lap"]["sectorTimes"]["s2"], 30.6)
        self.assertEqual(len(payload["corners"]), 2)
        self.assertEqual([item["label"] for item in payload["sectorBounds"]], ["S1", "S2", "S3"])
        self.assertTrue(payload["series"][0]["channelAvailability"]["phase"]["available"])
        self.assertEqual(len(payload["series"][0]["phase"]), 600)

    def test_different_events_are_rejected(self):
        with self.assertRaises(ComparisonValidationError) as error:
            self.compare(self.ref(2026), [
                self.ref(2025, event="silverstone", round_number=10),
            ])
        self.assertEqual(error.exception.code, "different_events")

    def test_clearly_incompatible_layout_is_rejected(self):
        self.sessions[(2025, 15, "Q")].telemetry[("ALO", 1)] = telemetry_lap(
            91.0, lap_distance=5600.0, samples=97)
        with self.assertRaises(ComparisonValidationError) as error:
            self.compare(self.ref(2026), [self.ref(2025)])
        self.assertEqual(error.exception.code, "incompatible_layout")

    def test_cache_identity_includes_year_round_session_driver_and_rule(self):
        base = {"reference": self.ref(2026), "comparisons": [self.ref(2025)]}
        different_year = {"reference": self.ref(2024), "comparisons": [self.ref(2025)]}
        different_session = {
            "reference": self.ref(2026, session="R"),
            "comparisons": [self.ref(2025)],
        }
        different_rule = {
            "reference": self.ref(2026, rule="manual", lap=3),
            "comparisons": [self.ref(2025)],
        }
        keys = {
            comparison_cache_key(base),
            comparison_cache_key(different_year),
            comparison_cache_key(different_session),
            comparison_cache_key(different_rule),
        }
        self.assertEqual(len(keys), 4)

    def test_fractional_manual_lap_is_rejected_as_invalid_identity(self):
        reference = self.ref(2026, rule="manual", lap=3)
        reference["lapNumber"] = 1.5
        with self.assertRaises(ComparisonValidationError) as error:
            self.compare(reference, [self.ref(2026, driver="NOR")])
        self.assertEqual(error.exception.code, "invalid_lapNumber")

    def test_missing_fundamental_samples_exclude_only_that_comparison(self):
        broken = self.sessions[(2025, 15, "Q")].telemetry[("ALO", 1)].copy()
        broken.loc[20, "Time"] = pd.NaT
        self.sessions[(2025, 15, "Q")].telemetry[("ALO", 1)] = broken
        payload = self.compare(self.ref(2026), [self.ref(2025), self.ref(2024)])
        self.assertEqual([item["year"] for item in payload["series"]], [2026, 2024])
        self.assertEqual(payload["excluded"][0]["id"], "2025:zandvoort:r15:Q:ALO:1")
        self.assertIn("missing samples", payload["excluded"][0]["reason"])


class SingleLapComparisonTests(MultiSessionComparisonTests):
    """One lap is a complete analysis; only comparative quantities need two."""

    def test_a_single_lap_is_a_valid_request(self):
        payload = self.service.compare({
            "reference": {"year": 2026, "eventKey": "zandvoort", "round": 5,
                          "session": "Q", "driver": "ALO", "selectionRule": "fastest"},
            "comparisons": [],
        }).payload
        self.assertEqual(len(payload["series"]), 1)
        self.assertFalse(payload["comparative"]["available"])
        self.assertEqual(payload["comparative"]["seriesCount"], 1)
        self.assertIn("necesitan una segunda vuelta", payload["comparative"]["reason"])

    def test_a_missing_comparisons_key_is_a_single_lap_not_an_error(self):
        payload = self.service.compare({
            "reference": {"year": 2026, "eventKey": "zandvoort", "round": 5,
                          "session": "Q", "driver": "ALO", "selectionRule": "fastest"},
        }).payload
        self.assertEqual(len(payload["series"]), 1)

    def test_a_single_lap_keeps_every_non_comparative_channel(self):
        series = self.service.compare({
            "reference": {"year": 2026, "eventKey": "zandvoort", "round": 5,
                          "session": "Q", "driver": "ALO", "selectionRule": "fastest"},
            "comparisons": [],
        }).payload["series"][0]
        for channel in ("speed", "throttle", "brake", "gear"):
            self.assertIn(channel, series, channel)
            self.assertTrue(series["channelAvailability"][channel]["available"], channel)

    def test_a_single_lap_publishes_no_delta_and_no_zero_trace(self):
        """The decisive one: a lap against itself is zero, which is not a result."""
        series = self.service.compare({
            "reference": {"year": 2026, "eventKey": "zandvoort", "round": 5,
                          "session": "Q", "driver": "ALO", "selectionRule": "fastest"},
            "comparisons": [],
        }).payload["series"][0]
        self.assertNotIn("delta", series)
        self.assertFalse(series["channelAvailability"]["delta"]["available"])
        self.assertIn("segunda vuelta", series["channelAvailability"]["delta"]["reason"])

    def test_a_single_lap_has_no_dominance(self):
        payload = self.service.compare({
            "reference": {"year": 2026, "eventKey": "zandvoort", "round": 5,
                          "session": "Q", "driver": "ALO", "selectionRule": "fastest"},
            "comparisons": [],
        }).payload
        self.assertIsNone(payload["dominance"])

    def test_adding_a_second_lap_activates_the_comparative_answers(self):
        payload = self.service.compare({
            "reference": {"year": 2026, "eventKey": "zandvoort", "round": 5,
                          "session": "Q", "driver": "ALO", "selectionRule": "fastest"},
            "comparisons": [{"year": 2026, "eventKey": "zandvoort", "round": 5,
                             "session": "Q", "driver": "NOR", "selectionRule": "fastest"}],
        }).payload
        self.assertTrue(payload["comparative"]["available"])
        self.assertIsNotNone(payload["dominance"])
        for series in payload["series"]:
            self.assertIn("delta", series)
            self.assertTrue(series["channelAvailability"]["delta"]["available"])
        # And the reference still anchors the delta at zero.
        self.assertEqual(payload["series"][0]["delta"][-1], 0.0)

    def test_a_lap_with_unusable_telemetry_is_still_refused(self):
        with self.assertRaises(ComparisonValidationError) as caught:
            self.service.compare({
                "reference": {"year": 2026, "eventKey": "zandvoort", "round": 5,
                              "session": "Q", "driver": "BAD", "selectionRule": "fastest"},
                "comparisons": [],
            })
        self.assertIn(caught.exception.code,
                      {"driver_not_found", "insufficient_telemetry", "reference_telemetry_unavailable"})


if __name__ == "__main__":
    unittest.main()
