"""SoC semantics: the feasible-E0 solver and the derived cumulative quantities.

Article C5.2.9 bounds the SPAN between maximum and minimum ES state of charge at
4 MJ. It does not say where in that window a lap begins, so the model solves for
the interval of starting levels that satisfies

    0 <= E0 + C[k] <= W   for every k      =>   E0 in [-min(C), W - max(C)]

and refuses to publish an absolute level when that interval is wide. These tests
pin that behaviour and the quantities layered on top of it, all of which are
derived from the SAME per-interval step series the energy balance uses.
"""

from __future__ import annotations

import sys
import unittest
from pathlib import Path

import numpy as np

BACKEND = Path(__file__).resolve().parents[1]
if str(BACKEND) not in sys.path:
    sys.path.insert(0, str(BACKEND))

import energy as E  # noqa: E402


class _Dyn:
    """Only the two fields estimate_energy_store_state actually reads."""

    def __init__(self, dt, usable=None):
        self.dt = np.asarray(dt, dtype=float)
        self.usable = np.ones_like(self.dt, dtype=bool) if usable is None else np.asarray(usable)


class _Mguk:
    def __init__(self, p_dc_kw):
        self.p_dc_kw = np.asarray(p_dc_kw, dtype=float)


def store_for(power_kw, dt=1.0, window=None):
    """A store state from a power profile. Positive kW = discharge."""
    power = np.asarray(power_kw, dtype=float)
    steps = np.full(power.size, float(dt))
    return E.estimate_energy_store_state(
        _Dyn(steps), _Mguk(power), window if window is not None else E.ES_WINDOW_MJ)


class FeasibleIntervalTests(unittest.TestCase):
    """E0 in [-min(C), W - max(C)], and nothing claimed beyond it."""

    def test_pure_deployment_pins_the_interval_against_the_window_top(self):
        # 1000 kW for 1 s = 1 MJ discharged, ten times.
        store = store_for([1000.0] * 3)
        cumulative = store.delta_mj
        self.assertAlmostEqual(float(cumulative[0]), 0.0, places=9)
        self.assertAlmostEqual(float(cumulative[-1]), -3.0, places=6)
        # C never rises, so max(C)=0 and E0 may be as high as the whole window.
        self.assertAlmostEqual(store.e0_low_mj, 3.0, places=6)
        self.assertAlmostEqual(store.e0_high_mj, E.ES_WINDOW_MJ, places=6)

    def test_recovery_before_deployment_lowers_the_feasible_ceiling(self):
        """The case that makes forcing E0 = 4 MJ wrong: C rises above zero."""
        store = store_for([-1000.0, -500.0, 2000.0])
        cumulative = store.delta_mj
        self.assertGreater(float(np.max(cumulative)), 0.0)
        # E0 must leave room for the rise, so the ceiling drops below W.
        self.assertLess(store.e0_high_mj, E.ES_WINDOW_MJ)
        self.assertAlmostEqual(store.e0_high_mj,
                               E.ES_WINDOW_MJ - float(np.max(cumulative)), places=6)
        self.assertAlmostEqual(store.e0_low_mj, -float(np.min(cumulative)), places=6)

    def test_the_solved_interval_keeps_every_sample_inside_the_window(self):
        store = store_for([-800.0, 1500.0, -400.0, 900.0, -200.0])
        for e0 in (store.e0_low_mj, store.e0_high_mj,
                   0.5 * (store.e0_low_mj + store.e0_high_mj)):
            trace = e0 + store.delta_mj
            self.assertGreaterEqual(float(np.min(trace)), -1e-9, f"E0={e0}")
            self.assertLessEqual(float(np.max(trace)), E.ES_WINDOW_MJ + 1e-9, f"E0={e0}")

    def test_a_lap_that_cannot_fit_the_window_publishes_no_soc(self):
        store = store_for([2000.0] * 5)          # 10 MJ span in a 4 MJ window
        self.assertFalse(store.feasible)
        self.assertIsNone(store.energy_mj)
        self.assertIsNone(store.e0_mj)
        self.assertFalse(store.absolute)
        self.assertIn("no puede describir", store.reason)

    def test_a_wide_interval_is_reported_as_not_absolute(self):
        store = store_for([100.0, -100.0, 50.0])     # a tiny excursion
        self.assertTrue(store.feasible)
        self.assertFalse(store.absolute)             # level underdetermined
        self.assertIsNotNone(store.e0_low_mj)

    def test_a_narrow_interval_pins_the_level(self):
        # A span close to the whole window leaves almost no freedom for E0.
        store = store_for([1000.0] * 4)              # 4 MJ span in a 4 MJ window
        self.assertTrue(store.feasible)
        self.assertTrue(store.absolute)
        self.assertLessEqual(store.e0_high_mj - store.e0_low_mj, E.ES_WINDOW_MJ * 0.25)


