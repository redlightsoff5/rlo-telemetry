"""Corner windows, corner metrics and "where the lap was won".

Every number here is checked against a lap whose shape is known exactly, so a
wrong answer is a wrong answer and not a disagreement about real telemetry. The
invariants that matter are structural: windows that do not overlap, a partition
that leaves no metre unaccounted for, and a missing measurement that stays
missing instead of becoming a zero.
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

from comparison import ComparisonValidationError  # noqa: E402
from lap_analysis import LapAnalysisService  # noqa: E402
from metrics import (  # noqa: E402
    CORNER_TABLE,
    corner_window_metrics,
    corner_windows,
    lap_segments,
    time_gain_regions,
)
from tests.telemetry_fixtures import telemetry_lap  # noqa: E402


def straight_then_corner(*, corner_at=520.0, length=1000.0, top_kmh=300.0,
                         min_kmh=100.0, brake_from=400.0, brake_to=500.0,
                         min_until=550.0, partial_until=600.0):
    """A lap with ONE corner whose every landmark is placed on purpose.

    Flat out to ``brake_from``; braking to ``min_kmh`` by ``brake_to``; held at
    the minimum to ``min_until``; part throttle to ``partial_until``; then full
    throttle back to the top speed. The numbers the corner table should read off
    this are therefore arithmetic, not opinion.
    """
    dist = np.arange(0.0, length + 1.0, 1.0)
    speed = np.full_like(dist, top_kmh)
    slowing = (dist >= brake_from) & (dist <= brake_to)
    speed[slowing] = np.interp(dist[slowing], [brake_from, brake_to], [top_kmh, min_kmh])
    speed[(dist > brake_to) & (dist <= min_until)] = min_kmh
    speeding = dist > min_until
    speed[speeding] = np.interp(dist[speeding], [min_until, length], [min_kmh, top_kmh])

    brake = np.where((dist >= brake_from) & (dist <= brake_to), 1.0, 0.0)
    throttle = np.full_like(dist, 100.0)
    throttle[(dist >= brake_from) & (dist < min_until)] = 0.0
    throttle[(dist >= min_until) & (dist < partial_until)] = 30.0

    # Time from speed, so elapsed time and distance cannot disagree.
    speed_ms = np.clip(speed / 3.6, 1e-6, None)
    elapsed = np.concatenate([[0.0], np.cumsum(np.diff(dist) / speed_ms[:-1])])
    return {"dist": dist, "t": elapsed, "speed": speed,
            "brake": brake, "throttle": throttle,
            "aLat": np.zeros_like(dist)}


ONE_CORNER = [{"number": 7, "label": "7", "distance": 520.0}]


class CornerWindowGeometryTests(unittest.TestCase):
    """Windows come from geometry alone, and they never share a metre."""

    def test_a_window_is_centred_and_capped(self):
        window = corner_windows(ONE_CORNER, 1000.0)[0]
        self.assertEqual(window["start"], 520.0 - CORNER_TABLE["max_before_m"])
        self.assertEqual(window["end"], 520.0 + CORNER_TABLE["max_after_m"])

    def test_neighbours_split_the_difference_rather_than_overlapping(self):
        corners = [{"number": 1, "label": "1", "distance": 300.0},
                   {"number": 2, "label": "2", "distance": 420.0}]
        first, second = corner_windows(corners, 3000.0)
        self.assertEqual(first["end"], 360.0, "cut at the midpoint")
        self.assertEqual(second["start"], 360.0, "and the neighbour starts there")

    def test_no_two_windows_overlap_on_a_real_corner_list(self):
        corners = [{"number": n, "label": str(n), "distance": float(d)} for n, d in
                   enumerate([120, 300, 380, 460, 1500, 1560, 1610, 3000], start=1)]
        windows = corner_windows(corners, 5000.0)
        self.assertEqual(len(windows), len(corners))
        for before, after in zip(windows, windows[1:]):
            self.assertLessEqual(before["end"], after["start"] + 1e-9)

    def test_windows_stay_inside_the_lap(self):
        corners = [{"number": 1, "label": "1", "distance": 40.0},
                   {"number": 2, "label": "2", "distance": 4980.0}]
        first, last = corner_windows(corners, 5000.0)
        self.assertGreaterEqual(first["start"], 0.0)
        self.assertLessEqual(last["end"], 5000.0)

    def test_a_circuit_without_geometry_produces_no_windows(self):
        self.assertEqual(corner_windows([], 5000.0), [])
        self.assertEqual(corner_windows([{"number": 1, "label": "1", "distance": None}], 5000.0), [])

    def test_segments_partition_the_lap_with_no_gap_and_no_overlap(self):
        corners = [{"number": n, "label": str(n), "distance": float(n) * 400.0}
                   for n in range(1, 8)]
        segments = lap_segments(corner_windows(corners, 4000.0), 4000.0)
        self.assertEqual(segments[0]["start"], 0.0)
        self.assertEqual(segments[-1]["end"], 4000.0)
        for before, after in zip(segments, segments[1:]):
            self.assertAlmostEqual(before["end"], after["start"], places=6)
        covered = sum(s["end"] - s["start"] for s in segments)
        self.assertAlmostEqual(covered, 4000.0, places=6)


class CornerMetricTests(unittest.TestCase):
    """The readings, against a lap whose landmarks are known by construction."""

    def setUp(self):
        self.channels = straight_then_corner()
        self.windows = corner_windows(ONE_CORNER, 1000.0)
        self.row = corner_window_metrics(self.channels, self.windows)[0]

    def test_entry_minimum_and_exit_are_read_at_the_window_bounds(self):
        # Window is 320-720 m: flat out at the start, back on power at the end.
        self.assertAlmostEqual(self.row["entrySpeed"], 300.0, places=1)
        self.assertAlmostEqual(self.row["minSpeed"], 100.0, places=1)
        exit_speed = np.interp(720.0, [550.0, 1000.0], [100.0, 300.0])
        self.assertAlmostEqual(self.row["exitSpeed"], round(float(exit_speed), 1), places=1)

    def test_the_apex_is_inside_this_window(self):
        self.assertTrue(self.row["apexInWindow"])

    def test_brake_start_is_measured_before_the_corner_reference(self):
        # Brake goes on at 400 m; the corner reference is 520 m.
        self.assertAlmostEqual(self.row["brakeStart"], 120.0, places=0)

    def test_brake_duration_is_the_time_the_pedal_was_down(self):
        channels = self.channels
        first = int(np.argmax(channels["brake"] > 0.5))
        last = len(channels["brake"]) - 1 - int(np.argmax(channels["brake"][::-1] > 0.5))
        expected = channels["t"][last] - channels["t"][first]
        self.assertAlmostEqual(self.row["brakeSeconds"], round(float(expected), 2), places=2)

    def test_throttle_recovery_is_the_first_sustained_crossing(self):
        # Throttle steps to 30 % at 550 m and holds; 550 - 520 = 30 m after.
        self.assertAlmostEqual(self.row["throttleAt"], 30.0, places=0)

    def test_full_throttle_is_a_separate_and_later_landmark(self):
        # 100 % arrives at 600 m; 600 - 520 = 80 m after the reference.
        self.assertAlmostEqual(self.row["fullThrottleAt"], 80.0, places=0)
        self.assertGreater(self.row["fullThrottleAt"], self.row["throttleAt"])

    def test_window_time_matches_the_trace(self):
        expected = (np.interp(self.windows[0]["end"], self.channels["dist"], self.channels["t"])
                    - np.interp(self.windows[0]["start"], self.channels["dist"], self.channels["t"]))
        self.assertAlmostEqual(self.row["windowSeconds"], round(float(expected), 3), places=3)

    def test_a_single_throttle_blip_is_not_a_recovery(self):
        """The hold rule is the whole point of the measurement."""
        channels = straight_then_corner()
        # One sample of throttle in the middle of the minimum, then back to zero.
        blip = int(np.argmax(channels["dist"] >= 530.0))
        channels["throttle"][blip] = 100.0
        row = corner_window_metrics(channels, self.windows)[0]
        self.assertAlmostEqual(row["throttleAt"], 30.0, places=0,
                               msg="the blip must not be read as the throttle coming back")


class MissingDataTests(unittest.TestCase):
    """A measurement that is not there stays not there."""

    def test_a_corner_taken_without_braking_has_no_brake_start(self):
        channels = straight_then_corner()
        channels["brake"][:] = 0.0
        row = corner_window_metrics(channels, corner_windows(ONE_CORNER, 1000.0))[0]
        self.assertIsNone(row["brakeStart"], "no braking event is not a brake point of 0 m")
        self.assertIsNone(row["brakeSeconds"])
        self.assertIsNone(row["brakeRelease"])
        # The speeds do not depend on the brake channel and must survive.
        self.assertIsNotNone(row["minSpeed"])
        self.assertIsNotNone(row["windowSeconds"])

    def test_a_brake_run_of_one_sample_has_no_measurable_duration(self):
        channels = straight_then_corner()
        channels["brake"][:] = 0.0
        only = int(np.argmax(channels["dist"] >= 450.0))
        channels["brake"][only] = 1.0
        row = corner_window_metrics(channels, corner_windows(ONE_CORNER, 1000.0))[0]
        self.assertIsNotNone(row["brakeStart"], "the pedal was seen going down")
        self.assertIsNone(row["brakeSeconds"], "but for how long is not in the feed")

    def test_throttle_that_never_returns_reports_nothing_rather_than_zero(self):
        channels = straight_then_corner()
        channels["throttle"][channels["dist"] >= 400.0] = 0.0
        row = corner_window_metrics(channels, corner_windows(ONE_CORNER, 1000.0))[0]
        self.assertIsNone(row["throttleAt"])
        self.assertIsNone(row["fullThrottleAt"])

    def test_a_minimum_on_the_window_edge_has_no_apex_to_measure_from(self):
        """Common in a quick sequence, and it has to be said rather than faked."""
        channels = straight_then_corner()
        # Still slowing at the far edge of the window: the minimum is the last
        # sample, so nothing defined "after the apex" can be measured.
        channels["speed"][channels["dist"] >= 400.0] = np.linspace(
            300.0, 80.0, int((channels["dist"] >= 400.0).sum()))
        row = corner_window_metrics(channels, corner_windows(ONE_CORNER, 1000.0))[0]
        self.assertFalse(row["apexInWindow"])
        self.assertIsNone(row["minAt"])
        self.assertIsNone(row["throttleAt"])
        self.assertIsNone(row["fullThrottleAt"])
        self.assertIsNotNone(row["minSpeed"], "the lowest speed seen is still a fact")

    def test_a_window_the_trace_barely_covers_is_reported_as_nothing(self):
        channels = straight_then_corner()
        far = [{"number": 9, "label": "9", "distance": 4000.0}]
        rows = corner_window_metrics(channels, corner_windows(far, 5000.0))
        self.assertEqual(rows, [None])


class TimeGainTests(unittest.TestCase):
    """Regions do not overlap, and one gain is not reported twice."""

    def setUp(self):
        # 600 m apart, so a 200 m cap leaves a genuine straight between each
        # pair and the partition contains links as well as corners.
        corners = [{"number": n, "label": str(n), "distance": float(n) * 600.0}
                   for n in range(1, 11)]
        self.segments = lap_segments(corner_windows(corners, 6600.0), 6600.0)
        self.ids = ["A", "B"]

    def _times(self, faster_labels, gain=0.1):
        base = [1.0] * len(self.segments)
        other = [1.0 - gain if s["label"] in faster_labels else 1.0 for s in self.segments]
        return [base, other]

    def test_adjacent_segments_with_the_same_winner_become_one_region(self):
        """One gain across two corners and the straight joining them is ONE gain."""
        run = {"T7", "Exit of T7", "T8"}
        regions = time_gain_regions(self.segments, self._times(run), self.ids)
        self.assertEqual(len(regions), 1, "not three separate entries in the top list")
        self.assertEqual(regions[0]["label"], "T7–T8", "named for the corners it spans")
        self.assertEqual(regions[0]["seriesId"], "B")
        self.assertAlmostEqual(regions[0]["seconds"], 0.3, places=6)
        self.assertEqual(regions[0]["segments"], ["T7", "Exit of T7", "T8"])

    def test_a_segment_the_other_series_won_splits_the_run(self):
        """Two gains with someone else's ground between them stay two gains."""
        regions = time_gain_regions(self.segments, self._times({"T7", "T8"}), self.ids, limit=10)
        won = [r for r in regions if r["seriesId"] == "B"]
        self.assertEqual([r["label"] for r in won], ["T7", "T8"])

    def test_a_single_corner_keeps_its_own_name(self):
        regions = time_gain_regions(self.segments, self._times({"T4"}), self.ids)
        self.assertEqual(regions[0]["label"], "T4")

    def test_a_link_is_named_for_the_corner_it_leads_out_of(self):
        regions = time_gain_regions(self.segments, self._times({"Exit of T5"}), self.ids)
        self.assertEqual(regions[0]["label"], "Exit of T5")

    def test_regions_never_share_a_segment_or_a_metre(self):
        times = self._times({"T2", "T3", "T7", "Exit of T9"})
        regions = time_gain_regions(self.segments, times, self.ids, limit=10)
        labels = [label for region in regions for label in region["segments"]]
        self.assertEqual(len(labels), len(set(labels)), "a segment appears in one region only")
        ordered = sorted(regions, key=lambda r: r["startDistance"])
        for before, after in zip(ordered, ordered[1:]):
            self.assertLessEqual(before["endDistance"], after["startDistance"] + 1e-9)

    def test_a_dominant_lap_is_not_reported_as_one_region_covering_everything(self):
        times = self._times({s["label"] for s in self.segments})
        regions = time_gain_regions(self.segments, times, self.ids, limit=20)
        self.assertGreater(len(regions), 1, "'everywhere' is not an answer to 'where'")
        for region in regions:
            self.assertLessEqual(region["endDistance"] - region["startDistance"],
                                 CORNER_TABLE["max_region_m"] + 1e-6)

    def test_the_margin_is_to_the_runner_up_not_to_the_reference(self):
        """With three series the answer must not depend on which is first."""
        segments = self.segments
        a = [1.0] * len(segments)
        b = [0.9 if s["label"] == "T4" else 1.0 for s in segments]
        c = [0.85 if s["label"] == "T4" else 1.0 for s in segments]
        regions = time_gain_regions(segments, [a, b, c], ["A", "B", "C"])
        self.assertEqual(regions[0]["seriesId"], "C")
        self.assertAlmostEqual(regions[0]["seconds"], 0.05, places=6,
                               msg="C beat B by 0.05, not A by 0.15")

    def test_a_segment_nobody_covered_is_awarded_to_nobody_and_breaks_the_run(self):
        times = self._times({"T7", "T8"})
        gap = [i for i, s in enumerate(self.segments) if s["label"] == "T8"][0]
        times[1][gap] = None
        regions = time_gain_regions(self.segments, times, self.ids, limit=10)
        self.assertEqual([r["label"] for r in regions], ["T7"])

    def test_a_margin_below_the_floor_is_not_published_as_a_gain(self):
        times = self._times({"T4"}, gain=0.001)
        self.assertEqual(time_gain_regions(self.segments, times, self.ids), [])

    def test_one_series_has_nowhere_to_compare(self):
        self.assertEqual(time_gain_regions(self.segments, [[1.0] * len(self.segments)], ["A"]), [])


