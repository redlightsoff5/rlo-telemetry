"""OpenF1 closes to anonymous callers while an F1 session is live, past seasons included.

Seen on the Abu Dhabi weekend: during FP2 every session the app had not stored
failed to load, and the app said either "the session is in the future" (for FP1,
which had run that morning) or "F1 requires an account" — neither was the reason.
"""

from __future__ import annotations

import sys
import tempfile
import time
import types
import unittest
from pathlib import Path
from unittest import mock

import pandas as pd

BACKEND = Path(__file__).resolve().parents[1]
if str(BACKEND) not in sys.path:
    sys.path.insert(0, str(BACKEND))

import core  # noqa: E402
import openf1_build  # noqa: E402
import openf1_source  # noqa: E402

LOCKED_BODY = {"detail": "Live F1 session in progress. Global API access (including past "
                         "sessions) is restricted to authenticated users until the session ends."}


def _response(status, body=None):
    return types.SimpleNamespace(status_code=status, json=lambda: body if body is not None else [])


class _Source(unittest.TestCase):
    def setUp(self):
        openf1_source._locked_at[0] = 0.0
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        for patch in (mock.patch.object(openf1_source, "_cache_dir", return_value=Path(self._tmp.name)),
                      mock.patch.object(openf1_source, "_MIN_INTERVAL", 0.0)):
            patch.start()
            self.addCleanup(patch.stop)
        self.addCleanup(lambda: openf1_source._locked_at.__setitem__(0, 0.0))


class LockTests(_Source):
    def test_a_401_is_the_live_session_lock_and_is_not_retried(self):
        with mock.patch("requests.get", return_value=_response(401, LOCKED_BODY)) as get:
            with self.assertRaises(openf1_source.OpenF1Locked):
                openf1_source._http_get("laps", {"session_key": 1})
        self.assertEqual(get.call_count, 1)
        self.assertTrue(openf1_source.locked())

    def test_while_locked_requests_fail_without_a_trip(self):
        openf1_source._locked_at[0] = time.time()
        with mock.patch("requests.get") as get:
            with self.assertRaises(openf1_source.OpenF1Locked):
                openf1_source._http_get("laps", {"session_key": 1})
        get.assert_not_called()

    def test_the_lock_is_asked_about_again_once_it_has_aged(self):
        openf1_source._locked_at[0] = time.time() - openf1_source._LOCK_RECHECK - 1
        with mock.patch("requests.get", return_value=_response(200, [{"x": 1}])):
            self.assertEqual(openf1_source._http_get("laps", {}), [{"x": 1}])
        self.assertFalse(openf1_source.locked())

    def test_the_lock_is_still_an_unavailable_source(self):
        self.assertTrue(issubclass(openf1_source.OpenF1Locked, openf1_source.OpenF1Unavailable))


class KeptCopyTests(_Source):
    def test_a_session_list_seen_before_still_answers_during_the_lock(self):
        rows = [{"session_key": 9, "date_start": "2026-12-04T09:30:00+00:00"}]
        with mock.patch("requests.get", return_value=_response(200, rows)):
            openf1_source.fetch("sessions", {"year": 2026}, final=False)
        with mock.patch("requests.get", return_value=_response(401, LOCKED_BODY)):
            self.assertEqual(openf1_source.fetch("sessions", {"year": 2026}, final=False), rows)

    def test_the_kept_copy_is_only_a_fallback(self):
        with mock.patch("requests.get", return_value=_response(200, [{"v": 1}])):
            openf1_source.fetch("sessions", {"year": 2026}, final=False)
        with mock.patch("requests.get", return_value=_response(200, [{"v": 2}])) as get:
            self.assertEqual(openf1_source.fetch("sessions", {"year": 2026}, final=False), [{"v": 2}])
        get.assert_called_once()

    def test_nothing_seen_before_still_fails(self):
        with mock.patch("requests.get", return_value=_response(401, LOCKED_BODY)):
            with self.assertRaises(openf1_source.OpenF1Locked):
                openf1_source.fetch("laps", {"session_key": 7}, final=False)

    def test_a_final_answer_replaces_the_provisional_copy(self):
        with mock.patch("requests.get", return_value=_response(200, [{"v": 1}])):
            openf1_source.fetch("laps", {"session_key": 7}, final=False)
        with mock.patch("requests.get", return_value=_response(200, [{"v": 2}])):
            openf1_source.fetch("laps", {"session_key": 7}, final=True)
        files = sorted(p.name for p in Path(self._tmp.name).iterdir())
        self.assertEqual(files, ["laps__session_key=7.json.gz"])
        with mock.patch("requests.get") as get:
            self.assertEqual(openf1_source.fetch("laps", {"session_key": 7}, final=True), [{"v": 2}])
        get.assert_not_called()


def _session(year=2026, name="Practice 1"):
    return types.SimpleNamespace(
        name=name, event=types.SimpleNamespace(year=year, RoundNumber=23),
        laps=None, car_data=None, weather_data=None, race_control_messages=None)


