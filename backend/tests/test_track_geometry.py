"""Corners read off the lap, when the circuit does not publish any.

The bug this covers: a session whose circuit FastF1 has no corner table for
produced no corner windows, therefore no partition, therefore a dominance map
that answered HTTP 200 with zero segments — which the page rendered as
"0 de 0 tramos con ganador", a sentence that looks like a measurement and is
the absence of one.

Two rules are pinned here. A partition derived from curvature must behave
exactly like a published one — tiling the lap, no overlaps, same machinery
downstream. And it must never claim to be one: no T-numbers, and provenance
that says derived_geometry all the way out to the CSV.
"""

from __future__ import annotations

import math
import sys
import unittest
from pathlib import Path
from unittest.mock import patch

import numpy as np
import pandas as pd
from flask import Flask

BACKEND = Path(__file__).resolve().parents[1]
if str(BACKEND) not in sys.path:
    sys.path.insert(0, str(BACKEND))

import api_v2  # noqa: E402
import core  # noqa: E402
import section_ranking as sr  # noqa: E402
import track_geometry as tg  # noqa: E402
from comparison import ComparisonValidationError  # noqa: E402
from metrics import corner_windows, lap_segments  # noqa: E402
from tests.telemetry_fixtures import FakeSession  # noqa: E402
from tests.test_section_ranking import CORNERS, Laps, stadium_xy, trace  # noqa: E402


# An 80 m radius is what an F1 corner actually is — 0.0125 rad/m, comfortably
# above the 0.008 a bend has to reach. The 400 m sweep the section-ranking
# fixtures use is not a corner and the detector is right to ignore it.
CORNER_RADIUS = 80.0


def stadium_reference(driver="REF", lap_distance=4000.0, radius=CORNER_RADIUS, **kwargs):
    lap, tel = trace(lap_distance=lap_distance, samples=1601, shape="stadium",
                     shape_radius=radius, **kwargs)
    return sr.car_from_lap(driver, lap, tel)


def straight_length(lap_distance=4000.0, radius=CORNER_RADIUS):
    return (lap_distance - 2 * math.pi * radius) / 2.0


class CurvatureTests(unittest.TestCase):
    def test_a_straight_has_no_curvature_and_a_bend_has_the_curvature_of_its_radius(self):
        """The stadium lap is two dead-straight sides and two semicircles, so
        the answer is known before it is measured: 0 on the straights and
        1/radius round the ends."""
        ref = stadium_reference()
        centres, kappa = tg.curvature(ref["dist"], ref["x"], ref["y"])
        edge = straight_length()
        straight = kappa[(centres > 100) & (centres < edge - 100)]
        bend = kappa[(centres > edge + 60) & (centres < 2000 - 60)]
        self.assertLess(float(np.max(straight)), 0.0008, "a straight does not turn")
        self.assertAlmostEqual(float(np.median(bend)), 1 / CORNER_RADIUS, delta=0.002)

    def test_a_lap_without_position_has_no_curvature_to_read(self):
        lap, tel = trace(shape="stadium", shape_radius=CORNER_RADIUS)
        blind = sr.car_from_lap("REF", lap, tel.drop(columns=["X", "Y"]))
        centres, kappa = tg.curvature(blind["dist"], blind["x"], blind["y"])
        self.assertIsNone(centres)
        self.assertIsNone(kappa)
        self.assertEqual(tg.derived_corners(blind), [])


