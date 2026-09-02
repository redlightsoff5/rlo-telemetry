"""The race trace, against a race whose every event was placed on purpose.

The fixture is a ten-lap race with a leader, a car that pits, a car that gets
lapped and then retires, a virtual safety car, a safety car and a red flag. Each
of those is somewhere specific, so "the safety car is on laps 6 and 7" is a fact
this file can check rather than a shape someone eyeballed on a chart.
"""

from __future__ import annotations

import sys
import unittest
from pathlib import Path

import pandas as pd

BACKEND = Path(__file__).resolve().parents[1]
if str(BACKEND) not in sys.path:
    sys.path.insert(0, str(BACKEND))

from race_trace import build_race_trace  # noqa: E402


LAP = 90.0            # a plain lap, in seconds
SLOW = 120.0          # a lap behind a safety car or through the pit lane


def lap_row(driver, lap, elapsed, *, position, lap_seconds=LAP, status="1",
            pit_in=False, pit_out=False, compound="MEDIUM", stint=1, tyre_life=None):
    return {
        "Driver": driver,
        "LapNumber": float(lap),
        "Time": pd.Timedelta(seconds=elapsed),
        "LapTime": pd.Timedelta(seconds=lap_seconds),
        "Position": float(position),
        "TrackStatus": status,
        "PitInTime": pd.Timedelta(seconds=elapsed) if pit_in else pd.NaT,
        "PitOutTime": pd.Timedelta(seconds=elapsed) if pit_out else pd.NaT,
        "Compound": compound,
        "Stint": float(stint),
        "TyreLife": float(tyre_life if tyre_life is not None else lap),
    }


class FakeRace:
    """LEC leads, RUS pits on lap 5, ALO is lapped and retires on lap 6."""

    name = "Race"

    def __init__(self):
        rows = []
        # Flags: VSC on lap 3, SC on laps 6-7, red flag on lap 8.
        flag = {3: "6", 6: "4", 7: "4", 8: "5"}
        lec = rus = 0.0
        for lap in range(1, 11):
            status = flag.get(lap, "1")
            slow = status in ("4", "5", "6")
            lec += SLOW if slow else LAP
            rows.append(lap_row("LEC", lap, lec, position=1, lap_seconds=SLOW if slow else LAP,
                                status=status, tyre_life=lap))
            # RUS runs 2 s a lap slower, and loses 20 s pitting on lap 5.
            step = (SLOW if slow else LAP) + 2.0 + (20.0 if lap == 5 else 0.0)
            rus += step
            rows.append(lap_row("RUS", lap, rus, position=2, lap_seconds=step, status=status,
                                pit_in=(lap == 5), pit_out=(lap == 6),
                                compound="MEDIUM" if lap < 6 else "HARD",
                                stint=1 if lap < 6 else 2,
                                tyre_life=lap if lap < 6 else lap - 5))
        # ALO is a lap down by construction: he only ever reaches lap 6, and his
        # lap 6 lands well after the leader has finished lap 7.
        alo = 0.0
        for lap in range(1, 7):
            alo += LAP + 45.0
            rows.append(lap_row("ALO", lap, alo, position=3, lap_seconds=LAP + 45.0,
                                status=flag.get(lap, "1"), compound="HARD", stint=1,
                                tyre_life=lap))
        self.laps = pd.DataFrame(rows)
        self.results = pd.DataFrame([
            {"Abbreviation": "LEC", "Position": 1.0, "Status": "Finished",
             "FullName": "Charles Leclerc", "TeamName": "Ferrari", "GridPosition": 1.0},
            {"Abbreviation": "RUS", "Position": 2.0, "Status": "Finished",
             "FullName": "George Russell", "TeamName": "Mercedes", "GridPosition": 2.0},
            {"Abbreviation": "ALO", "Position": 3.0, "Status": "Retired",
             "FullName": "Fernando Alonso", "TeamName": "Aston Martin", "GridPosition": 3.0},
        ])


def build(session=None):
    return build_race_trace(
        session or FakeRace(), year=2026, round_number=9, session_code="R",
        event_key="silverstone",
        colors={"LEC": {"color": "#e80020", "styleIndex": 0},
                "RUS": {"color": "#00d7b6", "styleIndex": 0},
                "ALO": {"color": "#006f62", "styleIndex": 1}})