class BackfillTests(unittest.TestCase):
    def setUp(self):
        core._openf1_failures.clear()

    def test_a_lock_is_not_held_against_the_session_once_it_lifts(self):
        wanted = {"laps": True, "telemetry": False, "weather": False, "messages": False}
        none = {k: False for k in wanted}
        with mock.patch.object(openf1_build, "fill_session",
                               side_effect=openf1_source.OpenF1Locked("live")) as fill:
            core._backfill_from_openf1(_session(), wanted, dict(none))
            core._backfill_from_openf1(_session(), wanted, dict(none))
        self.assertEqual(fill.call_count, 2)


class MessageTests(unittest.TestCase):
    def setUp(self):
        core._feed_auth.clear()

    def tearDown(self):
        openf1_source._locked_at[0] = 0.0

    def _message(self, date, *, locked):
        session = types.SimpleNamespace(date=pd.Timestamp(date))
        openf1_source._locked_at[0] = time.time() if locked else 0.0
        from flask import Flask

        with Flask(__name__).app_context(), \
                mock.patch.object(core, "feed_auth_required", return_value=True), \
                mock.patch.object(core, "live_session_label", return_value="Abu Dhabi Grand Prix · Practice 2"):
            response, status = core.laps_unavailable_error(session)
            return response.get_json()["error"], status

    def test_a_session_that_ran_this_morning_names_the_lock_not_the_clock(self):
        this_morning = pd.Timestamp.now("UTC").tz_localize(None) - pd.Timedelta(hours=3)
        message, status = self._message(this_morning, locked=True)
        self.assertEqual(status, 503)
        self.assertIn("Abu Dhabi Grand Prix · Practice 2 is live right now.", message)
        self.assertNotEqual(message, core.NO_SESSION_DATA_MSG)

    def test_an_older_session_names_the_lock_not_the_account_wall(self):
        message, _ = self._message("2025-12-05 09:30", locked=True)
        self.assertIn("OpenF1", message)
        self.assertNotEqual(message, core.FEED_AUTH_MSG)

    def test_a_session_still_to_come_is_still_just_not_run_yet(self):
        tomorrow = pd.Timestamp.now("UTC").tz_localize(None) + pd.Timedelta(days=1)
        message, _ = self._message(tomorrow, locked=True)
        self.assertEqual(message, core.NO_SESSION_DATA_MSG)

    def test_a_season_openf1_does_not_cover_is_not_blamed_on_it(self):
        message, _ = self._message("2021-12-12 13:00", locked=True)
        self.assertEqual(message, core.FEED_AUTH_MSG)

    def test_without_the_lock_nothing_changes(self):
        message, _ = self._message("2025-12-05 09:30", locked=False)
        self.assertEqual(message, core.FEED_AUTH_MSG)


class LiveSessionLabelTests(unittest.TestCase):
    def _schedule(self):
        return pd.DataFrame([{
            "EventName": "Abu Dhabi Grand Prix",
            "Session1": "Practice 1", "Session1DateUtc": pd.Timestamp("2026-12-04 09:30"),
            "Session2": "Practice 2", "Session2DateUtc": pd.Timestamp("2026-12-04 13:00"),
            "Session3": "Practice 3", "Session3DateUtc": pd.Timestamp("2026-12-05 10:30"),
            "Session4": "Qualifying", "Session4DateUtc": pd.Timestamp("2026-12-05 14:00"),
            "Session5": "Race", "Session5DateUtc": pd.Timestamp("2026-12-06 13:00"),
        }])

    def test_names_the_session_on_track(self):
        with mock.patch("fastf1.get_event_schedule", return_value=self._schedule()):
            self.assertEqual(core.live_session_label(pd.Timestamp("2026-12-04 13:20")),
                             "Abu Dhabi Grand Prix · Practice 2")
            self.assertEqual(core.live_session_label(pd.Timestamp("2026-12-06 15:10")),
                             "Abu Dhabi Grand Prix · Race")

    def test_nothing_on_track_is_none(self):
        with mock.patch("fastf1.get_event_schedule", return_value=self._schedule()):
            self.assertIsNone(core.live_session_label(pd.Timestamp("2026-12-04 12:00")))

    def test_no_schedule_is_none(self):
        with mock.patch("fastf1.get_event_schedule", side_effect=OSError("offline")):
            self.assertIsNone(core.live_session_label(pd.Timestamp("2026-12-04 13:20")))


class SignInPromptTests(unittest.TestCase):
    def test_without_credentials_the_server_never_asks(self):
        original = mock.Mock()
        with mock.patch.dict("os.environ", {}, clear=True):
            with self.assertRaises(core.fastf1.exceptions.F1AuthError):
                core._sign_in_without_asking(original)()
        original.assert_not_called()

    def test_credentials_in_the_environment_still_sign_in(self):
        original = mock.Mock(return_value="token")
        with mock.patch.dict("os.environ", {"F1_USERNAME": "u", "F1_PASSWORD": "p"}):
            self.assertEqual(core._sign_in_without_asking(original)(), "token")

    def test_it_is_installed(self):
        from fastf1.internals.f1account import token_manager

        self.assertTrue(getattr(token_manager._default_auth_func, "_rlo_no_prompt", False))


if __name__ == "__main__":
    unittest.main()
