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


if __name__ == "__main__":
    unittest.main()
