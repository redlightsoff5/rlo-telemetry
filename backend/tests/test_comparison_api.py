"""Contract and result-cache tests for POST /api/v2/telemetry/compare."""

from __future__ import annotations

import sys
import unittest
from pathlib import Path
from unittest.mock import patch

from flask import Flask

BACKEND = Path(__file__).resolve().parents[1]
if str(BACKEND) not in sys.path:
    sys.path.insert(0, str(BACKEND))

import api_v2  # noqa: E402
import core  # noqa: E402
from comparison import ComparisonResult  # noqa: E402


class FinishedSession:
    date = None


class StubService:
    def __init__(self):
        self.calls = 0

    def compare(self, request_model):
        self.calls += 1
        reference = request_model.reference
        series_id = (
            f"{reference.session_ref.year}:{reference.session_ref.event_key}:"
            f"r{reference.session_ref.round}:{reference.session_ref.session}:{reference.driver}:1"
        )
        return ComparisonResult({
            "schemaVersion": "2.0",
            "referenceSeriesId": series_id,
            "series": [{"id": series_id}],
            "performance": {
                "processingMs": 12.3,
                "resultCacheHit": False,
                "sessionLoadCalls": 2,
                "sessionsLoaded": 2,
                "sessionCacheHits": 0,
                "sessionCacheUpgrades": 0,
            },
        }, [FinishedSession()])


class ComparisonApiTests(unittest.TestCase):
    def setUp(self):
        self.app = Flask(__name__)
        self.app.register_blueprint(api_v2.bp)
        self.client = self.app.test_client()
        core._PAYLOAD_CACHE.clear()
        self.service = StubService()
        self.request = {
            "reference": {
                "year": 2026, "eventKey": "zandvoort", "round": 5,
                "session": "Q", "driver": "ALO", "selectionRule": "fastest",
            },
            "comparisons": [{
                "year": 2025, "eventKey": "zandvoort", "round": 15,
                "session": "Q", "driver": "ALO", "selectionRule": "fastest",
            }],
        }

    def test_post_contract_and_result_cache(self):
        with patch.object(api_v2, "_COMPARISON_SERVICE", self.service):
            first = self.client.post("/api/v2/telemetry/compare", json=self.request)
            second = self.client.post("/api/v2/telemetry/compare", json=self.request)
        self.assertEqual(first.status_code, 200)
        self.assertEqual(second.status_code, 200)
        self.assertEqual(self.service.calls, 1)
        self.assertFalse(first.get_json()["performance"]["resultCacheHit"])
        cached = second.get_json()["performance"]
        self.assertTrue(cached["resultCacheHit"])
        self.assertEqual(cached["sessionLoadCalls"], 0)
        self.assertEqual(cached["sessionsLoaded"], 0)
        self.assertEqual(cached["cachedProcessingMs"], 12.3)

    def test_invalid_manual_lap_contract_fails_before_service(self):
        self.request["reference"]["selectionRule"] = "manual"
        with patch.object(api_v2, "_COMPARISON_SERVICE", self.service):
            response = self.client.post("/api/v2/telemetry/compare", json=self.request)
        self.assertEqual(response.status_code, 400)
        self.assertEqual(response.get_json()["code"], "invalid_lapNumber")
        self.assertEqual(self.service.calls, 0)


if __name__ == "__main__":
    unittest.main()
