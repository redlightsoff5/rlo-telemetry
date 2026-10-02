"""The canonical energy regulation configuration (Gate C10).

The point of this module is that every regulatory number has exactly one home
and a citable article, and that the numbers which are NOT public are represented
as not public rather than guessed. These tests pin both halves.
"""

from __future__ import annotations

import sys
import unittest
from pathlib import Path

BACKEND = Path(__file__).resolve().parents[1]
if str(BACKEND) not in sys.path:
    sys.path.insert(0, str(BACKEND))

import regulatory_energy as R  # noqa: E402


class CanonicalValueTests(unittest.TestCase):
    """The universally written limits, from the regulations themselves."""

    def test_es_window_is_four_megajoules_from_c5_2_9(self):
        self.assertAlmostEqual(R.ES_WINDOW_MJ, 4.0, places=9)
        reg = R.get_energy_regulation(2026, "British Grand Prix", "Q")
        window = reg.limit("es_window")
        self.assertAlmostEqual(window.value, 4.0, places=9)
        self.assertEqual(window.article, "C5.2.9")
        self.assertEqual(window.basis, R.REGULATION)
        # It is a SPAN, not a battery capacity, and the note has to say so.
        self.assertIn("NOT the battery capacity", window.note)

    def test_mguk_peak_power_is_350_kw_from_c5_2_7(self):
        self.assertAlmostEqual(R.MAX_ERSK_DC_KW, 350.0, places=9)
        for session in ("Q", "R"):
            with self.subTest(session=session):
                reg = R.get_energy_regulation(2026, "British Grand Prix", session)
                power = reg.limit("mguk_dc_power")
                self.assertAlmostEqual(power.value, 350.0, places=9)
                self.assertEqual(power.article, "C5.2.7")

    def test_recovery_shares_the_same_absolute_ceiling(self):
        reg = R.get_energy_regulation(2026, "British Grand Prix", "Q")
        self.assertAlmostEqual(reg.limit("recovery_power").value, R.MAX_ERSK_DC_KW, places=9)

    def test_the_recharge_envelope_constants_are_named_once(self):
        self.assertAlmostEqual(R.RECHARGE_DEFAULT_MJ, 8.5, places=9)
        self.assertAlmostEqual(R.RECHARGE_CIRCUIT_REDUCED_MJ, 7.0, places=9)
        self.assertAlmostEqual(R.RECHARGE_QUALI_FLOOR_MJ, 4.0, places=9)


class SessionDistinctionTests(unittest.TestCase):
    """Qualifying and the race do not share a recharge rule."""

    def test_qualifying_uses_the_c5_2_10_ii_floor(self):
        reg = R.get_energy_regulation(2026, "British Grand Prix", "Q")
        recharge = reg.limit("recharge_per_lap")
        self.assertEqual(reg.session_kind, "quali")
        self.assertAlmostEqual(recharge.low, R.RECHARGE_QUALI_FLOOR_MJ, places=9)
        self.assertIn("C5.2.10", recharge.article)

    def test_the_race_uses_the_c5_2_10_i_circuit_reduction(self):
        reg = R.get_energy_regulation(2026, "British Grand Prix", "R")
        recharge = reg.limit("recharge_per_lap")
        self.assertEqual(reg.session_kind, "race")
        self.assertAlmostEqual(recharge.low, R.RECHARGE_CIRCUIT_REDUCED_MJ, places=9)

    def test_overtake_exists_only_in_a_race_or_sprint(self):
        self.assertIn("overtake_bonus", R.get_energy_regulation(2026, "X", "R").limits)
        self.assertNotIn("overtake_bonus", R.get_energy_regulation(2026, "X", "Q").limits)


class NotPublishedTests(unittest.TestCase):
    """The applied per-Competition figure is not public and is not invented."""

    def test_the_applied_recharge_value_is_never_a_number(self):
        for session in ("Q", "SQ", "R", "S", "FP1"):
            with self.subTest(session=session):
                recharge = R.get_energy_regulation(2026, "Miami Grand Prix", session) \
                    .limit("recharge_per_lap")
                self.assertIsNone(recharge.value, "the applied value is not public")
                self.assertFalse(recharge.known)
                self.assertEqual(recharge.basis, R.NOT_PUBLISHED)
                self.assertIsNotNone(recharge.low)
                self.assertIsNotNone(recharge.high)

    def test_the_card_states_the_applied_value_as_unconfirmed(self):
        card = R.regulation_card(R.get_energy_regulation(2026, "Miami Grand Prix", "Q"))
        applied = [row for row in card["rows"] if row.get("known") is False]
        self.assertTrue(applied, "the card must carry the unconfirmed applied value")
        self.assertIn("not publicly confirmed", applied[0]["text"])
        self.assertEqual(applied[0]["article"], "B7.2.1(b)")

    def test_the_regulatory_envelope_is_shown_step_by_step(self):
        card = R.regulation_card(R.get_energy_regulation(2026, "Miami Grand Prix", "Q"))
        labels = " ".join(step["label"] for step in card["rechargeEnvelope"])
        texts = " ".join(step["text"] for step in card["rechargeEnvelope"])
        self.assertIn("8.5 MJ", texts)      # the regulation's own default
        self.assertIn("7 MJ", texts)        # C5.2.10(i) circuit reduction
        self.assertIn("4 MJ", texts)        # C5.2.10(ii) qualifying floor
        self.assertIn("Qualifying", labels)


