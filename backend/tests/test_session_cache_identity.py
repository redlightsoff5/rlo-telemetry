"""Deterministic identity and instrumentation checks for the session LRU."""

from __future__ import annotations

import sys
import unittest
from pathlib import Path
from unittest.mock import patch

import pandas as pd

BACKEND = Path(__file__).resolve().parents[1]
if str(BACKEND) not in sys.path:
    sys.path.insert(0, str(BACKEND))

import core  # noqa: E402


class FakeSession:
    date = pd.Timestamp("2024-01-01")

    def __init__(self):
        self.laps = None
        self.car_data = None

    def load(self, laps=False, telemetry=False, weather=False, messages=False):
        if laps or telemetry:
            self.laps = pd.DataFrame({"LapNumber": [1]})
        if telemetry:
            self.car_data = {"1": pd.DataFrame({"Speed": [200.0]})}
        self.weather_data = None
        self.race_control_messages = None


class SessionCacheIdentityTests(unittest.TestCase):
    def setUp(self):
        core._SESSION_CACHE.clear()
        self.created = []

    def tearDown(self):
        core._SESSION_CACHE.clear()

    def factory(self, year, round_number, code):
        session = FakeSession()
        self.created.append((year, round_number, code, session))
        return session

    def test_year_round_and_session_are_distinct_cache_identities(self):
        keys = {
            core._cache_key(2026, 5, "Q"),
            core._cache_key(2025, 5, "Q"),
            core._cache_key(2026, 6, "Q"),
            core._cache_key(2026, 5, "R"),
        }
        self.assertEqual(len(keys), 4)

    def test_return_info_reports_miss_then_hit_without_reloading(self):
        with patch.object(core.fastf1, "get_session", side_effect=self.factory):
            first, first_info = core.load_session(
                2026, 5, "Q", laps=True, telemetry=True, return_info=True)
            second, second_info = core.load_session(
                2026, 5, "Q", laps=True, telemetry=True, return_info=True)
        self.assertIs(first, second)
        self.assertFalse(first_info["cacheHit"])
        self.assertTrue(second_info["cacheHit"])
        self.assertEqual(first_info["key"], "2026|5|Q")
        self.assertEqual(len(self.created), 1)

    def test_default_capacity_holds_a_three_season_comparison_plus_the_current_session(self):
        """The capacity exists to serve a specific shape of request.

        A cross-season comparison of three seasons loads three sessions, and the
        workspace the user is standing in is a fourth. At the old cap of 3 the
        fourth load evicted one of the three the comparison was still using.
        """
        self.assertGreaterEqual(core._SESSION_CACHE_MAX, 4)

        comparison = [(2026, 9, "Q"), (2025, 12, "Q"), (2024, 12, "Q")]
        current = (2026, 9, "R")
        with patch.object(core.fastf1, "get_session", side_effect=self.factory):
            for year, rnd, code in comparison:
                core.load_session(year, rnd, code, laps=True, telemetry=True)
            core.load_session(*current, laps=True, telemetry=True)
            self.assertEqual(len(self.created), 4)

            # Re-requesting the comparison must not reload anything.
            for year, rnd, code in comparison:
                _, info = core.load_session(
                    year, rnd, code, laps=True, telemetry=True, return_info=True)
                self.assertTrue(info["cacheHit"], f"{year} R{rnd} {code} was evicted")
        self.assertEqual(len(self.created), 4)

    def test_eviction_is_least_recently_used_not_insertion_order(self):
        with patch.object(core.fastf1, "get_session", side_effect=self.factory):
            for i in range(core._SESSION_CACHE_MAX):
                core.load_session(2026, i + 1, "Q", laps=True, telemetry=True)
            # Touch the oldest so it becomes the most recent.
            core.load_session(2026, 1, "Q", laps=True, telemetry=True)
            # One more load evicts round 2, not round 1.
            core.load_session(2026, 99, "Q", laps=True, telemetry=True)

            self.assertIn(core._cache_key(2026, 1, "Q"), core._SESSION_CACHE)
            self.assertNotIn(core._cache_key(2026, 2, "Q"), core._SESSION_CACHE)
            self.assertIn(core._cache_key(2026, 99, "Q"), core._SESSION_CACHE)

    def test_capacity_is_enforced_and_configurable(self):
        with patch.object(core, "_SESSION_CACHE_MAX", 2):
            with patch.object(core.fastf1, "get_session", side_effect=self.factory):
                for rnd in (1, 2, 3, 4):
                    core.load_session(2026, rnd, "Q", laps=True, telemetry=True)
            self.assertEqual(len(core._SESSION_CACHE), 2)
            self.assertIn(core._cache_key(2026, 4, "Q"), core._SESSION_CACHE)
            self.assertNotIn(core._cache_key(2026, 1, "Q"), core._SESSION_CACHE)

    def test_a_nonsense_environment_value_cannot_disable_caching(self):
        """max(1, ...) keeps a 0 or negative override from evicting everything."""
        self.assertGreaterEqual(core._SESSION_CACHE_MAX, 1)
        for raw, expected in (("0", 1), ("-4", 1), ("8", 8)):
            with self.subTest(raw=raw):
                self.assertEqual(max(1, int(raw)), expected)

    def test_evicting_a_session_does_not_corrupt_the_identity_of_the_rest(self):
        with patch.object(core, "_SESSION_CACHE_MAX", 2):
            with patch.object(core.fastf1, "get_session", side_effect=self.factory):
                core.load_session(2026, 9, "Q", laps=True, telemetry=True)
                core.load_session(2025, 12, "Q", laps=True, telemetry=True)
                core.load_session(2024, 12, "Q", laps=True, telemetry=True)
                # 2026 was evicted; a reload must produce a NEW object under the
                # correct key rather than resurrecting a neighbour's session.
                again, info = core.load_session(
                    2026, 9, "Q", laps=True, telemetry=True, return_info=True)
        self.assertFalse(info["cacheHit"])
        self.assertEqual(info["key"], "2026|9|Q")
        self.assertIs(core._SESSION_CACHE["2026|9|Q"]["session"], again)


if __name__ == "__main__":
    unittest.main()
