"""Ideal Lap (Gate F): best valid S1 + S2 + S3, and the laps they came from.

This is arithmetic over sector times. No telemetry is stitched together and no
synthetic lap trace is produced — the tests below assert that too, because a
"reconstructed ideal lap" made by concatenating three sector traces would be a
picture of a lap nobody drove.
"""

from __future__ import annotations

import sys
import unittest
from pathlib import Path
from unittest.mock import patch

import pandas as pd
from flask import Flask

BACKEND = Path(__file__).resolve().parents[1]
if str(BACKEND) not in sys.path:
    sys.path.insert(0, str(BACKEND))

import api_v2  # noqa: E402
import core  # noqa: E402
from metrics import ideal_lap  # noqa: E402


def lap(driver, number, s1, s2, s3, *, deleted=False, pit=False):
    total = s1 + s2 + s3
    return {
        "Driver": driver, "Team": f"{driver} Team", "LapNumber": number,
        "LapTime": pd.Timedelta(seconds=total), "secs": total,
        "Sector1Time": pd.Timedelta(seconds=s1),
        "Sector2Time": pd.Timedelta(seconds=s2),
        "Sector3Time": pd.Timedelta(seconds=s3),
        "isDeleted": deleted, "isPit": pit, "isPitIn": pit, "isPitOut": False,
        "isNeutral": False, "hasYellow": False, "IsAccurate": not deleted,
    }


class IdealArithmeticTests(unittest.TestCase):
    def frame(self, rows):
        return pd.DataFrame(rows)

    def test_the_ideal_is_the_sum_of_the_three_best_sectors(self):
        result = ideal_lap(self.frame([
            lap("ALO", 5, 29.0, 35.0, 25.0),     # 89.0
            lap("ALO", 8, 28.5, 36.0, 24.5),     # 89.0
            lap("ALO", 11, 29.5, 34.5, 26.0),    # 90.0
        ]))
        # best S1 = 28.5 (V8), best S2 = 34.5 (V11), best S3 = 24.5 (V8)
        self.assertAlmostEqual(result["s1"], 28.5, places=6)
        self.assertAlmostEqual(result["s2"], 34.5, places=6)
        self.assertAlmostEqual(result["s3"], 24.5, places=6)
        self.assertAlmostEqual(result["ideal"], 87.5, places=6)

    def test_each_sector_reports_the_lap_it_came_from(self):
        result = ideal_lap(self.frame([
            lap("ALO", 5, 29.0, 35.0, 25.0),
            lap("ALO", 8, 28.5, 36.0, 24.5),
            lap("ALO", 11, 29.5, 34.5, 26.0),
        ]))
        self.assertEqual(result["s1Lap"], 8)
        self.assertEqual(result["s2Lap"], 11)
        self.assertEqual(result["s3Lap"], 8)
        self.assertFalse(result["sameLap"])

    def test_potential_is_ideal_minus_the_best_real_lap(self):
        result = ideal_lap(self.frame([
            lap("ALO", 5, 29.0, 35.0, 25.0),
            lap("ALO", 8, 28.5, 36.0, 24.5),
            lap("ALO", 11, 29.5, 34.5, 26.0),
        ]))
        self.assertAlmostEqual(result["fastest"], 89.0, places=6)
        self.assertAlmostEqual(result["potential"], 87.5 - 89.0, places=6)
        self.assertLess(result["potential"], 0.0)

    def test_one_lap_holding_every_best_sector_gives_zero_potential(self):
        result = ideal_lap(self.frame([
            lap("LEC", 17, 28.0, 34.0, 24.0),    # best everywhere
            lap("LEC", 20, 29.0, 35.0, 25.0),
        ]))
        self.assertTrue(result["sameLap"])
        self.assertAlmostEqual(result["ideal"], result["fastest"], places=6)
        self.assertAlmostEqual(result["potential"], 0.0, places=6)

    def test_the_ideal_can_never_be_reported_as_slower_than_the_real_lap(self):
        """Inconsistent sector data is clamped, not published as an improvement."""
        rows = [lap("STR", 3, 30.0, 36.0, 26.0)]
        rows[0]["secs"] = 91.0          # a lap time that disagrees with its sectors
        rows[0]["LapTime"] = pd.Timedelta(seconds=91.0)
        result = ideal_lap(pd.DataFrame(rows))
        self.assertLessEqual(result["potential"], 0.0)

    def test_a_missing_sector_leaves_the_ideal_unavailable(self):
        rows = [lap("BOT", 4, 29.0, 35.0, 25.0)]
        rows[0]["Sector2Time"] = pd.NaT
        result = ideal_lap(pd.DataFrame(rows))
        self.assertIsNone(result["s2"])
        self.assertIsNone(result["ideal"])
        # But the sectors that DO exist are still reported.
        self.assertAlmostEqual(result["s1"], 29.0, places=6)

    def test_an_empty_frame_returns_an_empty_result_rather_than_raising(self):
        result = ideal_lap(pd.DataFrame())
        self.assertIsNone(result["ideal"])
        self.assertIsNone(result["fastest"])


