"""The shared energy calibration: built once, waited on, never duplicated.

Profiled on 2026 Silverstone qualifying: the calibration costs 29.0 s and the
per-lap solve it feeds costs 0.27 s. So the whole of the Energy tab's cold wait
is one step that does not depend on which lap was selected — which makes two
things worth guaranteeing, and both used to be untrue.

The server is threaded and three endpoints reach the context, so a plain
check-then-build let concurrent misses each run their own full calibration.
"""

from __future__ import annotations

import sys
import threading
import time
import unittest
from pathlib import Path
from unittest.mock import patch

BACKEND = Path(__file__).resolve().parents[1]
if str(BACKEND) not in sys.path:
    sys.path.insert(0, str(BACKEND))

import api_v2  # noqa: E402


class FakeSession:
    laps = None


def ctx_for(year=2026, rnd=9, code="Q"):
    return {"session": FakeSession(), "year": year, "round": rnd, "code": code,
            "meta": {"event": "British Grand Prix"}}


class SharedCalibration(unittest.TestCase):
    def setUp(self):
        api_v2._ENERGY_CTX.clear()
        api_v2._ENERGY_CTX_BUILDING.clear()

    tearDown = setUp

    def test_it_is_built_once_and_reused(self):
        calls = []

        def build(*a, **k):
            calls.append(1)
            return object()

        with patch.object(api_v2, "prepare_session", build):
            first = api_v2._energy_context(ctx_for())
            second = api_v2._energy_context(ctx_for())
        self.assertIs(first, second)
        self.assertEqual(len(calls), 1)

    def test_a_different_session_is_a_different_calibration(self):
        with patch.object(api_v2, "prepare_session", lambda *a, **k: object()):
            q = api_v2._energy_context(ctx_for(code="Q"))
            r = api_v2._energy_context(ctx_for(code="R"))
        self.assertIsNot(q, r)

    def test_concurrent_callers_share_one_build(self):
        """The defect this replaces: two threads arriving together each ran a
        full 29 s calibration, competing for the same CPU."""
        calls = []
        started = threading.Event()

        def slow_build(*a, **k):
            calls.append(1)
            started.set()
            time.sleep(0.4)
            return object()

        results = {}

        def go(name):
            with patch.object(api_v2, "prepare_session", slow_build):
                results[name] = api_v2._energy_context(ctx_for())

        with patch.object(api_v2, "prepare_session", slow_build):
            a = threading.Thread(target=go, args=("a",))
            a.start()
            started.wait(timeout=2)
            b = threading.Thread(target=go, args=("b",))
            b.start()
            a.join(timeout=5)
            b.join(timeout=5)

        self.assertEqual(len(calls), 1, "one calibration, not two")
        self.assertIs(results["a"], results["b"], "and both callers get it")

    def test_a_failed_build_does_not_strand_the_waiters(self):
        """A waiter blocked on an Event that never fires is worse than a slow
        request: it is a request that never returns."""
        state = {"n": 0}

        def flaky(*a, **k):
            state["n"] += 1
            if state["n"] == 1:
                time.sleep(0.2)
                raise RuntimeError("calibration failed")
            return object()

        errors = []
        out = {}

        def go(name):
            try:
                out[name] = api_v2._energy_context(ctx_for())
            except Exception as exc:  # noqa: BLE001
                errors.append((name, type(exc).__name__))

        with patch.object(api_v2, "prepare_session", flaky):
            a = threading.Thread(target=go, args=("a",))
            a.start()
            time.sleep(0.05)
            b = threading.Thread(target=go, args=("b",))
            b.start()
            a.join(timeout=5)
            b.join(timeout=5)
            self.assertFalse(a.is_alive(), "the failing builder returned")
            self.assertFalse(b.is_alive(), "and the waiter was not stranded")

        # The builder raises; the waiter finds no cache entry and builds it
        # itself rather than inheriting the failure.
        self.assertEqual([n for n, _ in errors], ["a"])
        self.assertIn("b", out)

    def test_the_in_flight_marker_is_always_cleared(self):
        def boom(*a, **k):
            raise RuntimeError("no")

        with patch.object(api_v2, "prepare_session", boom):
            with self.assertRaises(RuntimeError):
                api_v2._energy_context(ctx_for())
        self.assertEqual(api_v2._ENERGY_CTX_BUILDING, {},
                         "a raised build leaves nothing behind to block the next one")

    def test_the_state_probe_starts_nothing(self):
        self.assertEqual(api_v2._energy_context_state(ctx_for()), "cold")
        with patch.object(api_v2, "prepare_session", lambda *a, **k: object()):
            api_v2._energy_context(ctx_for())
        self.assertEqual(api_v2._energy_context_state(ctx_for()), "ready")

    def test_the_key_covers_every_input_that_changes_the_calibration(self):
        """Caching the wrong thing would be worse than not caching: a model or
        regulation change must not be served a stale calibration."""
        key = api_v2._energy_context_key(ctx_for())
        self.assertEqual(key[:3], (2026, 9, "Q"))
        self.assertIn(api_v2.ENERGY_MODEL_VERSION, key)
        self.assertIn(api_v2.REGULATION_VERSION, key)


class PrefetchEndpoint(unittest.TestCase):
    def test_it_exists_and_never_blocks(self):
        src = (BACKEND / "api_v2.py").read_text(encoding="utf8")
        block = src.split('@bp.route("/energy/prepare")')[1].split("@bp.route")[0]
        self.assertIn("threading.Thread(", block)
        self.assertIn("daemon=True", block)
        self.assertIn('_prepare(telemetry=False)', block,
                      "the request itself must not load telemetry to answer")
        self.assertIn('"status": "building"', block)

    def test_it_does_not_start_a_second_build(self):
        src = (BACKEND / "api_v2.py").read_text(encoding="utf8")
        block = src.split('@bp.route("/energy/prepare")')[1].split("@bp.route")[0]
        self.assertIn('state = _energy_context_state(ctx)', block)
        self.assertIn('if state != "cold":', block)

    def test_the_session_load_starts_it_and_waits_for_nothing(self):
        """On the SESSION load, not on one view's render: a deep link opens
        whichever section the URL names, and arriving straight at Telemetry has
        to warm the calibration too."""
        js = (BACKEND.parent / "frontend" / "js" / "main.js").read_text(encoding="utf8")
        self.assertIn("warmEnergy();", js)
        self.assertIn("api.energyPrepare(state.base).catch(", js)
        self.assertNotIn("await api.energyPrepare", js)
        self.assertIn('if (!currentSections().includes("energy")) return;', js,
                      "and not for seasons the energy model does not cover")
        # It must start before navigation, so a deep-linked Energy tab attaches
        # to the same run rather than racing it.
        self.assertLess(js.index("warmEnergy();"),
                        js.index("await navigate(sectionToOpen(preferredSection)"))


if __name__ == "__main__":
    unittest.main()