class ShapeTests(unittest.TestCase):
    def setUp(self):
        self.trace = build()
        self.by = {item["driver"]: item for item in self.trace["drivers"]}

    def test_the_whole_field_comes_from_one_build(self):
        self.assertTrue(self.trace["available"])
        self.assertEqual({item["driver"] for item in self.trace["drivers"]},
                         {"LEC", "RUS", "ALO"})
        self.assertEqual(self.trace["totalLaps"], 10)

    def test_identity_is_stable_and_not_the_abbreviation_alone(self):
        """A driver line has to be addressable across seasons and sessions."""
        self.assertEqual(self.by["ALO"]["id"], "2026:silverstone:r9:R:ALO")
        ids = [item["id"] for item in self.trace["drivers"]]
        self.assertEqual(len(set(ids)), len(ids))
        for item in self.trace["drivers"]:
            self.assertTrue(item["id"].startswith("2026:silverstone:r9:R:"))

    def test_drivers_are_ordered_by_classified_finish(self):
        self.assertEqual([item["driver"] for item in self.trace["drivers"]],
                         ["LEC", "RUS", "ALO"])


class GapTests(unittest.TestCase):
    def setUp(self):
        self.trace = build()
        self.by = {item["driver"]: item for item in self.trace["drivers"]}

    def lap(self, driver, number):
        return next(row for row in self.by[driver]["laps"] if row["lap"] == number)

    def test_the_leader_is_zero_from_the_leader(self):
        for row in self.by["LEC"]["laps"]:
            self.assertEqual(row["gapToLeader"], 0.0)
            self.assertTrue(row["isLeader"])

    def test_the_gap_grows_by_the_pace_difference(self):
        # RUS is 2 s a lap slower and has not pitted yet.
        self.assertAlmostEqual(self.lap("RUS", 1)["gapToLeader"], 2.0, places=3)
        self.assertAlmostEqual(self.lap("RUS", 4)["gapToLeader"], 8.0, places=3)

    def test_a_pit_stop_shows_as_a_step_in_the_gap(self):
        before = self.lap("RUS", 4)["gapToLeader"]
        after = self.lap("RUS", 5)["gapToLeader"]
        self.assertAlmostEqual(after - before, 22.0, places=3,
                               msg="20 s in the pit lane plus the usual 2 s")

    def test_the_gap_is_cumulative_time_not_summed_lap_times(self):
        """Read off the session clock, so it cannot drift from rounding."""
        row = self.lap("RUS", 6)
        leader = self.lap("LEC", 6)
        self.assertAlmostEqual(row["gapToLeader"],
                               row["elapsed"] - leader["elapsed"], places=3)

    def test_a_lapped_car_reports_how_many_laps_down(self):
        """A time gap alone would read as comparable with a lead-lap car."""
        row = self.lap("ALO", 6)
        self.assertGreater(row["gapToLeader"], 0)
        self.assertGreaterEqual(row["lapsDown"], 1,
                                "being a lap down is stated, not left to the seconds")

    def test_a_car_on_the_lead_lap_is_not_reported_as_lapped(self):
        for number in range(1, 11):
            self.assertEqual(self.lap("RUS", number)["lapsDown"], 0)


class PositionTests(unittest.TestCase):
    def test_position_is_the_published_one_lap_by_lap(self):
        trace = build()
        by = {item["driver"]: item for item in trace["drivers"]}
        self.assertEqual([row["position"] for row in by["LEC"]["laps"]], [1] * 10)
        self.assertEqual([row["position"] for row in by["ALO"]["laps"]], [3] * 6)

    def test_a_lap_without_a_published_position_is_left_empty(self):
        session = FakeRace()
        session.laps.loc[session.laps["Driver"].eq("RUS")
                         & session.laps["LapNumber"].eq(3.0), "Position"] = float("nan")
        row = next(r for r in build(session)["drivers"] if r["driver"] == "RUS")
        third = next(r for r in row["laps"] if r["lap"] == 3)
        self.assertIsNone(third["position"], "no position is not position zero")


