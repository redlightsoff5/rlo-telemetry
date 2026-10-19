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


if __name__ == "__main__":
    unittest.main()
