"""When the OpenF1 fallback is asked, and what it does when it cannot help."""

from __future__ import annotations

import sys
import types
import unittest
from pathlib import Path
from unittest import mock

BACKEND = Path(__file__).resolve().parents[1]
if str(BACKEND) not in sys.path:
    sys.path.insert(0, str(BACKEND))

import core  # noqa: E402
import openf1_build  # noqa: E402


def _session(year=2025, name="Race"):
    return types.SimpleNamespace(
        name=name, event=types.SimpleNamespace(year=year, RoundNumber=19),
        laps=None, car_data=None, weather_data=None, race_control_messages=None)


NONE_LOADED = {"laps": False, "telemetry": False, "weather": False, "messages": False}


class BackfillTests(unittest.TestCase):
    def setUp(self):
        core._openf1_failures.clear()

    def test_nothing_missing_means_nothing_asked(self):
        with mock.patch.object(openf1_build, "fill_session") as fill:
            out = core._backfill_from_openf1(
                _session(), {"laps": True, "telemetry": False, "weather": False, "messages": False},
                {"laps": True, "telemetry": False, "weather": False, "messages": False})
        fill.assert_not_called()
        self.assertTrue(out["laps"])

    def test_only_the_missing_layers_are_requested(self):
        with mock.patch.object(openf1_build, "fill_session", return_value={}) as fill:
            core._backfill_from_openf1(
                _session(), {"laps": True, "telemetry": False, "weather": True, "messages": False},
                {"laps": True, "telemetry": False, "weather": False, "messages": False})
        self.assertEqual(fill.call_args.kwargs, {"laps": False, "telemetry": False,
                                                 "weather": True, "messages": False})

    def test_seasons_before_2023_are_left_alone(self):
        with mock.patch.object(openf1_build, "fill_session") as fill:
            out = core._backfill_from_openf1(
                _session(year=2022), {"laps": True, "telemetry": False, "weather": False, "messages": False},
                dict(NONE_LOADED))
        fill.assert_not_called()
        self.assertFalse(out["laps"])

    def test_a_failure_leaves_the_session_alone_and_is_not_retried_at_once(self):
        wanted = {"laps": True, "telemetry": False, "weather": False, "messages": False}
        with mock.patch.object(openf1_build, "fill_session", side_effect=RuntimeError("down")) as fill:
            first = core._backfill_from_openf1(_session(), wanted, dict(NONE_LOADED))
            second = core._backfill_from_openf1(_session(), wanted, dict(NONE_LOADED))
        self.assertFalse(first["laps"])
        self.assertFalse(second["laps"])
        self.assertEqual(fill.call_count, 1)

    def test_it_can_be_switched_off(self):
        import openf1_source

        with mock.patch.object(openf1_source, "ENABLED", False), \
                mock.patch.object(openf1_build, "fill_session") as fill:
            core._backfill_from_openf1(
                _session(), {"laps": True, "telemetry": False, "weather": False, "messages": False},
                dict(NONE_LOADED))
        fill.assert_not_called()


if __name__ == "__main__":
    unittest.main()
