"""A season must never be silently shorter than the standings say it is.

A round whose Ergast request failed used to be skipped. The overview then lacked
the winners of the missing rounds (three Grands Prix in 2026) while the standings
table still credited them, and the championship calculator cached the short count.
"""

from __future__ import annotations

import sys
import unittest
from pathlib import Path
from unittest import mock

BACKEND = Path(__file__).resolve().parents[1]
if str(BACKEND) not in sys.path:
    sys.path.insert(0, str(BACKEND))

import pandas as pd  # noqa: E402

import app  # noqa: E402


class ErgastCallTests(unittest.TestCase):
    def test_a_transient_failure_is_retried(self):
        calls = {"n": 0}

        def flaky():
            calls["n"] += 1
            if calls["n"] < 3:
                raise RuntimeError("429")
            return "ok"

        with mock.patch("time.sleep"):
            self.assertEqual(app._ergast_call(flaky), "ok")
        self.assertEqual(calls["n"], 3)

    def test_a_persistent_failure_raises_instead_of_dropping_the_round(self):
        def down():
            raise RuntimeError("503")

        with mock.patch("time.sleep"), self.assertRaises(RuntimeError):
            app._ergast_call(down, attempts=2)


class Page:
    """An Ergast page: races, and how to get the next one."""

    def __init__(self, races, after=None):
        self.description = pd.DataFrame([{"round": r, "raceName": f"GP {r}", "country": "X"} for r, _ in races])
        self.content = [pd.DataFrame({"driverCode": codes}) for _, codes in races]
        self.after = after
        self.is_complete = False        # as FastF1 says of every page of several
        self.total_results = sum(len(codes) for _, codes in races) + (after.total_results if after else 0)

    def get_next_result_page(self):
        if self.after is None:
            raise ValueError("No more data after this response.")
        self.after.total_results = self.total_results
        return self.after


def rounds(*numbers):
    return {n: ({"raceName": f"GP {n}"}, pd.DataFrame({"driverCode": ["A"], "points": [1.0]})) for n in numbers}


class SeasonResultsTests(unittest.TestCase):
    def setUp(self):
        app._season_results.clear()
        dates = [pd.Timestamp("2026-03-01"), pd.Timestamp("2026-04-01"), pd.Timestamp.now() + pd.Timedelta(days=30)]
        frame = pd.DataFrame({"RoundNumber": [1, 2, 3], "EventDate": dates,
                              "EventFormat": ["conventional", "sprint_qualifying", "conventional"]})
        patch = mock.patch.object(app, "season_schedule", return_value=frame)
        patch.start()
        self.addCleanup(patch.stop)
        self.addCleanup(app._season_results.clear)

    def test_a_race_split_between_two_pages_is_joined(self):
        rounds = app._by_round(lambda: Page([(1, ["A", "B"]), (2, ["A"])], Page([(2, ["B", "C"])])))
        self.assertEqual(sorted(rounds), [1, 2])
        self.assertEqual(list(rounds[2][1]["driverCode"]), ["A", "B", "C"])

    def test_a_stale_answer_without_a_round_already_run_is_asked_for_again(self):
        with mock.patch.object(app, "_by_round", side_effect=[rounds(1), rounds(1, 2)]) as read:
            self.assertEqual(sorted(app._season_table(2026, "get_race_results")), [1, 2])
        self.assertEqual(read.call_count, 2)

    def test_a_season_that_stays_short_is_an_error_not_a_shorter_season(self):
        with mock.patch.object(app, "_by_round", return_value=rounds(1)):
            with self.assertRaisesRegex(RuntimeError, r"round 2\."):
                app._season_table(2026, "get_race_results")

    def test_only_sprint_weekends_are_expected_to_have_a_sprint(self):
        self.assertEqual(app._rounds_missing(2026, {}, sprint=True), [2])

    def test_sprint_points_join_their_race_and_the_season_is_read_once(self):
        with mock.patch.object(app, "_by_round", side_effect=[rounds(2), rounds(1, 2)]) as read:
            races = app._season_race_results(2026)
            app._season_race_results(2026)
        self.assertEqual([(r[0], r[4]) for r in races], [(1, {}), (2, {"A": 1.0})])
        self.assertEqual(read.call_count, 2, "sprints once, races once")


if __name__ == "__main__":
    unittest.main()