class EventTests(unittest.TestCase):
    def setUp(self):
        self.trace = build()
        self.events = self.trace["events"]
        self.by = {item["driver"]: item for item in self.trace["drivers"]}

    def test_safety_car_laps_are_the_laps_it_was_out(self):
        self.assertEqual(self.events["safetyCar"], [6, 7])

    def test_virtual_safety_car_is_reported_separately(self):
        self.assertEqual(self.events["virtualSafetyCar"], [3])

    def test_the_red_flag_lap_is_marked(self):
        self.assertEqual(self.events["redFlag"], [8])

    def test_flags_are_lap_properties_on_every_row(self):
        self.assertTrue(next(r for r in self.by["LEC"]["laps"] if r["lap"] == 6)["sc"])
        self.assertTrue(next(r for r in self.by["LEC"]["laps"] if r["lap"] == 3)["vsc"])
        self.assertTrue(next(r for r in self.by["LEC"]["laps"] if r["lap"] == 8)["red"])
        self.assertFalse(next(r for r in self.by["LEC"]["laps"] if r["lap"] == 1)["sc"])

    def test_a_pit_lap_carries_in_and_out_separately(self):
        rus = self.by["RUS"]["laps"]
        self.assertTrue(next(r for r in rus if r["lap"] == 5)["pitIn"])
        self.assertFalse(next(r for r in rus if r["lap"] == 5)["pitOut"])
        self.assertTrue(next(r for r in rus if r["lap"] == 6)["pitOut"])
        pit = [e for e in self.events["pit"] if e["driver"] == "RUS"]
        self.assertEqual(sorted(e["lap"] for e in pit), [5, 6])
        self.assertEqual(pit[0]["seriesId"], "2026:silverstone:r9:R:RUS")

    def test_a_stop_changes_the_stint_and_the_compound(self):
        rus = self.by["RUS"]["laps"]
        before = next(r for r in rus if r["lap"] == 4)
        after = next(r for r in rus if r["lap"] == 7)
        self.assertEqual((before["stint"], before["compound"]), (1, "MEDIUM"))
        self.assertEqual((after["stint"], after["compound"]), (2, "HARD"))
        self.assertLess(after["tyreLife"], before["tyreLife"], "the tyre is newer after a stop")

    def test_a_retirement_is_marked_on_the_last_lap_and_no_finer(self):
        alo = self.by["ALO"]
        self.assertTrue(alo["retired"])
        self.assertEqual(alo["retiredOnLap"], 6)
        self.assertEqual(alo["lapsCompleted"], 6)
        self.assertEqual([(e["driver"], e["lap"]) for e in self.events["retirements"]],
                         [("ALO", 6)])
        # Nothing anywhere claims a moment inside that lap.
        self.assertNotIn("retiredAtSeconds", alo)
        self.assertNotIn("retiredAtDistance", alo)

    def test_a_classified_finish_is_never_reported_as_a_retirement(self):
        for status in ("Finished", "Lapped", "+1 Lap", "+2 Laps"):
            with self.subTest(status=status):
                session = FakeRace()
                session.results.loc[session.results["Abbreviation"].eq("ALO"), "Status"] = status
                alo = next(r for r in build(session)["drivers"] if r["driver"] == "ALO")
                self.assertFalse(alo["retired"], f"{status} means the car was running at the flag")
                self.assertIsNone(alo["retiredOnLap"])

    def test_the_classified_laps_down_is_read_from_the_status_when_it_says_so(self):
        session = FakeRace()
        session.results.loc[session.results["Abbreviation"].eq("ALO"), "Status"] = "+2 Laps"
        alo = next(r for r in build(session)["drivers"] if r["driver"] == "ALO")
        self.assertEqual(alo["classifiedLapsDown"], 2)

    def test_a_red_flag_splits_the_race_into_stated_segments(self):
        """The clock is not re-based across a stoppage, so the seam is published."""
        segments = self.trace["events"]["segments"]
        self.assertTrue(segments)
        self.assertEqual(segments[0]["from"], 1)
        self.assertEqual(segments[0]["to"], 8)
        self.assertEqual(segments[0]["endsWith"], "red")
        self.assertEqual(segments[-1]["to"], 10)
        for before, after in zip(segments, segments[1:]):
            self.assertLessEqual(before["to"], after["from"])

    def test_a_race_without_a_red_flag_has_no_segments_to_warn_about(self):
        session = FakeRace()
        session.laps.loc[session.laps["TrackStatus"].eq("5"), "TrackStatus"] = "1"
        self.assertEqual(build(session)["events"]["segments"], [])


class DegenerateInputTests(unittest.TestCase):
    def test_a_session_with_no_laps_says_so_instead_of_pretending(self):
        session = FakeRace()
        session.laps = session.laps.iloc[0:0]
        trace = build(session)
        self.assertFalse(trace["available"])
        self.assertEqual(trace["drivers"], [])
        self.assertTrue(trace["reason"])

    def test_a_lap_without_a_cumulative_time_has_no_gap_invented_for_it(self):
        session = FakeRace()
        session.laps.loc[session.laps["Driver"].eq("RUS")
                         & session.laps["LapNumber"].eq(4.0), "Time"] = pd.NaT
        rus = next(r for r in build(session)["drivers"] if r["driver"] == "RUS")
        fourth = next(r for r in rus["laps"] if r["lap"] == 4)
        self.assertIsNone(fourth["elapsed"])
        self.assertIsNone(fourth["gapToLeader"])
        self.assertIsNone(fourth["lapsDown"])

    def test_missing_tyre_data_stays_missing(self):
        session = FakeRace()
        session.laps.loc[:, "Compound"] = None
        session.laps.loc[:, "TyreLife"] = float("nan")
        trace = build(session)
        for item in trace["drivers"]:
            for row in item["laps"]:
                self.assertIsNone(row["compound"])
                self.assertIsNone(row["tyreLife"])


if __name__ == "__main__":
    unittest.main()