# --------------------------------------------------------------------------- #
# The service end of it: identity, single-lap mode, and the reference
# --------------------------------------------------------------------------- #
def lap_record(driver, lap, seconds):
    return {
        "Driver": driver, "Team": f"{driver} Team", "LapNumber": lap,
        "LapTime": pd.Timedelta(seconds=seconds),
        "Sector1Time": pd.Timedelta(seconds=seconds * 0.32),
        "Sector2Time": pd.Timedelta(seconds=seconds * 0.34),
        "Sector3Time": pd.Timedelta(seconds=seconds * 0.34),
        "PitInTime": pd.NaT, "PitOutTime": pd.NaT, "Deleted": False,
        "TrackStatus": "1", "Stint": 1, "TyreLife": float(lap),
        "IsAccurate": True, "IsPersonalBest": False, "Compound": "SOFT",
    }


class FakeSession:
    date = None
    name = "Qualifying"

    def __init__(self, year, round_number, *, laps, base_seconds):
        self.year = year
        self.round_number = round_number
        self.event = {"EventName": "British Grand Prix", "OfficialEventName": "British Grand Prix",
                      "Location": "Silverstone", "Country": "United Kingdom"}
        self.laps = pd.DataFrame([lap_record("ALO", lap, base_seconds) for lap in laps])
        self.results = pd.DataFrame([
            {"Abbreviation": "ALO", "FullName": "Fernando Alonso", "TeamName": "Aston Martin"}])
        self.telemetry = {("ALO", lap): telemetry_lap(base_seconds, lap_distance=5000.0,
                                                      samples=241)
                          for lap in laps}


