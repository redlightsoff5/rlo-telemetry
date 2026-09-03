"""How a race ended: one definition, and the defect that made it necessary.

The Season pipeline asked ``status == "Finished" or status.startswith("+")``.
That is correct for a source writing "+1 Lap" and wrong for this one, which
writes a bare "Lapped" — and roughly half a field is classified Lapped, so half
the field was reported as retired.

The fixtures below are the real status/positionText pairs the source emits,
taken from 2021, 2024 and 2026 results, plus the vocabulary other sources use.
"""

from __future__ import annotations

import sys
import unittest
from pathlib import Path

BACKEND = Path(__file__).resolve().parents[1]
if str(BACKEND) not in sys.path:
    sys.path.insert(0, str(BACKEND))

from race_status import (  # noqa: E402
    CLASSIFIED, DNS, DSQ, RETIRED,
    classify, is_classified, is_retired, laps_down, result_label,
)


class ClassifiedFinishes(unittest.TestCase):
    """A car running at the flag finished, however far behind."""

    def test_finished(self):
        self.assertEqual(classify("Finished", "1"), CLASSIFIED)
        self.assertTrue(is_classified("Finished", "1"))

    def test_lapped_is_a_finish_not_a_retirement(self):
        """THE DEFECT. This source never writes "+1 Lap"; it writes "Lapped",
        and the old test only accepted "Finished" or a leading "+"."""
        self.assertEqual(classify("Lapped", "12"), CLASSIFIED)
        self.assertFalse(is_retired("Lapped", "12"))
        self.assertIsNone(result_label("Lapped", "12"))

    def test_plus_one_lap_is_a_finish(self):
        self.assertEqual(classify("+1 Lap"), CLASSIFIED)
        self.assertEqual(classify("+2 Laps"), CLASSIFIED)
        self.assertEqual(classify("+11 Laps"), CLASSIFIED)

    def test_classified_is_a_finish(self):
        self.assertEqual(classify("Classified"), CLASSIFIED)

    def test_a_numeric_position_code_settles_it(self):
        for code in ("1", "9", "12", "20"):
            self.assertEqual(classify("Lapped", code), CLASSIFIED)


class Retirements(unittest.TestCase):
    def test_retired(self):
        self.assertEqual(classify("Retired", "R"), RETIRED)
        self.assertEqual(result_label("Retired", "R"), "DNF")

    def test_a_mechanical_or_accident_cause_is_a_retirement(self):
        """The status text is open-ended — Accident, Brakes, Collision damage,
        Puncture — so it can only be matched, never enumerated."""
        for cause in ("Collision", "Accident", "Brakes", "Collision damage",
                      "Engine", "Gearbox", "Puncture", "Spun off", "Power Unit"):
            self.assertEqual(classify(cause, "R"), RETIRED, cause)

    def test_an_unknown_cause_without_a_code_still_retires(self):
        self.assertEqual(classify("Rear wing"), RETIRED)

    def test_not_classified_is_a_retirement(self):
        self.assertEqual(classify("Not classified", "N"), RETIRED)


class NeitherFinishNorRetirement(unittest.TestCase):
    """DNS and DSQ are their own outcomes and were both reported as DNF."""

    def test_did_not_start(self):
        self.assertEqual(classify("Did not start", "W"), DNS)
        self.assertEqual(result_label("Did not start", "W"), "DNS")
        self.assertFalse(is_retired("Did not start", "W"))

    def test_withdrew(self):
        self.assertEqual(classify("Withdrew"), DNS)

    def test_disqualified(self):
        self.assertEqual(classify("Disqualified", "D"), DSQ)
        self.assertEqual(result_label("Disqualified", "D"), "DSQ")

    def test_excluded(self):
        self.assertEqual(classify("Excluded", "E"), DSQ)

    def test_a_car_that_never_started_did_not_break_down(self):
        """Reliability counts retirements. Folding DNS into it would blame a car
        for a race it never ran."""
        self.assertFalse(is_retired("Did not start", "W"))
        self.assertFalse(is_retired("Disqualified", "D"))
        self.assertTrue(is_retired("Retired", "R"))


class ConflictingFields(unittest.TestCase):
    """The two fields disagree in real data, and the code decides."""

    def test_position_text_wins_over_the_status_text(self):
        """Seen in the source: a car coded R whose status text reads "Lapped".
        It retired; the text alone would have called it a finish."""
        self.assertEqual(classify("Lapped", "R"), RETIRED)

    def test_the_status_text_decides_when_there_is_no_code(self):
        self.assertEqual(classify("Lapped", None), CLASSIFIED)
        self.assertEqual(classify("Retired", None), RETIRED)

    def test_an_unrecognised_code_falls_through_to_the_text(self):
        self.assertEqual(classify("Lapped", "?"), CLASSIFIED)
        self.assertEqual(classify("Retired", "?"), RETIRED)


