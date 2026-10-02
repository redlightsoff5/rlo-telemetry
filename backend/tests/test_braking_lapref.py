"""Braking analysis must use the lap it was given (Phase 4, §5.1).

The audit found braking calling ``pick_fastest()`` unconditionally while the
frontend stripped the lap number out of the request before sending it. Both
halves meant selecting lap 4 produced lap 8's braking points under lap 4's
label. These tests pin the parsing and the refusal so that cannot come back.
"""

from __future__ import annotations

import re
import sys
import unittest
from pathlib import Path

BACKEND = Path(__file__).resolve().parents[1]
if str(BACKEND) not in sys.path:
    sys.path.insert(0, str(BACKEND))

FRONTEND = BACKEND.parent / "frontend"


class BrakingRequestParsingTests(unittest.TestCase):
    """The ``drivers`` spec is parsed as ABBR or ABBR:LAP, never truncated."""

    @staticmethod
    def parse(wanted):
        """The same parse the endpoint performs, exercised in isolation."""
        picks = []
        for item in [d.strip().upper() for d in wanted.split(",") if d.strip()][:6]:
            abbr, _, lap_txt = item.partition(":")
            abbr, lap_txt = abbr.strip(), lap_txt.strip()
            if not lap_txt:
                picks.append((abbr, None))
                continue
            try:
                lap_no = int(lap_txt)
            except ValueError:
                lap_no = 0
            if lap_no <= 0:
                raise ValueError(f"invalid lap for {abbr}: {lap_txt!r}")
            picks.append((abbr, lap_no))
        return picks

    def test_a_lap_number_survives_parsing(self):
        self.assertEqual(self.parse("ALO:4"), [("ALO", 4)])
        self.assertEqual(self.parse("ALO:4,NOR:7"), [("ALO", 4), ("NOR", 7)])

    def test_no_lap_number_means_no_lap_number(self):
        self.assertEqual(self.parse("ALO"), [("ALO", None)])
        self.assertEqual(self.parse("ALO,NOR"), [("ALO", None), ("NOR", None)])

    def test_a_mixed_spec_keeps_each_driver_s_own_choice(self):
        self.assertEqual(self.parse("ALO:4,NOR"), [("ALO", 4), ("NOR", None)])

    def test_a_malformed_lap_is_rejected_rather_than_read_as_fastest(self):
        for spec in ("ALO:abc", "ALO:0", "ALO:-3"):
            with self.subTest(spec=spec):
                with self.assertRaises(ValueError):
                    self.parse(spec)


class BrakingSourceTests(unittest.TestCase):
    """The endpoint's own source, checked for the behaviour that regressed."""

    @classmethod
    def setUpClass(cls):
        cls.source = (BACKEND / "app.py").read_text(encoding="utf-8")
        # The braking view only.
        start = cls.source.index("def braking():")
        cls.braking = cls.source[start:cls.source.index("\n@app.route", start)]

    def test_braking_no_longer_calls_pick_fastest_unconditionally(self):
        """pick_fastest may still answer 'no lap specified' — but only then."""
        # Prose mentions of the old bug are not calls, so comments are stripped.
        code = chr(10).join(line.split("#")[0] for line in self.braking.splitlines())
        self.assertIn("lap_no is not None", code,
                      "an explicitly requested lap must be resolved as itself")
        calls = list(re.finditer(r"pick_fastest\(\)", code))
        self.assertTrue(calls, "the no-lap-specified path still needs it")
        for match in calls:
            tail = code[:match.start()].split("lap_no is not None")[-1]
            self.assertIn("else:", tail,
                          "pick_fastest must only run when no lap was requested")

    def test_a_missing_requested_lap_is_refused(self):
        self.assertIn("does not exist in this session", self.braking)
        self.assertIn("422", self.braking)

    def test_the_resolved_lap_travels_with_the_result(self):
        self.assertIn('"lap": _clean(lap.get("LapNumber"))', self.braking)
        self.assertIn('"selectionRule"', self.braking)

    def test_the_docstring_no_longer_claims_fastest_lap(self):
        self.assertNotIn("(fastest lap)", self.braking)
        self.assertIn("EXACT lap", self.braking)


class FrontendSpecTests(unittest.TestCase):
    """The other half of the bug: the client used to discard the lap number."""

    @classmethod
    def setUpClass(cls):
        cls.dynamics = (FRONTEND / "js" / "views" / "dynamics.js").read_text(encoding="utf-8")

    def test_the_lap_number_is_not_stripped_before_the_request(self):
        # The exact shape of the old bug: split on ":" and keep only [0].
        self.assertNotIn('split(":")[0]', self.dynamics,
                         "the lap number must not be discarded from the spec")

    def test_dynamics_no_longer_chooses_its_own_laps(self):
        """Stronger than the original fix: it does not request braking at all.

        Braking now arrives already resolved on the analysis model, for every
        selected series including historical ones, so there is no request here
        to strip a lap number out of.
        """
        self.assertNotIn("api.braking(", self.dynamics,
                         "braking data must come from the analysis model")
        self.assertNotIn("specOf", self.dynamics,
                         "the ABBR:LAP spec is no longer the source of truth")
        self.assertIn('availabilityFor(analysis, "braking")', self.dynamics)

    def test_dynamics_keys_series_by_stable_id(self):
        self.assertIn("id: series.id", self.dynamics)
        self.assertIn("fullLabel", self.dynamics)

    def test_driving_consumes_the_same_model(self):
        driving = (FRONTEND / "js" / "views" / "driving.js").read_text(encoding="utf-8")
        self.assertNotIn("api.liftCoast(", driving,
                         "lift & coast must come from the analysis model")
        self.assertIn('availabilityFor(analysis, "liftCoast")', driving)
        self.assertIn("id: series.id", driving)


class OpenInDestinationTests(unittest.TestCase):
    """Analysis destinations must reach a surface that exists."""

    @classmethod
    def setUpClass(cls):
        cls.open_in = (FRONTEND / "js" / "ui" / "openIn.js").read_text(encoding="utf-8")
        cls.state = (FRONTEND / "js" / "state.js").read_text(encoding="utf-8")

    def test_analysis_ids_are_not_navigated_to_as_sections(self):
        """driving/corners/dynamics are TABS; navigating to them reaches nothing."""
        self.assertIn("TELEMETRY_TABS", self.open_in)
        self.assertIn("openInAnalysisTab", self.open_in)
        # And the section list really does not contain them.
        for absent in ('"driving"', '"corners"', '"dynamics"'):
            self.assertNotIn(f"{absent}: ", self.state.split("SECTION_LABELS")[1][:400])

    def test_every_analysis_destination_maps_to_a_real_tab(self):
        tabs = re.search(r"TELEMETRY_TABS = \{([^}]*)\}", self.open_in).group(1)
        targets = set(re.findall(r":\s*\"(\w+)\"", tabs))
        self.assertTrue(targets)
        self.assertTrue(targets <= {"compare", "driving", "dynamics"},
                        f"unknown telemetry tab in mapping: {targets}")

    def test_the_requested_tab_is_carried_in_state_and_url(self):
        self.assertIn("telemetryTab", self.state)
        self.assertIn('params.set("tt"', self.state)
        self.assertIn('params.get("tt")', self.state)


if __name__ == "__main__":
    unittest.main()