class CornerTableServiceTests(unittest.TestCase):
    """Three Alonso seasons stay three series, and one lap is a whole answer."""

    def setUp(self):
        self.sessions = {
            (2026, 9, "Q"): FakeSession(2026, 9, laps=[4, 8], base_seconds=92.0),
            (2025, 12, "Q"): FakeSession(2025, 12, laps=[8], base_seconds=91.0),
            (2024, 12, "Q"): FakeSession(2024, 12, laps=[18], base_seconds=93.0),
        }
        schedules = {
            2026: pd.DataFrame([{"RoundNumber": 9, "Location": "Silverstone",
                                 "EventName": "British Grand Prix"}]),
            2025: pd.DataFrame([{"RoundNumber": 12, "Location": "Silverstone",
                                 "EventName": "British Grand Prix"}]),
            2024: pd.DataFrame([{"RoundNumber": 12, "Location": "Silverstone",
                                 "EventName": "British Grand Prix"}]),
        }
        self.service = LapAnalysisService(
            session_loader=lambda y, r, c: (self.sessions[(y, r, c)],
                                            {"cacheHit": False, "cacheUpgrade": False}),
            schedule_loader=lambda year: schedules[year],
            telemetry_loader=lambda session, lap: session.telemetry[
                (lap["Driver"], int(lap["LapNumber"]))],
            corners_loader=lambda _s: [
                {"number": n, "label": str(n), "distance": float(n) * 500.0, "x": 1.0, "y": 2.0}
                for n in range(1, 10)],
        )

    @staticmethod
    def ref(year, round_number, lap):
        return {"year": year, "eventKey": "silverstone", "round": round_number,
                "session": "Q", "driver": "ALO", "selectionRule": "manual", "lapNumber": lap}

    def test_one_exact_lap_is_a_complete_corner_table(self):
        result = self.service.analyse({"reference": self.ref(2026, 9, 4)})
        payload = result.payload
        series = payload["series"][0]
        self.assertEqual(series["lap"], 4, "the exact lap, not the fastest")
        self.assertEqual(series["selectionRule"], "manual")
        rows = [row for row in series["corners"] if row]
        self.assertTrue(rows, "absolute metrics are available with one lap")
        for row in rows:
            self.assertIsNotNone(row["minSpeed"])
            self.assertIsNotNone(row["windowSeconds"])
        # Only the comparative half is switched off.
        self.assertEqual(payload["timeGain"], [])
        self.assertIsNone(payload["summary"])
        self.assertFalse(payload["comparative"]["available"])

    def test_three_seasons_of_one_driver_stay_three_series(self):
        result = self.service.analyse({
            "reference": self.ref(2026, 9, 8),
            "comparisons": [self.ref(2025, 12, 8), self.ref(2024, 12, 18)],
        })
        payload = result.payload
        ids = [series["id"] for series in payload["series"]]
        self.assertEqual(len(ids), 3)
        self.assertEqual(len(set(ids)), 3, "no driver-abbreviation collision")
        self.assertEqual([s["year"] for s in payload["series"]], [2026, 2025, 2024])
        self.assertEqual([s["lap"] for s in payload["series"]], [8, 8, 18])
        self.assertTrue(all(s["driver"] == "ALO" for s in payload["series"]))
        # Every series is measured over the SAME windows.
        counts = {len([row for row in s["corners"] if row]) for s in payload["series"]}
        self.assertEqual(len(counts), 1, "one geometry describes them all")

    def test_the_delta_is_against_the_reference_and_zero_for_the_reference(self):
        payload = self.service.analyse({
            "reference": self.ref(2026, 9, 8),
            "comparisons": [self.ref(2025, 12, 8)],
        }).payload
        reference, other = payload["series"]
        for row in (r for r in reference["corners"] if r):
            self.assertEqual(row["deltaSeconds"], 0.0)
        pairs = [(a, b) for a, b in zip(reference["corners"], other["corners"]) if a and b]
        self.assertTrue(pairs)
        for a, b in pairs:
            if a["windowSeconds"] is None or b["windowSeconds"] is None:
                self.assertIsNone(b["deltaSeconds"])
                continue
            self.assertAlmostEqual(b["deltaSeconds"],
                                   round(b["windowSeconds"] - a["windowSeconds"], 3), places=3)

    def test_switching_the_reference_moves_the_zero_and_flips_the_delta(self):
        forward = self.service.analyse({
            "reference": self.ref(2026, 9, 8), "comparisons": [self.ref(2025, 12, 8)]}).payload
        backward = self.service.analyse({
            "reference": self.ref(2025, 12, 8), "comparisons": [self.ref(2026, 9, 8)]}).payload
        self.assertEqual(forward["referenceSeriesId"], forward["series"][0]["id"])
        self.assertEqual(backward["referenceSeriesId"], backward["series"][0]["id"])
        self.assertNotEqual(forward["referenceSeriesId"], backward["referenceSeriesId"])
        first = next(i for i, row in enumerate(forward["series"][1]["corners"])
                     if row and row["deltaSeconds"] not in (None, 0.0))
        there = forward["series"][1]["corners"][first]["deltaSeconds"]
        back = backward["series"][1]["corners"][first]["deltaSeconds"]
        self.assertAlmostEqual(there, -back, places=3)

    def test_the_windows_published_are_the_ones_the_rows_were_measured_over(self):
        payload = self.service.analyse({"reference": self.ref(2026, 9, 8)}).payload
        windows = payload["cornerWindows"]
        self.assertTrue(windows)
        for before, after in zip(windows, windows[1:]):
            self.assertLessEqual(before["end"], after["start"] + 1e-9)
        rows = [row for row in payload["series"][0]["corners"] if row]
        for row, window in zip(rows, windows):
            self.assertEqual((row["start"], row["end"]), (window["start"], window["end"]))

    def test_the_summary_counts_braking_zones_both_laps_can_answer_for(self):
        payload = self.service.analyse({
            "reference": self.ref(2026, 9, 8),
            "comparisons": [self.ref(2025, 12, 8)]}).payload
        entry = payload["summary"]["series"][0]
        self.assertLessEqual(entry["brakesLaterIn"], entry["brakingZonesComparable"])
        reference_rows = payload["series"][0]["corners"]
        other_rows = payload["series"][1]["corners"]
        both = sum(1 for a, b in zip(reference_rows, other_rows)
                   if a and b and a["brakeStart"] is not None and b["brakeStart"] is not None)
        self.assertEqual(entry["brakingZonesComparable"], both)

    def test_a_manual_lap_that_does_not_exist_is_refused_not_substituted(self):
        with self.assertRaises(ComparisonValidationError):
            self.service.analyse({"reference": self.ref(2026, 9, 99)})


if __name__ == "__main__":
    unittest.main()