class DerivedCornerTests(unittest.TestCase):
    def test_the_bends_of_the_lap_are_found_and_the_straights_are_not(self):
        """Two semicircles, two straights: two corners, both in the bends."""
        ref = stadium_reference()
        found = tg.derived_corners(ref)
        self.assertEqual(len(found), 2, [c["distance"] for c in found])
        edge = straight_length()
        arc = math.pi * CORNER_RADIUS
        for corner, span in zip(found, [(edge, edge + arc), (2 * edge + arc, 4000.0)]):
            self.assertGreaterEqual(corner["distance"], span[0] - 60)
            self.assertLessEqual(corner["distance"], span[1] + 60)
            self.assertAlmostEqual(corner["curvature"], 1 / CORNER_RADIUS, delta=0.004)

    def test_a_derived_corner_never_carries_an_official_number(self):
        ref = stadium_reference()
        found = tg.derived_corners(ref)
        for index, corner in enumerate(found, start=1):
            self.assertTrue(corner["derived"])
            self.assertEqual(corner["label"], str(index), "an index into this lap")
            self.assertEqual(corner["number"], index)

    def test_the_source_of_a_corner_list_is_readable_without_guessing(self):
        ref = stadium_reference()
        self.assertEqual(tg.corner_source(CORNERS), "official")
        self.assertEqual(tg.corner_source([]), "none")
        self.assertEqual(tg.corner_source(tg.derived_corners(ref)), "derived")

    def test_a_wobble_is_not_a_corner_up_to_the_noise_it_was_measured_for(self):
        """The floor exists because position data is noisy: without it a
        straight grows a corner every few hundred metres.

        How much noise it survives is measured rather than assumed. At 0.10 m
        of per-sample scatter the two real bends come back and nothing else
        does, on every seed; at 0.20 m the straights start sprouting corners.
        Real traces sit inside that limit — the blind test against twelve
        published corner tables found one false corner in 144."""
        base = stadium_reference()
        for seed in range(5):
            rng = np.random.default_rng(seed)
            ref = dict(base)
            # X/Y arrive in tenths of a metre, so 1.0 here is 0.10 m.
            ref["x"] = base["x"] + rng.normal(0, 1.0, base["x"].size)
            ref["y"] = base["y"] + rng.normal(0, 1.0, base["y"].size)
            self.assertEqual(len(tg.derived_corners(ref)), 2,
                             f"seed {seed}: noise invented corners")

    def test_beyond_that_noise_it_is_known_to_invent_corners(self):
        """Stated as a limit rather than left to be discovered: this is a
        curvature detector on public position data, and there is a level of
        scatter above which it is not usable."""
        base = stadium_reference()
        rng = np.random.default_rng(0)
        ref = dict(base)
        ref["x"] = base["x"] + rng.normal(0, 4.0, base["x"].size)
        ref["y"] = base["y"] + rng.normal(0, 4.0, base["y"].size)
        self.assertGreater(len(tg.derived_corners(ref)), 2)


class DerivedPartitionTests(unittest.TestCase):
    """A derived partition has to behave exactly like a published one."""

    def setUp(self):
        self.ref = stadium_reference()
        self.corners = tg.derived_corners(self.ref)
        self.catalogue = sr.segment_catalogue(self.ref, self.corners, None, cars=[self.ref])

    def test_it_tiles_the_lap_with_no_gaps_and_no_overlaps(self):
        pieces = sorted([s for s in self.catalogue["segments"]
                         if s["type"] in ("corner", "straight")], key=lambda s: s["start"])
        self.assertTrue(pieces)
        self.assertEqual(pieces[0]["start"], 0.0)
        self.assertAlmostEqual(pieces[-1]["end"], self.ref["lapDistance"], places=1)
        for first, second in zip(pieces, pieces[1:]):
            self.assertAlmostEqual(first["end"], second["start"], places=6)
        self.assertAlmostEqual(sum(p["length"] for p in pieces),
                               self.ref["lapDistance"], places=1)

    def test_a_corner_window_reaching_the_line_leaves_no_zero_metre_tramo(self):
        """Regression. On Madrid 2026 the last derived corner's window ran to
        the line; its end was rounded to a tenth and the lap length was not,
        so the partition grew a 0.04 m tramo that the page listed as
        "Tramo D17 → meta · 0 m · sin datos"."""
        lap = 5328.14
        corners = [{"number": 1, "label": "1", "distance": 2000.0},
                   {"number": 2, "label": "2", "distance": 5250.0}]
        pieces = lap_segments(corner_windows(corners, lap), lap)
        self.assertTrue(all(float(p["end"]) - float(p["start"]) > 0.05 for p in pieces),
                        [(p["start"], p["end"]) for p in pieces])
        self.assertEqual(pieces[-1]["kind"], "corner", "the lap ends inside the corner")
        self.assertAlmostEqual(float(pieces[-1]["end"]), lap, delta=0.05)
        # A real gap to the line is still a tramo.
        early = lap_segments(corner_windows([{"number": 1, "label": "1", "distance": 2000.0}],
                                            lap), lap)
        self.assertEqual(early[-1]["kind"], "link")
        self.assertGreater(float(early[-1]["end"]) - float(early[-1]["start"]), 3000)

    def test_the_names_say_they_were_derived(self):
        corners = [s for s in self.catalogue["segments"] if s["type"] == "corner"]
        self.assertTrue(corners)
        for segment in corners:
            self.assertTrue(segment["name"].startswith("Curva derivada "), segment["name"])
            self.assertTrue(segment["id"].startswith("corner:d"), segment["id"])
            self.assertTrue(segment["label"].startswith("D"))
            self.assertNotIn("Curva T", segment["name"])
            self.assertTrue(segment["derived"])
            self.assertIn("derived_geometry", segment["provenance"])
        for segment in self.catalogue["segments"]:
            if segment["type"] == "straight" and segment.get("fromCorner"):
                self.assertIn("D", segment["label"], segment["label"])
                self.assertNotIn("T", segment["label"])

    def test_the_catalogue_says_where_its_geometry_came_from(self):
        self.assertEqual(self.catalogue["geometry"]["source"], "derived")
        self.assertIn("derived_geometry", self.catalogue["geometry"]["label"])
        official = sr.segment_catalogue(self.ref, CORNERS, None, cars=[self.ref])
        self.assertEqual(official["geometry"]["source"], "official")
        self.assertNotIn("derived", official["geometry"]["label"])
        for segment in official["segments"]:
            if segment["type"] == "corner":
                self.assertTrue(segment["name"].startswith("Curva T"))
                self.assertIsNone(segment.get("derived"))

    def test_official_geometry_is_preferred_whenever_it_exists(self):
        """The hierarchy, pinned: a published table is never replaced by a
        reading of one lap."""
        self.assertEqual(sr.effective_corners(self.ref, CORNERS), CORNERS)
        fallback = sr.effective_corners(self.ref, [])
        self.assertTrue(fallback and all(c.get("derived") for c in fallback))
        self.assertEqual(sr.effective_corners(self.ref, None),
                         tg.derived_corners(self.ref))

    def test_a_lap_with_no_position_at_all_yields_no_partition(self):
        lap, tel = trace(shape="stadium", shape_radius=CORNER_RADIUS)
        blind = sr.car_from_lap("REF", lap, tel.drop(columns=["X", "Y"]))
        catalogue = sr.segment_catalogue(blind, sr.effective_corners(blind, []), None,
                                         cars=[blind])
        self.assertEqual(catalogue["geometry"]["source"], "none")
        self.assertEqual([s for s in catalogue["segments"]
                          if s["type"] in ("corner", "straight")], [])


