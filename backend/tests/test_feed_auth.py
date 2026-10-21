"""When F1's timing CDN wants an account, say so — and never let a session that
is merely missing weather take the whole overview down.

Both came from one outage: every session not already in the disk cache stopped
loading (the CDN answers 401 to anonymous requests), and the app told the user
to wait a moment and press the button again, which could never work.
"""

from __future__ import annotations

import sys
import types
import unittest
from pathlib import Path
from unittest import mock

import pandas as pd

BACKEND = Path(__file__).resolve().parents[1]
if str(BACKEND) not in sys.path:
    sys.path.insert(0, str(BACKEND))

import core  # noqa: E402


def _response(status):
    return types.SimpleNamespace(status_code=status)


class FeedAuthTests(unittest.TestCase):
    def setUp(self):
        core._feed_auth.clear()

    def test_401_from_the_season_index_means_an_account_is_required(self):
        with mock.patch("requests.get", return_value=_response(401)) as get:
            self.assertTrue(core.feed_auth_required(2025))
        self.assertIn("/static/2025/Index.json", get.call_args.args[0])

    def test_a_reachable_index_is_not_an_auth_problem(self):
        with mock.patch("requests.get", return_value=_response(200)):
            self.assertFalse(core.feed_auth_required(2025))

    def test_a_blocked_network_is_not_reported_as_an_auth_problem(self):
        with mock.patch("requests.get", side_effect=OSError("offline")):
            self.assertFalse(core.feed_auth_required(2025))

    def test_the_answer_is_cached_per_season(self):
        with mock.patch("requests.get", return_value=_response(401)) as get:
            core.feed_auth_required(2025)
            core.feed_auth_required(2025)
            core.feed_auth_required(2024)
        self.assertEqual(get.call_count, 2)


class UnavailableMessageTests(unittest.TestCase):
    def setUp(self):
        core._feed_auth.clear()

    def _message(self, auth_required):
        session = types.SimpleNamespace(date=pd.Timestamp("2025-10-19 19:00"))
        from flask import Flask

        with Flask(__name__).app_context(), mock.patch.object(
                core, "feed_auth_required", return_value=auth_required):
            response, status = core.laps_unavailable_error(session)
            return response.get_json()["error"], status

    def test_a_past_session_behind_an_account_wall_says_so(self):
        message, status = self._message(True)
        self.assertEqual(status, 503)
        self.assertEqual(message, core.FEED_AUTH_MSG)
        self.assertNotIn("wait a moment", message)

    def test_a_past_session_without_an_account_wall_keeps_the_retry_advice(self):
        message, _ = self._message(False)
        self.assertEqual(message, core.CDN_OR_CONNECTION_MSG)


if __name__ == "__main__":
    unittest.main()
