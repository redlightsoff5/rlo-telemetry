"""Regression protection for the current same-session telemetry calculations.

The fixtures deliberately do not load FastF1. They pin the current explicit
reference convention, fraction-of-lap normalization, final delta, channel
shape, metadata, exclusion behavior, and time-based dominance result.
"""

from __future__ import annotations

import sys
import unittest
from pathlib import Path
from unittest.mock import patch

import numpy as np
from flask import Flask

BACKEND = Path(__file__).resolve().parents[1]
if str(BACKEND) not in sys.path:
    sys.path.insert(0, str(BACKEND))

import pandas as pd  # noqa: E402

import api_v2  # noqa: E402
import core  # noqa: E402
from metrics import mini_sector_dominance  # noqa: E402
from tests.telemetry_fixtures import FakeSession, lap_row, telemetry_lap  # noqa: E402


class CurrentTelemetryRegressionTests(unittest.TestCase):
    def setUp(self):
        self.app = Flask(__name__)
        self.app.register_blueprint(api_v2.bp)
        self.client = self.app.test_client()
        core._PAYLOAD_CACHE.clear()
        api_v2._TEL_CACHE.clear()

        self.session = FakeSession()
        self.rows = {
            "ALO": lap_row("ALO", 11, 90.0),
            "NOR": lap_row("NOR", 22, 91.2),
        }
        self.telemetry = {
            "ALO": telemetry_lap(90.0, lap_distance=5000.0, samples=67),
            "NOR": telemetry_lap(91.2, lap_distance=5025.0, samples=113),
        }
        self.ctx = {
            "session": self.session,
            "df": None,
            "kind": "quali",
            "year": 2026,
            "round": 12,
            "code": "Q",
            "colors": {
                "ALO": {"color": "#00a19b", "styleIndex": 0},
                "NOR": {"color": "#ff8700", "styleIndex": 1},
            },
            "meta": {
                "year": 2026,
                "round": 12,
                "session": "Q",
                "event": "Dutch Grand Prix",
                "location": "Zandvoort",
            },
        }

    def _lap_telemetry(self, _session, abbr, lap_no, _key):
        if abbr not in self.rows:
            return None, None
        if lap_no is not None and int(lap_no) != int(self.rows[abbr]["LapNumber"]):
            return None, None
        return self.rows[abbr], self.telemetry[abbr]

    def _get_compare(self, drivers: str):
        corners = [{"number": 1, "label": "1", "distance": 250.0, "x": 1.0, "y": 2.0}]
        sectors = [
            {"label": "S1", "distance": 1600.0},
            {"label": "S2", "distance": 3300.0},
            {"label": "S3", "distance": 5000.0},
        ]
        with (
            patch.object(api_v2, "_prepare", return_value=(self.ctx, None)),
            patch.object(api_v2, "_lap_telemetry", side_effect=self._lap_telemetry),
            patch.object(api_v2, "_corners", return_value=corners),
            patch.object(api_v2, "_sector_bounds", return_value=sectors),
        ):
            response = self.client.get(
                "/api/v2/lapcompare",
                query_string={
                    "year": 2026,
                    "round": 12,
                    "session": "Q",
                    "drivers": drivers,
                },
            )
        self.assertEqual(response.status_code, 200, response.get_data(as_text=True))
        return response.get_json()

    def test_current_explicit_reference_normalization_delta_channels_and_metadata(self):
        payload = self._get_compare("ALO:11,NOR:22,BAD:3")

        self.assertEqual(payload["reference"], "ALO")
        self.assertEqual(payload["excluded"], ["BAD"])
        self.assertEqual(len(payload["distance"]), 600)
        self.assertAlmostEqual(payload["distance"][-1], 5000.0, places=1)
        self.assertEqual(payload["corners"][0]["label"], "1")
        self.assertEqual([s["label"] for s in payload["sectorBounds"]], ["S1", "S2", "S3"])

        alo, nor = payload["drivers"]
        self.assertEqual(alo["lap"], 11)
        self.assertEqual(nor["lap"], 22)
        self.assertEqual(alo["delta"][-1], 0.0)
        self.assertAlmostEqual(nor["delta"][-1], 1.2, places=3)
        for channel in (
            "speed", "throttle", "brake", "gear", "rpm", "drs",
            "delta", "time", "aLong", "aLat", "x", "y",
        ):
            self.assertIn(channel, nor)
            self.assertEqual(len(nor[channel]), 600, channel)

    def test_current_reference_is_request_order_not_implicit_fastest(self):
        payload = self._get_compare("NOR:22,ALO:11")
        self.assertEqual(payload["reference"], "NOR")
        self.assertEqual(payload["drivers"][0]["delta"][-1], 0.0)
        self.assertAlmostEqual(payload["drivers"][1]["delta"][-1], -1.2, places=3)

    def test_current_time_based_dominance_winner_and_margin(self):
        result = mini_sector_dominance(
            [self.telemetry["ALO"], self.telemetry["NOR"]],
            n_sectors=20,
        )
        self.assertIsNotNone(result)
        self.assertEqual(result["winner"], [0] * 20)
        self.assertEqual(result["wins"], [20, 0])
        np.testing.assert_allclose(result["margin"], [0.06] * 20, atol=0.0001)


    def test_sector_bounds_follow_the_explicit_reference_lap(self):
        """Sector dividers must come from the reference lap, not session best.

        ALO's fixture lap runs 5000 m in 90 s, so its 28.8 s / 59.4 s sector
        cuts land on exactly 1600 m and 3300 m. Feeding NOR's slower lap row
        against the same trace must move the dividers — that is what proves the
        function reads the lap it was given rather than the session's fastest.
        """
        tel = self.telemetry["ALO"]
        bounds = api_v2._sector_bounds(self.rows["ALO"], tel, 5000.0)

        self.assertEqual([b["label"] for b in bounds], ["S1", "S2", "S3"])
        self.assertAlmostEqual(bounds[0]["distance"], 1600.0, places=1)
        self.assertAlmostEqual(bounds[1]["distance"], 3300.0, places=1)
        self.assertAlmostEqual(bounds[2]["distance"], 5000.0, places=1)

        other = api_v2._sector_bounds(self.rows["NOR"], tel, 5000.0)
        self.assertNotAlmostEqual(other[0]["distance"], bounds[0]["distance"], places=1)
        self.assertAlmostEqual(other[0]["distance"], 1621.3, places=1)

    def test_sector_bounds_degrade_quietly_without_sector_times(self):
        lap = lap_row("ALO", 11, 90.0).copy()
        lap["Sector1Time"] = pd.NaT
        self.assertEqual(api_v2._sector_bounds(lap, self.telemetry["ALO"], 5000.0), [])
        self.assertEqual(api_v2._sector_bounds(None, self.telemetry["ALO"], 5000.0), [])

    def test_corners_read_real_circuit_info_and_survive_absence(self):
        corners = pd.DataFrame([
            {"Number": 1, "Letter": "", "Distance": 250.0, "X": 1.0, "Y": 2.0},
            {"Number": 7, "Letter": "A", "Distance": 2100.0, "X": 3.0, "Y": 4.0},
        ])

        class Circuit:
            def __init__(self):
                self.corners = corners

        class WithCircuit(FakeSession):
            def get_circuit_info(self):
                return Circuit()

        parsed = api_v2._corners(WithCircuit())
        self.assertEqual([c["label"] for c in parsed], ["1", "7A"])
        self.assertEqual(parsed[0]["distance"], 250.0)
        self.assertEqual(parsed[1]["number"], 7)

        class NoCircuit(FakeSession):
            def get_circuit_info(self):
                raise RuntimeError("circuit info unavailable")

        self.assertEqual(api_v2._corners(NoCircuit()), [])

    def test_lapcompare_without_lap_numbers_falls_back_to_the_two_fastest(self):
        """The documented default: no explicit laps means the two quickest."""
        self.ctx["df"] = pd.DataFrame([
            {"Driver": "NOR", "secs": 91.2},
            {"Driver": "ALO", "secs": 90.0},
            {"Driver": "SLOW", "secs": 99.9},
        ])
        payload = self._get_compare("")
        self.assertEqual([d["driver"] for d in payload["drivers"]], ["ALO", "NOR"])
        self.assertEqual(payload["reference"], "ALO")
        self.assertEqual(payload["drivers"][0]["delta"][-1], 0.0)