class EndpointTests(unittest.TestCase):
    """Validity filtering, ordering, and the no-synthetic-telemetry promise."""

    def setUp(self):
        self.app = Flask(__name__)
        self.app.register_blueprint(api_v2.bp)
        self.client = self.app.test_client()
        core._PAYLOAD_CACHE.clear()
        self.rows = [
            lap("ALO", 5, 29.0, 35.0, 25.0),
            lap("ALO", 8, 28.5, 36.0, 24.5),
            # A DELETED lap holding what would otherwise be the best S1 and S2.
            lap("ALO", 9, 27.0, 33.0, 24.0, deleted=True),
            lap("NOR", 7, 28.8, 34.8, 24.8),
        ]
        self.ctx = {
            "session": object(), "kind": "quali", "year": 2026, "round": 9, "code": "Q",
            "df": pd.DataFrame(self.rows),
            "colors": {"ALO": {"color": "#00a19b", "styleIndex": 0},
                       "NOR": {"color": "#ff8700", "styleIndex": 1}},
            "meta": {"year": 2026, "round": 9, "session": "Q", "event": "British Grand Prix"},
        }

    def _get(self):
        with (
            patch.object(api_v2, "_prepare", return_value=(self.ctx, None)),
            patch.object(api_v2, "session_is_provisional", return_value=True),
        ):
            return self.client.get("/api/v2/ideallap",
                                   query_string={"year": 2026, "round": 9, "session": "Q"})

    def test_deleted_laps_contribute_no_sectors(self):
        """The decisive filter: a deleted lap did not legally happen."""
        payload = self._get().get_json()
        alo = next(d for d in payload["drivers"] if d["driver"] == "ALO")
        sectors = {s["sector"]: s for s in alo["sectors"]}
        # V9's 27.0 / 33.0 must NOT appear anywhere.
        self.assertAlmostEqual(sectors["S1"]["seconds"], 28.5, places=6)
        self.assertAlmostEqual(sectors["S2"]["seconds"], 35.0, places=6)
        self.assertNotEqual(sectors["S1"]["lap"], 9)
        self.assertNotEqual(sectors["S2"]["lap"], 9)
        self.assertEqual(payload["deletedLapsExcluded"], 1)

    def test_the_ideal_uses_only_the_surviving_sectors(self):
        payload = self._get().get_json()
        alo = next(d for d in payload["drivers"] if d["driver"] == "ALO")
        self.assertAlmostEqual(alo["ideal"], 28.5 + 35.0 + 24.5, places=6)

    def test_every_driver_appears_with_its_sector_sources(self):
        payload = self._get().get_json()
        self.assertEqual({d["driver"] for d in payload["drivers"]}, {"ALO", "NOR"})
        for driver in payload["drivers"]:
            self.assertEqual([s["sector"] for s in driver["sectors"]], ["S1", "S2", "S3"])
            for sector in driver["sectors"]:
                self.assertIsNotNone(sector["lap"])

    def test_drivers_are_ordered_by_ideal_time(self):
        payload = self._get().get_json()
        ideals = [d["ideal"] for d in payload["drivers"]]
        self.assertEqual(ideals, sorted(ideals))

    def test_no_synthetic_telemetry_is_produced(self):
        """Gate F4: the ideal lap is numbers, not a manufactured trace."""
        payload = self._get().get_json()
        # The DATA, not the prose: the methodology block says in words that no
        # telemetry is synthesised, and scanning it for the word "telemetry"
        # would fail the payload for making exactly the promise being checked.
        data = {k: v for k, v in payload.items() if k != "methodology"}
        serialised = str(data)
        for forbidden in ("speed", "throttle", "brake", "distance", "telemetry"):
            self.assertNotIn(forbidden, serialised.lower(),
                             f"ideal lap payload must not carry {forbidden}")
        self.assertIn("none is synthesised", payload["methodology"]["limitations"])

    def test_the_methodology_states_the_deletion_rule(self):
        payload = self._get().get_json()
        self.assertIn("deleted", payload["methodology"]["filtering"])


if __name__ == "__main__":
    unittest.main()