class EventOverrideTests(unittest.TestCase):
    """The override mechanism exists; no unverifiable value is configured."""

    def tearDown(self):
        R.EVENT_ENERGY_OVERRIDES.clear()

    def test_no_event_override_is_configured_by_default(self):
        self.assertEqual(R.EVENT_ENERGY_OVERRIDES, {})
        for event in ("Miami Grand Prix", "Monza", "Spa-Francorchamps", "British Grand Prix"):
            with self.subTest(event=event):
                self.assertEqual(R.event_energy_override(2026, event, "quali"), {})

    def test_an_absent_override_is_reported_as_absent_not_as_a_default(self):
        card = R.regulation_card(R.get_energy_regulation(2026, "Miami Grand Prix", "Q"))
        self.assertFalse(card["eventLimit"]["applied"])
        self.assertEqual(card["eventLimit"]["limits"], [])
        self.assertIn("No verified event-specific limit", card["eventLimit"]["text"])
        self.assertEqual(card["eventLimit"]["article"], "B7.2.1(b)")

    def test_a_configured_override_replaces_the_limit(self):
        R.EVENT_ENERGY_OVERRIDES[(2026, "miami-grand-prix", "quali")] = {
            "source": "a publicly citable document",
            "recharge_per_lap": R.Limit(
                value=7.0, unit="MJ", basis=R.REGULATION_DEFAULT, article="C5.2.10(ii)"),
        }
        reg = R.get_energy_regulation(2026, "Miami Grand Prix", "Q")
        self.assertAlmostEqual(reg.limit("recharge_per_lap").value, 7.0, places=9)
        self.assertEqual(reg.event_overrides, ["recharge_per_lap"])
        card = R.regulation_card(reg)
        self.assertTrue(card["eventLimit"]["applied"])

    def test_an_override_can_apply_from_a_given_round_onward(self):
        """A mid-season change must not be retro-applied to earlier rounds."""
        R.EVENT_ENERGY_OVERRIDES[(2026, "miami-grand-prix", "quali")] = {
            "from_round": 6,
            "source": "a publicly citable document",
            "recharge_per_lap": R.Limit(value=7.0, unit="MJ",
                                        basis=R.REGULATION_DEFAULT, article="C5.2.10(ii)"),
        }
        before = R.get_energy_regulation(2026, "Miami Grand Prix", "Q", round_number=3)
        after = R.get_energy_regulation(2026, "Miami Grand Prix", "Q", round_number=9)
        self.assertIsNone(before.limit("recharge_per_lap").value)
        self.assertAlmostEqual(after.limit("recharge_per_lap").value, 7.0, places=9)

    def test_an_override_is_scoped_to_its_event_and_session_kind(self):
        R.EVENT_ENERGY_OVERRIDES[(2026, "miami-grand-prix", "quali")] = {
            "source": "a publicly citable document",
            "recharge_per_lap": R.Limit(value=7.0, unit="MJ",
                                        basis=R.REGULATION_DEFAULT, article="C5.2.10(ii)"),
        }
        self.assertIsNone(
            R.get_energy_regulation(2026, "British Grand Prix", "Q").limit("recharge_per_lap").value)
        self.assertIsNone(
            R.get_energy_regulation(2026, "Miami Grand Prix", "R").limit("recharge_per_lap").value)

    def test_event_keys_are_canonical_and_punctuation_insensitive(self):
        self.assertEqual(R.canonical_event_key("Miami Grand Prix"), "miami-grand-prix")
        self.assertEqual(R.canonical_event_key("Spa-Francorchamps"), "spa-francorchamps")
        self.assertEqual(R.canonical_event_key("  São Paulo  "), "sao-paulo")
        self.assertIsNone(R.canonical_event_key(None))
        self.assertIsNone(R.canonical_event_key("   "))


class UnsupportedSeasonTests(unittest.TestCase):
    def test_seasons_other_than_2026_are_refused_not_approximated(self):
        for year in (2023, 2024, 2025, 2027):
            with self.subTest(year=year):
                reg = R.get_energy_regulation(year, "British Grand Prix", "Q")
                self.assertEqual(reg.version, "unsupported")
                self.assertEqual(reg.limits, {})


class NoFrontendConstantsTests(unittest.TestCase):
    """Regulatory numbers must not be re-typed into the JavaScript."""

    def test_the_energy_view_does_not_define_regulatory_numbers(self):
        source = (BACKEND.parent / "frontend" / "js" / "views" / "energy.js").read_text(encoding="utf-8")
        # A literal 350 or 8.5 in the view would be a second home for a number
        # that already has one in regulatory_energy.py.
        for forbidden in ("350.0", "8.5", "RECHARGE_", "ES_WINDOW"):
            self.assertNotIn(forbidden, source, f"{forbidden!r} duplicated in the frontend")

    def test_the_regulation_card_is_built_in_the_backend(self):
        card = R.regulation_card(R.get_energy_regulation(2026, "British Grand Prix", "Q"))
        for key in ("rows", "rechargeEnvelope", "eventLimit", "session", "version", "source"):
            self.assertIn(key, card)


if __name__ == "__main__":
    unittest.main()
