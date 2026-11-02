"""FastF1 allows a process 500 requests an hour; the public site ran out of them.

Every session the app had not stored made FastF1 send about a dozen requests to
F1's timing server, which now refuses anonymous callers, and each refusal counted.
Once an hour's worth had gone out, FastF1 refused to load anything at all, cached
sessions included, until traffic stopped for an hour. These pin the three things
that keep the budget for requests that can succeed.
"""

from __future__ import annotations

import sys
import tempfile
import types
import unittest
from pathlib import Path
from unittest import mock

BACKEND = Path(__file__).resolve().parents[1]
if str(BACKEND) not in sys.path:
    sys.path.insert(0, str(BACKEND))

import core  # noqa: E402

ALL = {"laps": True, "telemetry": True, "weather": True, "messages": True}
PATH = "/static/2025/2025-10-19_United_States_Grand_Prix/2025-10-19_Race/"


class NativeLayerTests(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp())
        patcher = mock.patch.object(core, "CACHE_DIR", self.tmp)
        patcher.start()
        self.addCleanup(patcher.stop)
        self.session = types.SimpleNamespace(api_path=PATH)

    def store(self, *files):
        folder = self.tmp / PATH.strip("/").removeprefix("static/")
        folder.mkdir(parents=True, exist_ok=True)
        for name in files:
            (folder / name).write_bytes(b"x")

    def layers(self, *, signed_in=False, auth_required=True):
        with mock.patch.object(core, "f1_signed_in", return_value=signed_in), \
                mock.patch.object(core, "feed_auth_required", return_value=auth_required):
            return core.native_layers(self.session, 2025, dict(ALL))

    def test_nothing_stored_and_nobody_signed_in_asks_fastf1_for_nothing(self):
        self.assertEqual(self.layers(), {k: False for k in ALL})

    def test_layers_already_on_disk_still_load_from_disk(self):
        self.store("_extended_timing_data.ff1pkl", "timing_app_data.ff1pkl")
        self.assertEqual(self.layers(), {"laps": True, "telemetry": False,
                                         "weather": False, "messages": False})

    def test_a_signed_in_machine_asks_for_everything(self):
        self.assertEqual(self.layers(signed_in=True), ALL)

    def test_a_feed_that_answers_anonymously_is_asked_for_everything(self):
        self.assertEqual(self.layers(auth_required=False), ALL)

    def test_a_layer_not_requested_stays_off(self):
        self.store("car_data.ff1pkl", "position_data.ff1pkl")
        with mock.patch.object(core, "f1_signed_in", return_value=False), \
                mock.patch.object(core, "feed_auth_required", return_value=True):
            out = core.native_layers(self.session, 2025, {"laps": False, "telemetry": False,
                                                          "weather": False, "messages": False})
        self.assertFalse(any(out.values()))


class RateLimitMessageTests(unittest.TestCase):
    def test_fastf1s_hourly_cap_is_explained_in_words_a_user_can_act_on(self):
        import fastf1.req as req

        infos = [lim._info for lims in req._SessionWithRateLimiting._RATE_LIMITS.values()
                 for lim in lims if hasattr(lim, "_info")]
        self.assertTrue(infos)
        for info in infos:
            self.assertTrue(info.startswith(core.RATE_LIMIT_MSG), info)


class ErgastRetryTests(unittest.TestCase):
    def test_the_hourly_cap_is_not_retried(self):
        import fastf1.exceptions

        import app

        calls = []

        def capped():
            calls.append(1)
            raise fastf1.exceptions.RateLimitExceededError("cap")

        with mock.patch("time.sleep"), self.assertRaises(fastf1.exceptions.RateLimitExceededError):
            app._ergast_call(capped)
        self.assertEqual(len(calls), 1)


if __name__ == "__main__":
    unittest.main()