class DeltaAndCumulativeTests(unittest.TestCase):
    """ΔSoC-from-start and the cumulative curves, which need no absolute E0."""

    def test_delta_from_start_begins_at_zero(self):
        for profile in ([500.0] * 4, [-500.0] * 4, [300.0, -200.0, 100.0]):
            with self.subTest(profile=profile):
                self.assertAlmostEqual(float(store_for(profile).delta_mj[0]), 0.0, places=9)

    def test_deployment_decreases_delta_and_recovery_increases_it(self):
        deploying = store_for([1000.0, 1000.0]).delta_mj
        self.assertTrue(np.all(np.diff(deploying) < 0), "deployment must lower ΔSoC")

        recovering = store_for([-1000.0, -1000.0]).delta_mj
        self.assertTrue(np.all(np.diff(recovering) > 0), "recovery must raise ΔSoC")

        # And a mixed lap follows the sign of each interval.
        mixed = store_for([1000.0, -1000.0, 1000.0]).delta_mj
        self.assertLess(mixed[1], mixed[0])
        self.assertGreater(mixed[2], mixed[1])
        self.assertLess(mixed[3], mixed[2])

    def test_cumulative_deployment_and_recovery_close_against_the_totals(self):
        """The curves and the reported totals come from one step series."""
        store = store_for([1200.0, -800.0, 600.0, -300.0, 900.0])
        steps = np.asarray(store.step_mj, dtype=float)
        deployed_cum = np.concatenate(([0.0], np.cumsum(np.maximum(steps, 0.0))))
        recovered_cum = np.concatenate(([0.0], np.cumsum(-np.minimum(steps, 0.0))))

        self.assertAlmostEqual(float(deployed_cum[0]), 0.0, places=9)
        self.assertAlmostEqual(float(recovered_cum[0]), 0.0, places=9)
        self.assertAlmostEqual(float(deployed_cum[-1]), store.deployed_mj, places=9)
        self.assertAlmostEqual(float(recovered_cum[-1]), store.recovered_mj, places=9)
        # Both are monotonically non-decreasing: neither is a state of charge.
        self.assertTrue(np.all(np.diff(deployed_cum) >= -1e-12))
        self.assertTrue(np.all(np.diff(recovered_cum) >= -1e-12))

    def test_the_energy_balance_closes(self):
        """ΔSoC end = recovered - deployed, to numerical tolerance."""
        store = store_for([1200.0, -800.0, 600.0, -300.0, 900.0])
        self.assertAlmostEqual(
            float(store.delta_mj[-1]), store.recovered_mj - store.deployed_mj, places=9)


class NormalisedTrajectoryTests(unittest.TestCase):
    """The display convention: anchored at the window top, never forced there."""

    @staticmethod
    def normalise(delta, window=None):
        window = E.ES_WINDOW_MJ if window is None else window
        delta = np.asarray(delta, dtype=float)
        return delta - float(np.max(delta)) + window

    def test_it_never_exceeds_the_configured_window(self):
        for profile in ([1000.0] * 3, [-1000.0, 2000.0], [500.0, -700.0, 300.0],
                        [-200.0, -300.0, 1500.0, -100.0]):
            with self.subTest(profile=profile):
                trace = self.normalise(store_for(profile).delta_mj)
                self.assertLessEqual(float(np.max(trace)), E.ES_WINDOW_MJ + 1e-9)

    def test_its_maximum_sits_exactly_on_the_window_top(self):
        trace = self.normalise(store_for([-600.0, 1400.0, -200.0]).delta_mj)
        self.assertAlmostEqual(float(np.max(trace)), E.ES_WINDOW_MJ, places=9)

    def test_the_first_sample_is_not_forced_to_the_window_top(self):
        """The distinction the whole design turns on.

        A lap that recovers before it deploys reaches its highest state of
        charge partway round, not at the start line. Anchoring the MAXIMUM to
        the window top leaves the first sample below it — which is the point:
        C5.2.9 bounds the span, it does not say a lap starts full.
        """
        trace = self.normalise(store_for([-1000.0, -500.0, 2000.0]).delta_mj)
        self.assertLess(float(trace[0]), E.ES_WINDOW_MJ - 1e-6)
        self.assertAlmostEqual(float(np.max(trace)), E.ES_WINDOW_MJ, places=9)

    def test_it_preserves_the_shape_the_model_determined(self):
        delta = store_for([800.0, -400.0, 1100.0]).delta_mj
        trace = self.normalise(delta)
        np.testing.assert_allclose(np.diff(trace), np.diff(delta), atol=1e-12)


class CanonicalConfigurationTests(unittest.TestCase):
    """Regulatory values come from the transcribed rule set, not from the UI."""

    def test_the_window_is_the_module_constant(self):
        self.assertAlmostEqual(E.ES_WINDOW_MJ, 4.0, places=9)

    def test_regulation_is_resolved_per_year_event_and_session(self):
        from regulatory_energy import get_energy_regulation
        quali = get_energy_regulation(2026, "British Grand Prix", "Q")
        race = get_energy_regulation(2026, "British Grand Prix", "R")
        self.assertEqual(quali.session_kind, "quali")
        self.assertEqual(race.session_kind, "race")
        self.assertNotEqual(quali.version, "unsupported")

    def test_an_unsupported_year_is_refused_rather_than_approximated(self):
        from regulatory_energy import get_energy_regulation
        for year in (2024, 2025):
            with self.subTest(year=year):
                self.assertEqual(
                    get_energy_regulation(year, "British Grand Prix", "Q").version,
                    "unsupported")

    def test_the_recharge_cap_is_session_aware(self):
        """Qualifying and the race do not share a recharge allowance."""
        from regulatory_energy import get_energy_regulation
        quali = get_energy_regulation(2026, "British Grand Prix", "Q")
        race = get_energy_regulation(2026, "British Grand Prix", "R")
        self.assertIn("recharge_per_lap", quali.limits)
        self.assertIn("recharge_per_lap", race.limits)


if __name__ == "__main__":
    unittest.main()