class ZeroSegmentTests(unittest.TestCase):
    """22 drivers and 0 segments must never be a successful analysis."""

    def setUp(self):
        self.app = Flask(__name__)
        self.app.register_blueprint(api_v2.bp)
        self.client = self.app.test_client()
        core._PAYLOAD_CACHE.clear()
        api_v2._TEL_CACHE.clear()
        self.laps = {}
        rows = []
        for index, driver in enumerate(("NOR", "PIA", "VER")):
            for number in (5, 6, 7):
                lap, tel = trace(kmh=214.0 + index + number * 0.1, shape="stadium",
                                 samples=1601, shape_radius=CORNER_RADIUS)
                lap = lap.copy()
                lap["Driver"] = driver
                lap["LapNumber"] = number
                self.laps[(driver, number)] = (lap, tel)
                rows.append(lap)
        session = FakeSession()
        session.laps = Laps(rows)
        self.session = session
        self.ctx = {
            "session": session,
            "df": pd.DataFrame({"Driver": ["NOR", "PIA", "VER"]}),
            "kind": "quali", "year": 2026, "round": 12, "code": "Q",
            "colors": {d: {"color": "#ff8700", "styleIndex": 0} for d in ("NOR", "PIA", "VER")},
            "meta": {"year": 2026, "round": 12, "session": "Q",
                     "event": "Nuevo Gran Premio", "location": "Circuito Nuevo"},
        }

    def _lap_telemetry(self, _session, abbr, lap_no, _key):
        return self.laps.get((abbr, lap_no or 5), (None, None))

    def get(self, corners, drop_position=False, **query):
        frame = pd.DataFrame([{"Driver": d, "LapNumber": n, "secs": 80.0 + n,
                               "isPit": False, "isDeleted": False, "isNeutral": False,
                               "hasYellow": False, "tyreAge": n}
                              for d in ("NOR", "PIA", "VER") for n in (5, 6, 7)])

        self.telemetry_calls = 0

        def telemetry(session, abbr, lap_no, key):
            self.telemetry_calls += 1
            lap, tel = self._lap_telemetry(session, abbr, lap_no, key)
            if tel is not None and drop_position:
                tel = tel.drop(columns=["X", "Y"])
            return lap, tel

        with (
            patch.object(api_v2, "_prepare", return_value=(self.ctx, None)),
            patch.object(api_v2, "_lap_telemetry", side_effect=telemetry),
            patch.object(api_v2, "_corners", return_value=corners),
            patch.object(api_v2, "lap_frame", return_value=frame),
            patch.object(api_v2, "clean_laps", return_value=(frame, {})),
        ):
            return self.client.get("/api/v2/segmentdominance",
                                   query_string={"year": 2026, "round": 12,
                                                 "session": "Q", **query})

    def test_a_circuit_with_no_corner_table_still_gets_the_field_view(self):
        """The contestedness of the full field survives a derived partition —
        correlation 0.77 with the official answer across 16 sessions — so it is
        served, carrying its confidence."""
        response = self.get([])
        self.assertEqual(response.status_code, 200, response.get_data(as_text=True))
        body = response.get_json()
        self.assertGreater(len(body["segments"]), 0, "never a zero-segment success")
        self.assertEqual(body["segmentGeometry"]["source"], "derived")
        self.assertEqual(body["segmentGeometry"]["status"], "derived_low_confidence")
        total = (body["metres"]["won"] + body["metres"]["tie"]
                 + body["metres"]["unavailable"])
        self.assertAlmostEqual(total, body["metres"]["lap"], delta=0.5)
        self.assertIn("derived_geometry", body["methodology"]["source"])

    def test_the_driver_map_is_refused_on_derived_geometry(self):
        """Who dominates the lap changed in 2-4 of 16 sessions when the table
        was hidden, and nothing available at request time says which. A
        confident map on that basis is the thing this refuses to draw."""
        response = self.get([], drivers="NOR,PIA")
        self.assertEqual(response.status_code, 422)
        body = response.get_json()
        self.assertEqual(body["code"], "derived_geometry_low_confidence")
        self.assertIn("ranking por tramo", body["error"],
                      "the refusal points at what IS available")
        self.assertEqual(body["details"]["geometry"]["status"], "derived_low_confidence")
        self.assertEqual(self.telemetry_calls, 0,
                         "refused before a single lap of telemetry is loaded")

    def test_the_driver_map_still_works_with_the_published_table(self):
        response = self.get(CORNERS, drivers="NOR,PIA")
        self.assertEqual(response.status_code, 200, response.get_data(as_text=True))
        body = response.get_json()
        self.assertEqual(body["segmentGeometry"]["status"], "official")
        self.assertGreater(len(body["segments"]), 0)
        self.assertNotIn("derived_geometry", body["methodology"]["source"])

    def test_no_corner_table_and_no_position_is_a_stated_refusal(self):
        response = self.get([], drop_position=True)
        self.assertEqual(response.status_code, 422)
        body = response.get_json()
        self.assertEqual(body["code"], "no_segment_geometry")
        self.assertIn("segmentación", body["error"])
        self.assertEqual(body["details"]["geometry"]["source"], "none")
        self.assertEqual(body["details"]["geometry"]["status"], "unavailable")

    def test_drivers_without_segments_is_never_a_successful_analysis(self):
        """The invariant the bug broke, stated directly, in every mode and
        every geometry state."""
        for corners, drop, drivers in (([], True, None), ([], True, "NOR,PIA"),
                                       ([], False, None), ([], False, "NOR,PIA"),
                                       (CORNERS, False, None), (CORNERS, False, "NOR,PIA")):
            query = {"drivers": drivers} if drivers else {}
            response = self.get(corners, drop_position=drop, **query)
            if response.status_code == 200:
                body = response.get_json()
                self.assertFalse(body["counts"]["drivers"] > 0
                                 and body["counts"]["segments"] == 0,
                                 f"drivers > 0 with segments == 0 returned 200 "
                                 f"({len(corners)} corners, drop={drop}, drivers={drivers})")

    def test_a_refusal_is_not_cached_as_an_answer(self):
        self.get([], drop_position=True)
        self.get([], drivers="NOR,PIA")
        self.assertEqual(len(core._PAYLOAD_CACHE), 0)

    def test_the_status_vocabulary_has_exactly_three_states(self):
        """No `derived_good`: nothing measurable without the published table
        predicts whether a derived partition reaches the same conclusion."""
        self.assertEqual(set(tg.GEOMETRY_STATUS.values()),
                         {"official", "derived_low_confidence", "unavailable"})
        self.assertEqual(tg.geometry_status(CORNERS), "official")
        self.assertEqual(tg.geometry_status([]), "unavailable")
        self.assertEqual(tg.geometry_status(tg.derived_corners(stadium_reference())),
                         "derived_low_confidence")

    def test_the_cache_cannot_serve_one_circuit_for_another(self):
        """A 0-segment result caused by cache identity would be worse than
        missing geometry, so the key is checked directly."""
        keys = set()
        for year, rnd, code, drivers in ((2026, 12, "Q", "NOR,PIA"),
                                         (2026, 13, "Q", "NOR,PIA"),
                                         (2026, 12, "R", "NOR,PIA"),
                                         (2026, 12, "Q", "NOR,VER"),
                                         (2026, 12, "Q", None)):
            query = f"year={year}&round={rnd}&session={code}"
            if drivers:
                query += f"&drivers={drivers}"
            with self.app.test_request_context(f"/api/v2/segmentdominance?{query}"):
                keys.add(api_v2._cache_key("dominance"))
        self.assertEqual(len(keys), 5, keys)
        for key in keys:
            self.assertIn("year=", key)
            self.assertIn("round=", key)
            self.assertIn("session=", key)


if __name__ == "__main__":
    unittest.main()