class GetPathLapResolutionTests(CurrentTelemetryRegressionTests):
    """An explicit lap on the GET path must never become a different lap."""

    def _raw_get(self, endpoint, drivers):
        """Call an endpoint with the REAL _lap_telemetry, not the fixture stub."""
        corners = [{"number": 1, "label": "1", "distance": 250.0, "x": 1.0, "y": 2.0}]
        with (
            patch.object(api_v2, "_prepare", return_value=(self.ctx, None)),
            patch.object(api_v2, "_corners", return_value=corners),
        ):
            return self.client.get(endpoint, query_string={
                "year": 2026, "round": 12, "session": "Q", "drivers": drivers,
            })

    def setUp(self):
        super().setUp()
        # A session whose only laps are ALO 11 and NOR 22.
        frame = pd.DataFrame([self.rows["ALO"], self.rows["NOR"]])

        class Laps(pd.DataFrame):
            @property
            def _constructor(self):
                return Laps

            def pick_drivers(self, abbr):
                return Laps(self[self["Driver"].astype(str).str.upper() == abbr])

            def pick_fastest(self):
                timed = self[self["LapTime"].notna()]
                return timed.loc[timed["LapTime"].idxmin()] if not timed.empty else None

        self.session.laps = Laps(frame)

    def test_missing_manual_lap_is_an_explicit_error_not_the_fastest_lap(self):
        response = self._raw_get("/api/v2/lapcompare", "ALO:999,NOR:22")
        self.assertEqual(response.status_code, 422, response.get_data(as_text=True))
        body = response.get_json()
        self.assertEqual(body["code"], "manual_lap_not_found")
        self.assertEqual(body["details"]["requestedLapNumber"], 999)
        self.assertEqual(body["details"]["driver"], "ALO")
        # The decisive part: no comparison was returned in place of the error.
        self.assertNotIn("drivers", body)

    def test_the_error_matches_the_canonical_post_service_code(self):
        from comparison import ComparisonValidationError
        self.assertEqual(
            ComparisonValidationError("x", code="manual_lap_not_found").code,
            self._raw_get("/api/v2/lapcompare", "ALO:999,NOR:22").get_json()["code"],
        )

    def test_every_telemetry_endpoint_refuses_the_same_missing_lap(self):
        for endpoint in ("/api/v2/lapcompare", "/api/v2/dominance", "/api/v2/liftcoast"):
            with self.subTest(endpoint=endpoint):
                response = self._raw_get(endpoint, "ALO:999,NOR:22")
                self.assertEqual(response.status_code, 422)
                self.assertEqual(response.get_json()["code"], "manual_lap_not_found")

    def test_a_malformed_lap_token_is_rejected_rather_than_read_as_fastest(self):
        for token in ("ALO:abc", "ALO:0", "ALO:-4"):
            with self.subTest(token=token):
                response = self._raw_get("/api/v2/lapcompare", f"{token},NOR:22")
                self.assertEqual(response.status_code, 400)
                self.assertEqual(response.get_json()["code"], "invalid_lap_number")

    def _resolve(self, lap_no, key):
        """Resolve through the real _lap_telemetry, with rows that can serve a trace."""
        telemetry = self.telemetry

        def get_telemetry(row):
            return telemetry[str(row["Driver"]).upper()]

        with patch.object(pd.Series, "get_telemetry", get_telemetry, create=True):
            return api_v2._lap_telemetry(self.session, "ALO", lap_no, key)

    def test_a_valid_manual_lap_still_resolves_to_exactly_that_lap(self):
        lap, tel = self._resolve(11, ("k", 1, "Q"))
        self.assertIsNotNone(tel)
        self.assertEqual(int(lap["LapNumber"]), 11)

    def test_no_lap_number_still_means_fastest(self):
        lap, tel = self._resolve(None, ("k", 2, "Q"))
        self.assertIsNotNone(tel)
        self.assertEqual(int(lap["LapNumber"]), 11)

    def test_a_refused_lap_is_never_cached_as_an_answer(self):
        api_v2._TEL_CACHE.clear()
        with self.assertRaises(Exception):
            api_v2._lap_telemetry(self.session, "ALO", 999, ("k", 3, "Q"))
        self.assertNotIn((("k", 3, "Q"), "ALO", 999), api_v2._TEL_CACHE)


if __name__ == "__main__":
    unittest.main()
