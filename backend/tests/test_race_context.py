"""Race-control context is a LAP-level fact and must stay one.

FastF1 publishes ``Laps.TrackStatus`` as a string of status digits seen during
a lap, with no time or distance offset. These tests pin the two things that
follow: the flags are read per lap and per driver, and nothing anywhere invents
a position along the lap for them.
"""

from __future__ import annotations

import sys
import unittest
from pathlib import Path

import pandas as pd

BACKEND = Path(__file__).resolve().parents[1]
if str(BACKEND) not in sys.path:
    sys.path.insert(0, str(BACKEND))

from metrics import race_context  # noqa: E402


def lap(track_status=None, *, pit_in=None, pit_out=None, driver="ALO", number=28):
    return pd.Series({
        "Driver": driver,
        "LapNumber": number,
        "TrackStatus": track_status,
        "PitInTime": pit_in,
        "PitOutTime": pit_out,
    })


class RaceContextTests(unittest.TestCase):
    def test_only_races_and_sprints_have_race_control_context(self):
        for code in ("Q", "FP1", "FP2", "FP3", "SQ"):
            with self.subTest(code=code):
                self.assertIsNone(race_context(lap("4"), code))
        self.assertIsNotNone(race_context(lap("1"), "R"))
        self.assertIsNotNone(race_context(lap("1"), "S"))

    def test_green_lap_declares_nothing(self):
        context = race_context(lap("1"), "R")
        self.assertTrue(context["green"])
        for flag in ("sc", "vsc", "red", "yellow", "pitIn", "pitOut"):
            self.assertFalse(context[flag], flag)

    def test_safety_car_lap(self):
        context = race_context(lap("4"), "R")
        self.assertTrue(context["sc"])
        self.assertFalse(context["vsc"])
        self.assertFalse(context["green"])

    def test_virtual_safety_car_covers_deployed_and_ending(self):
        self.assertTrue(race_context(lap("6"), "R")["vsc"])
        self.assertTrue(race_context(lap("7"), "R")["vsc"])
        self.assertFalse(race_context(lap("6"), "R")["sc"])

    def test_red_flag_and_yellow(self):
        self.assertTrue(race_context(lap("5"), "R")["red"])
        self.assertTrue(race_context(lap("2"), "R")["yellow"])

    def test_a_lap_can_carry_several_statuses(self):
        # "146" is a lap that went green, then SC, then VSC. All three are true
        # of the lap; none of them is placed anywhere within it.
        context = race_context(lap("146"), "R")
        self.assertTrue(context["sc"])
        self.assertTrue(context["vsc"])
        self.assertFalse(context["green"])
        self.assertEqual(context["trackStatus"], "146")

    def test_pit_in_and_out_are_distinguished(self):
        entering = race_context(lap("1", pit_in=pd.Timedelta(seconds=4210)), "R")
        self.assertTrue(entering["pitIn"])
        self.assertFalse(entering["pitOut"])

        leaving = race_context(lap("1", pit_out=pd.Timedelta(seconds=4235)), "R")
        self.assertTrue(leaving["pitOut"])
        self.assertFalse(leaving["pitIn"])

    def test_missing_pit_timestamps_are_not_pit_laps(self):
        for value in (None, pd.NaT, float("nan")):
            with self.subTest(value=repr(value)):
                context = race_context(lap("1", pit_in=value, pit_out=value), "R")
                self.assertFalse(context["pitIn"])
                self.assertFalse(context["pitOut"])

    def test_absent_track_status_is_reported_as_absent_not_as_green_evidence(self):
        context = race_context(lap(None), "R")
        self.assertIsNone(context["trackStatus"])
        self.assertFalse(context["sc"])
        self.assertFalse(context["vsc"])

    def test_granularity_is_lap_and_no_distance_is_ever_produced(self):
        """The decisive guarantee: no field here can be read as a position."""
        for status in ("1", "4", "6", "5", "246"):
            with self.subTest(status=status):
                context = race_context(
                    lap(status, pit_in=pd.Timedelta(seconds=1), pit_out=pd.Timedelta(seconds=2)), "R")
                self.assertEqual(context["granularity"], "lap")
                for key in context:
                    self.assertNotIn("distance", key.lower())
                    self.assertNotIn("metre", key.lower())
                    self.assertNotIn("meter", key.lower())

    def test_provenance_is_stated(self):
        context = race_context(lap("4"), "R")
        self.assertIn("TrackStatus", context["source"])
        self.assertIn("PitInTime", context["source"])

    def test_context_is_per_driver_not_shared_across_the_field(self):
        """A safety car for one car's lap is not a fact about another's."""
        under_sc = race_context(lap("4", driver="ALO"), "R")
        green = race_context(lap("1", driver="NOR"), "R")
        self.assertTrue(under_sc["sc"])
        self.assertFalse(green["sc"])


if __name__ == "__main__":
    unittest.main()