class MissingData(unittest.TestCase):
    """An absent status must not invent a retirement.

    The asymmetry is deliberate: a wrongly-invented DNF corrupts points,
    finishing averages and reliability, while a missed one only fails to flag
    something.
    """

    def test_nothing_at_all_is_treated_as_a_finish(self):
        self.assertEqual(classify(None, None), CLASSIFIED)
        self.assertEqual(classify("", ""), CLASSIFIED)
        self.assertEqual(classify(float("nan"), float("nan")), CLASSIFIED)

    def test_whitespace_is_not_a_status(self):
        self.assertEqual(classify("   "), CLASSIFIED)


class LapsDown(unittest.TestCase):
    def test_it_reads_the_number_the_feed_states(self):
        self.assertEqual(laps_down("+1 Lap"), 1)
        self.assertEqual(laps_down("+3 Laps"), 3)

    def test_a_bare_lapped_does_not_claim_one_lap(self):
        """"Lapped" says the car was lapped without saying how often. Returning
        1 would be inventing a number the feed did not give."""
        self.assertIsNone(laps_down("Lapped"))

    def test_non_lap_statuses_have_no_laps_down(self):
        for text in ("Finished", "Retired", None, "", "+X Laps"):
            self.assertIsNone(laps_down(text))


class SharedWithRaceTrace(unittest.TestCase):
    """One helper, not two definitions that drift."""

    def test_race_trace_delegates_rather_than_deciding_for_itself(self):
        src = (BACKEND / "race_trace.py").read_text(encoding="utf8")
        self.assertIn("from race_status import is_classified, laps_down", src)
        self.assertIn("return not is_classified(status)", src)
        self.assertIn("return laps_down(status)", src)

    def test_the_season_pipeline_delegates_too(self):
        src = (BACKEND / "app.py").read_text(encoding="utf8")
        self.assertIn("from race_status import classify as classify_result", src)
        # PREVIOUSLY: the whole of the season's finish test, in two places.
        self.assertNotIn('status == "Finished" or status.startswith("+")', src)

    def test_race_trace_still_treats_lapped_as_a_finish(self):
        import race_trace
        self.assertFalse(race_trace._retired("Lapped"))
        self.assertFalse(race_trace._retired("Finished"))
        self.assertFalse(race_trace._retired("+2 Laps"))
        self.assertTrue(race_trace._retired("Collision"))

    def test_reliability_counts_retirements_only(self):
        src = (BACKEND / "app.py").read_text(encoding="utf8")
        self.assertIn('if outcome == RESULT_RETIRED:\n                a["dnfs"] += 1', src)


class SeasonFixtures(unittest.TestCase):
    """A real 2026 season row-set, and what the table must show for it.

    Alonso's season was the reported symptom: eleven races marked DNF, of which
    four were real.
    """

    ALONSO_2026 = [
        ("Australian Grand Prix", "Retired", "R", 18, "DNF"),
        ("Chinese Grand Prix", "Retired", "R", 17, "DNF"),
        ("Japanese Grand Prix", "Lapped", "18", 18, None),
        ("Miami Grand Prix", "Lapped", "15", 15, None),
        ("Canadian Grand Prix", "Retired", "R", 20, "DNF"),
        ("Monaco Grand Prix", "Finished", "10", 10, None),
        ("Barcelona Grand Prix", "Retired", "R", 19, "DNF"),
        ("Austrian Grand Prix", "Lapped", "18", 18, None),
        ("British Grand Prix", "Lapped", "18", 18, None),
        ("Belgian Grand Prix", "Lapped", "19", 19, None),
        ("Hungarian Grand Prix", "Lapped", "14", 14, None),
        ("Dutch Grand Prix", "Lapped", "9", 9, None),
    ]

    def test_only_the_four_real_retirements_are_marked(self):
        marks = [result_label(status, code)
                 for _gp, status, code, _pos, _want in self.ALONSO_2026]
        self.assertEqual(marks, [w for *_x, w in self.ALONSO_2026])
        self.assertEqual(sum(1 for m in marks if m == "DNF"), 4)

    def test_the_points_scoring_race_is_not_a_retirement(self):
        """Zandvoort: ninth, two points, and reported as an abandonment."""
        gp, status, code, pos, _ = self.ALONSO_2026[-1]
        self.assertEqual(gp, "Dutch Grand Prix")
        self.assertTrue(is_classified(status, code))
        self.assertEqual(pos, 9)

    def test_a_dns_is_not_folded_into_the_retirements(self):
        """Hulkenberg, Australia 2026."""
        self.assertEqual(classify("Did not start", "W"), DNS)
        self.assertNotEqual(classify("Did not start", "W"), RETIRED)


if __name__ == "__main__":
    unittest.main()
