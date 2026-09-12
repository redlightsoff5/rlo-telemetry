"""Ranking by section: one lap per driver, the whole field, one piece of track.

Every lap here is synthetic and its section times are arithmetic: at a constant
speed v a section of L metres takes L / v, and the answer does not depend on
any modelling choice. The invariants that matter are the ones a real session
would only reveal as a wrong bar:

* a section is the SAME metres for everyone, carried onto each trace through
  the sector lines, and a section that starts on the start line starts where
  each trace starts — the bug the first run on real data found;
* nothing is ranked on a reading that cannot support it, and every exclusion
  says why;
* a section's name is its corners or its metres, never a guess;
* a difference below the measured resolution is flagged, not crowned.
"""

from __future__ import annotations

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
from comparison import ComparisonValidationError  # noqa: E402
from metrics import corner_windows, section_reading  # noqa: E402
from tests.telemetry_fixtures import FakeSession  # noqa: E402

RES = sr.SECTION_RANKING["resolution_s"]


def trace(*, lap_distance=4000.0, samples=801, kmh=216.0, start=0.0, speed_at=None,
          drop=None, sector_fractions=(0.35, 0.70), lap_start=100.0, sectors_sum_off=0.0):
    """A lap and its telemetry, with every landmark placed on purpose.

    ``speed_at(d)`` overrides the constant speed; ``drop`` removes samples in
    [a, b] to open a hole; ``sectors_sum_off`` makes the timing row disagree
    with itself by that many seconds.
    """
    dist = np.linspace(start, lap_distance, samples)
    speed = np.full_like(dist, kmh) if speed_at is None else np.array([speed_at(d) for d in dist])
    ms = np.clip(speed / 3.6, 1e-6, None)
    elapsed = np.concatenate([[0.0], np.cumsum(np.diff(dist) / ((ms[:-1] + ms[1:]) / 2))])
    keep = np.ones_like(dist, dtype=bool)
    if drop is not None:
        keep &= ~((dist > drop[0]) & (dist < drop[1]))
    angle = (dist - start) / (lap_distance - start) * 2 * np.pi
    tel = pd.DataFrame({
        "Distance": dist[keep],
        "Time": pd.to_timedelta(elapsed[keep], unit="s"),
        "SessionTime": pd.to_timedelta(lap_start + elapsed[keep], unit="s"),
        "Speed": speed[keep],
        "X": (np.cos(angle) * 10000.0)[keep],
        "Y": (np.sin(angle) * 6000.0)[keep],
    })
    lap_seconds = float(elapsed[-1])
    marks = [start + f * (lap_distance - start) for f in sector_fractions]
    s1 = float(np.interp(marks[0], dist, elapsed))
    s2 = float(np.interp(marks[1], dist, elapsed)) - s1
    s3 = lap_seconds - s1 - s2 + sectors_sum_off
    lap = pd.Series({
        "LapNumber": 7, "LapTime": pd.Timedelta(seconds=lap_seconds),
        "Sector1Time": pd.Timedelta(seconds=s1), "Sector2Time": pd.Timedelta(seconds=s2),
        "Sector3Time": pd.Timedelta(seconds=s3),
        "LapStartTime": pd.Timedelta(seconds=lap_start), "Compound": "SOFT",
    })
    return lap, tel


def car(driver, **kwargs):
    lap, tel = trace(**kwargs)
    return sr.car_from_lap(driver, lap, tel, info={"name": f"{driver} Driver", "team": f"{driver} Team",
                                                   "color": "#ff8700", "styleIndex": 0})


CORNERS = [
    {"number": 1, "label": "1", "distance": 500.0, "x": 1.0, "y": 1.0},
    {"number": 2, "label": "2", "distance": 900.0, "x": 2.0, "y": 2.0},
    {"number": 7, "label": "7", "distance": 2000.0, "x": 3.0, "y": 3.0},
    {"number": 20, "label": "20", "distance": 3300.0, "x": 4.0, "y": 4.0},
    {"number": 21, "label": "21", "distance": 3500.0, "x": 5.0, "y": 5.0},
]


# --------------------------------------------------------------------------- #
# Reading one section off one trace
# --------------------------------------------------------------------------- #
class SectionReadingTests(unittest.TestCase):
    def ch(self, **kwargs):
        c = car("ALO", **kwargs)
        return {"dist": c["dist"], "t": c["t"], "speed": c["speed"]}

    def test_a_constant_speed_section_takes_length_over_speed(self):
        reading = section_reading(self.ch(kmh=216.0), 1000.0, 1600.0)
        self.assertAlmostEqual(reading["seconds"], 600.0 / 60.0, places=3)
        self.assertAlmostEqual(reading["entrySpeed"], 216.0)
        self.assertAlmostEqual(reading["exitSpeed"], 216.0)
        self.assertAlmostEqual(reading["minSpeed"], 216.0)
        self.assertEqual(reading["boundaryErrorS"], 0.0)

    def test_a_section_the_trace_does_not_reach_is_not_read(self):
        self.assertIsNone(section_reading(self.ch(lap_distance=3000.0), 2800.0, 3200.0))

    def test_a_hole_inside_the_section_does_not_move_its_time(self):
        """Only the samples around each bound enter the time; the rest
        telescope away. The same lap with a 150 m hole in the middle of the
        section reads the same time."""
        braking = lambda d: 300.0 - 0.05 * max(0.0, d - 1000.0) if d < 3000 else 200.0  # noqa: E731
        whole = section_reading(self.ch(speed_at=braking), 1000.0, 1600.0)
        holed = section_reading(self.ch(speed_at=braking, drop=(1200.0, 1350.0)), 1000.0, 1600.0)
        self.assertAlmostEqual(whole["seconds"], holed["seconds"], places=3)

    def test_a_hole_at_a_bound_in_a_braking_zone_is_priced_and_one_on_a_straight_is_not(self):
        """The interpolation error bound is h²|a|/(8v³): zero at constant speed
        whatever the hole, large across a stop from high speed."""
        straight = section_reading(self.ch(kmh=250.0, drop=(960.0, 1040.0)), 1000.0, 1600.0)
        self.assertGreater(straight["boundaryGapM"], 70.0)
        self.assertAlmostEqual(straight["boundaryErrorS"], 0.0, places=6)

        stop = lambda d: max(60.0, 320.0 - 1.6 * max(0.0, d - 900.0))  # noqa: E731
        braking = section_reading(self.ch(speed_at=stop, drop=(950.0, 1050.0)), 1000.0, 1600.0)
        self.assertGreater(braking["boundaryErrorS"], sr.SECTION_RANKING["max_boundary_error_s"])


# --------------------------------------------------------------------------- #
# One lap, as arrays, and how a metre travels between laps
# --------------------------------------------------------------------------- #
class LapAndAlignmentTests(unittest.TestCase):
    def test_the_sector_lines_become_knots_on_the_car_own_axis(self):
        c = car("ALO", lap_distance=4000.0, start=0.4)
        self.assertEqual(len(c["knots"]), 4)
        self.assertAlmostEqual(c["knots"][0], 0.4)            # where the trace starts
        self.assertAlmostEqual(c["knots"][1], 0.4 + 0.35 * 3999.6, delta=0.2)
        self.assertAlmostEqual(c["knots"][2], 0.4 + 0.70 * 3999.6, delta=0.2)
        self.assertAlmostEqual(c["knots"][3], 4000.0)

    def test_a_timing_row_that_disagrees_with_itself_does_not_anchor(self):
        """Zandvoort 2026's race carries S1 session times 1.6 s off its own
        sector times. A row that does not add up is not an anchor."""
        c = car("ALO", sectors_sum_off=0.4)
        self.assertIsNone(c["knots"])
        self.assertIn("no suman", c["anchorNote"])

    def test_an_unusable_trace_is_not_a_car(self):
        lap, tel = trace()
        self.assertIsNone(sr.car_from_lap("ALO", lap, tel.iloc[:10]))
        self.assertIsNone(sr.car_from_lap("ALO", lap, tel.drop(columns=["Distance"])))
        flat = tel.assign(Distance=0.0)
        self.assertIsNone(sr.car_from_lap("ALO", lap, flat))

    def test_anchored_sector_lines_land_exactly_on_each_car_own_lines(self):
        """The whole point of the knots: a longer-measured lap carries the
        reference's S1 line onto its OWN S1 line, not onto the same metre."""
        ref = car("NOR", lap_distance=4000.0, kmh=230.0)
        other = car("ALO", lap_distance=4060.0, kmh=226.0, sector_fractions=(0.36, 0.69))
        for i in (1, 2):
            self.assertAlmostEqual(sr.to_car_metres(ref["knots"][i], other, ref), other["knots"][i], places=6)
        self.assertEqual(sr.alignment(other, ref), "anchored")

    def test_without_knots_a_metre_travels_as_a_fraction_of_the_lap(self):
        ref = car("NOR", lap_distance=4000.0)
        other = car("ALO", lap_distance=4040.0, sectors_sum_off=0.5)
        self.assertEqual(sr.alignment(other, ref), "fraction")
        self.assertAlmostEqual(sr.to_car_metres(2000.0, other, ref), 2020.0, places=6)

    def test_a_section_on_the_start_line_starts_where_every_trace_starts(self):
        """Regression. The first run on real data ranked 2 of 22 cars in
        Sector 1: the others' traces start 0.1-0.8 m into the lap, and a bound
        at exactly 0 m sat just before them."""
        ref = car("NOR", start=0.0)
        late = car("ALO", start=0.6)
        self.assertAlmostEqual(sr.to_car_metres(0.0, late, ref), 0.6)
        fraction_ref = car("NOR", start=0.0, sectors_sum_off=0.5)
        self.assertAlmostEqual(sr.to_car_metres(0.0, late, fraction_ref), 0.6)
        section = {"kind": "sector", "number": 1, "start": 0.0, "end": ref["knots"][1]}
        rows, excluded = sr.rank_section([ref, late], ref, section)
        self.assertEqual(len(rows), 2)
        self.assertEqual(excluded, [])


# --------------------------------------------------------------------------- #
# Sections and their names
# --------------------------------------------------------------------------- #
class SectionTests(unittest.TestCase):
    def setUp(self):
        self.ref = car("NOR", lap_distance=4000.0)
        self.catalogue = sr.section_catalogue(self.ref, CORNERS, "zandvoort")
        self.windows = corner_windows(CORNERS, 4000.0)

    def resolve(self, request):
        return sr.resolve_section(request, self.catalogue, self.ref, CORNERS)

    def test_the_catalogue_offers_the_official_sectors_and_one_window_per_corner(self):
        self.assertEqual([s["label"] for s in self.catalogue["sectors"]], ["Sector 1", "Sector 2", "Sector 3"])
        self.assertEqual([c["label"] for c in self.catalogue["corners"]], ["1", "2", "7", "20", "21"])
        self.assertEqual(self.catalogue["named"], [])

    def test_the_default_is_sector_one_and_says_it_is_the_default(self):
        section = self.resolve(None)
        self.assertEqual(section["title"], "Sector 1")
        self.assertTrue(section["default"])
        self.assertEqual(section["timeSource"], "timing")

    def test_without_sector_lines_the_default_is_the_first_corner(self):
        ref = car("NOR", sectors_sum_off=0.5)
        catalogue = sr.section_catalogue(ref, CORNERS)
        self.assertEqual(catalogue["sectors"], [])
        self.assertEqual(sr.resolve_section(None, catalogue, ref, CORNERS)["title"], "Sección T1")

    def test_no_sectors_and_no_corners_is_a_stated_refusal(self):
        ref = car("NOR", sectors_sum_off=0.5)
        with self.assertRaises(ComparisonValidationError) as raised:
            sr.resolve_section(None, sr.section_catalogue(ref, []), ref, [])
        self.assertEqual(raised.exception.code, "no_sections")

    def test_a_corner_pair_runs_from_the_first_window_to_the_last(self):
        section = self.resolve({"kind": "corners", "from": "20", "to": "21"})
        self.assertEqual(section["title"], "Sección T20–T21")
        self.assertEqual(section["label"], "T20–T21")
        self.assertEqual(section["start"], self.windows[3]["start"])
        self.assertEqual(section["end"], self.windows[4]["end"])
        self.assertEqual(section["cornersInside"], ["20", "21"])

    def test_a_single_corner_is_named_once(self):
        self.assertEqual(self.resolve({"kind": "corners", "from": "7", "to": "7"})["title"], "Sección T7")

    def test_a_backwards_pair_is_refused_not_turned_round(self):
        with self.assertRaises(ComparisonValidationError) as raised:
            self.resolve({"kind": "corners", "from": "21", "to": "20"})
        self.assertEqual(raised.exception.code, "invalid_section")
        self.assertEqual(raised.exception.status, 400)

    def test_a_corner_that_does_not_exist_is_refused_with_the_ones_that_do(self):
        with self.assertRaises(ComparisonValidationError) as raised:
            self.resolve({"kind": "corners", "from": "99", "to": "99"})
        self.assertEqual(raised.exception.code, "unknown_corner")
        self.assertEqual(raised.exception.details["valid"], ["1", "2", "7", "20", "21"])

    def test_a_range_is_named_by_its_metres_and_only_captioned_by_its_corners(self):
        """"No inventes nombres falsos": a range that happens to contain T20
        and T21 did not earn their name. It is a range."""
        section = self.resolve({"kind": "range", "start": 3200.0, "end": 3650.0, "domain": 4000.0})
        self.assertEqual(section["title"], "Sección 3200 m – 3650 m")
        self.assertEqual(section["cornersInside"], ["20", "21"])
        self.assertNotIn("T20", section["title"])

    def test_a_range_drawn_on_another_lap_travels_as_a_fraction_of_it(self):
        section = self.resolve({"kind": "range", "start": 1000.0, "end": 1500.0, "domain": 5000.0})
        self.assertAlmostEqual(section["start"], 800.0, places=1)
        self.assertAlmostEqual(section["end"], 1200.0, places=1)

    def test_a_malformed_range_is_refused(self):
        for request in ({"kind": "range", "start": 1500.0, "end": 1000.0, "domain": 4000.0},
                        {"kind": "range", "start": -10.0, "end": 400.0, "domain": 4000.0},
                        {"kind": "range", "start": 3900.0, "end": 4300.0, "domain": 4000.0}):
            with self.assertRaises(ComparisonValidationError):
                self.resolve(request)

    def test_a_section_shorter_than_its_boundary_error_is_refused(self):
        with self.assertRaises(ComparisonValidationError) as raised:
            self.resolve({"kind": "range", "start": 1000.0, "end": 1020.0, "domain": 4000.0})
        self.assertEqual(raised.exception.code, "section_too_short")

    def test_a_name_ships_only_with_a_source(self):
        named = {"zandvoort": [
            {"id": "sinsource", "name": "Sin fuente", "from": "20", "to": "21"},
            {"id": "arena", "name": "Arena", "from": "20", "to": "21", "source": "https://example.org/map"},
        ]}
        with patch.dict(sr.NAMED_SECTIONS, named, clear=True):
            catalogue = sr.section_catalogue(self.ref, CORNERS, "zandvoort")
            self.assertEqual([n["id"] for n in catalogue["named"]], ["arena"])
            section = sr.resolve_section({"kind": "named", "id": "arena"}, catalogue, self.ref, CORNERS)
        self.assertEqual(section["title"], "Sección Arena")
        self.assertEqual(section["cornerLabel"], "T20–T21")
        self.assertEqual(section["nameSource"], "https://example.org/map")

    def test_the_query_string_is_read_strictly(self):
        self.assertIsNone(sr.parse_section_request({}))
        self.assertEqual(sr.parse_section_request({"sector": "2"}), {"kind": "sector", "number": 2})
        self.assertEqual(sr.parse_section_request({"from": "7"}), {"kind": "corners", "from": "7", "to": "7"})
        self.assertEqual(sr.parse_section_request({"start": "10", "end": "90", "domain": "4000"}),
                         {"kind": "range", "start": 10.0, "end": 90.0, "domain": 4000.0})
        for bad in ({"sector": "4"}, {"sector": "x"}, {"start": "a", "end": "3"}):
            with self.assertRaises(ComparisonValidationError):
                sr.parse_section_request(bad)


# --------------------------------------------------------------------------- #
# The ranking
# --------------------------------------------------------------------------- #
class RankingTests(unittest.TestCase):
    def section(self, ref, start=1000.0, end=1600.0):
        return {"kind": "range", "start": start, "end": end}

    def test_quickest_first_with_the_gap_to_the_quickest(self):
        cars = [car("SLO", kmh=200.0), car("FAS", kmh=240.0), car("MID", kmh=220.0)]
        ref = sr.choose_reference(cars)
        self.assertEqual(ref["driver"], "FAS")
        rows, excluded = sr.rank_section(cars, ref, self.section(ref))
        self.assertEqual([r["driver"] for r in rows], ["FAS", "MID", "SLO"])
        self.assertEqual([r["rank"] for r in rows], [1, 2, 3])
        self.assertEqual(rows[0]["delta"], 0.0)
        self.assertAlmostEqual(rows[1]["seconds"], 600 / (220 / 3.6), places=2)
        self.assertAlmostEqual(rows[2]["delta"], 600 / (200 / 3.6) - 600 / (240 / 3.6), places=2)
        self.assertEqual(excluded, [])

    def test_a_gap_below_the_resolution_is_flagged_and_one_above_is_not(self):
        base = 600.0 / 60.0
        # Speeds giving +0.05 s and +0.15 s over 600 m.
        near = 600.0 / (base + 0.05) * 3.6
        far = 600.0 / (base + 0.15) * 3.6
        cars = [car("ONE", kmh=216.0), car("TWO", kmh=near), car("THR", kmh=far)]
        rows, _ = sr.rank_section(cars, sr.choose_reference(cars), self.section(None))
        flags = {r["driver"]: r["withinResolution"] for r in rows}
        self.assertEqual(flags, {"ONE": False, "TWO": True, "THR": False})
        self.assertLess(rows[1]["delta"], RES)
        self.assertGreater(rows[2]["delta"], RES)

    def test_ties_are_broken_the_same_way_every_time(self):
        cars = [car("ZZZ", kmh=216.0), car("AAA", kmh=216.0)]
        rows, _ = sr.rank_section(cars, sr.choose_reference(cars), self.section(None))
        self.assertEqual([r["driver"] for r in rows], ["AAA", "ZZZ"])

    def test_every_exclusion_says_why(self):
        ref = car("NOR", lap_distance=4000.0, kmh=230.0)
        short = car("SHO", lap_distance=3500.0)                # did not run the lap
        stop = lambda d: max(60.0, 320.0 - 1.6 * max(0.0, d - 900.0))  # noqa: E731
        holed = car("HOL", speed_at=stop, drop=(950.0, 1050.0))  # hole at a bound, braking
        cars = [ref, short, holed]
        rows, excluded = sr.rank_section(cars, ref, self.section(ref))
        codes = {e["driver"]: e["code"] for e in excluded}
        self.assertEqual(codes, {"SHO": "partial_trace", "HOL": "gap_at_boundary"})
        self.assertEqual([r["driver"] for r in rows], ["NOR"])
        for item in excluded:
            self.assertTrue(item["reason"].strip())
            self.assertIn("name", item)

    def test_a_sector_is_ranked_on_its_official_time(self):
        ref = car("NOR", kmh=230.0)
        other = car("ALO", kmh=226.0, lap_distance=4030.0)
        section = {"kind": "sector", "number": 2, "start": ref["knots"][1], "end": ref["knots"][2]}
        rows, _ = sr.rank_section([ref, other], ref, section)
        for row in rows:
            source = ref if row["driver"] == "NOR" else other
            self.assertEqual(row["timeSource"], "timing")
            self.assertAlmostEqual(row["seconds"], source["sectors"][1], places=3)
            # Anchored telemetry lands on the same number: the knots are the lines.
            self.assertAlmostEqual(row["telemetrySeconds"], row["seconds"], delta=0.002)

    def test_a_sector_without_an_official_time_is_left_out(self):
        ref = car("NOR")
        other = car("ALO")
        other["sectors"][1] = None
        section = {"kind": "sector", "number": 2, "start": ref["knots"][1], "end": ref["knots"][2]}
        rows, excluded = sr.rank_section([ref, other], ref, section)
        self.assertEqual([e["code"] for e in excluded], ["no_official_sector"])


class MapTests(unittest.TestCase):
    def test_the_outline_is_thinned_and_keeps_the_section_axis(self):
        ref = car("NOR", samples=3001)
        outline = sr.map_outline(ref)
        self.assertLessEqual(len(outline["x"]), sr.SECTION_RANKING["map_points"] + 2)
        self.assertEqual(outline["distance"][-1], round(ref["lapDistance"], 1))
        self.assertTrue(all(a <= b for a, b in zip(outline["distance"], outline["distance"][1:])))

    def test_the_red_run_on_the_map_is_exactly_the_section(self):
        """The map is highlighted from the points whose metres lie inside the
        section — the same metres the title quotes — and nothing else."""
        ref = car("NOR", samples=3001)
        outline = sr.map_outline(ref)
        start, end = 1000.0, 1600.0
        inside = [i for i, d in enumerate(outline["distance"]) if start <= d <= end]
        self.assertEqual(inside, list(range(inside[0], inside[-1] + 1)), "one unbroken run")
        step = outline["distance"][1] - outline["distance"][0]
        self.assertLessEqual(outline["distance"][inside[0]] - start, step)
        self.assertLessEqual(end - outline["distance"][inside[-1]], step)

    def test_no_position_data_means_no_map_rather_than_a_fake_one(self):
        lap, tel = trace()
        c = sr.car_from_lap("NOR", lap, tel.drop(columns=["X", "Y"]))
        self.assertIsNone(sr.map_outline(c))


# --------------------------------------------------------------------------- #
# The endpoint
# --------------------------------------------------------------------------- #
class Laps(pd.DataFrame):
    @property
    def _constructor(self):
        return Laps

    def pick_drivers(self, abbr):
        return Laps(self[self["Driver"].astype(str).str.upper() == abbr])


class EndpointTests(unittest.TestCase):
    def setUp(self):
        self.app = Flask(__name__)
        self.app.register_blueprint(api_v2.bp)
        self.client = self.app.test_client()
        core._PAYLOAD_CACHE.clear()
        api_v2._TEL_CACHE.clear()
        self.laps = {}
        for driver, kmh in (("NOR", 230.0), ("ALO", 226.0)):
            lap, tel = trace(kmh=kmh)
            lap = lap.copy()
            lap["Driver"] = driver
            self.laps[driver] = (lap, tel)
        session = FakeSession()
        session.laps = Laps([self.laps["NOR"][0], self.laps["ALO"][0],
                             pd.Series({"Driver": "GHO", "LapNumber": 1, "LapTime": pd.NaT})])
        self.session = session
        self.ctx = {
            "session": session, "df": pd.DataFrame({"Driver": ["NOR", "ALO", "GHO"]}),
            "kind": "quali", "year": 2026, "round": 12, "code": "Q",
            "colors": {"NOR": {"color": "#ff8700", "styleIndex": 0},
                       "ALO": {"color": "#00a19b", "styleIndex": 0}},
            "meta": {"year": 2026, "round": 12, "session": "Q",
                     "event": "Dutch Grand Prix", "location": "Zandvoort"},
        }

    def _lap_telemetry(self, _session, abbr, lap_no, _key):
        hit = self.laps.get(abbr)
        return hit if hit else (None, None)

    def get(self, **query):
        with (
            patch.object(api_v2, "_prepare", return_value=(self.ctx, None)),
            patch.object(api_v2, "_lap_telemetry", side_effect=self._lap_telemetry),
            patch.object(api_v2, "_corners", return_value=CORNERS),
        ):
            return self.client.get("/api/v2/sectionranking",
                                   query_string={"year": 2026, "round": 12, "session": "Q", **query})

    def test_the_field_is_ranked_and_the_car_with_no_lap_is_named(self):
        response = self.get(**{"from": "20", "to": "21"})
        self.assertEqual(response.status_code, 200, response.get_data(as_text=True))
        body = response.get_json()
        self.assertEqual(body["section"]["title"], "Sección T20–T21")
        self.assertEqual([r["driver"] for r in body["rows"]], ["NOR", "ALO"])
        self.assertEqual(body["counts"], {"ranked": 2, "excluded": 1, "drivers": 3})
        ghost = body["excluded"][0]
        self.assertEqual((ghost["driver"], ghost["code"]), ("GHO", "no_lap"))
        self.assertEqual(ghost["reason"], "Sin vuelta cronometrada en esta sesión")
        for key in ("map", "corners", "catalogue", "methodology", "resolution", "reference", "event"):
            self.assertIn(key, body)
        self.assertEqual(body["resolution"], RES)

    def test_the_default_section_is_sector_one_on_the_official_time(self):
        body = self.get().get_json()
        self.assertEqual(body["section"]["title"], "Sector 1")
        self.assertTrue(all(r["timeSource"] == "timing" for r in body["rows"]))

    def test_a_refused_section_is_an_error_with_a_code_and_is_not_cached(self):
        response = self.get(**{"from": "99"})
        self.assertEqual(response.status_code, 422)
        self.assertEqual(response.get_json()["code"], "unknown_corner")
        self.assertEqual(len(core._PAYLOAD_CACHE), 0)

    def test_an_unknown_lap_rule_is_a_bad_request(self):
        self.assertEqual(self.get(rule="best").status_code, 400)

    def test_the_representative_rule_goes_through_the_canonical_resolver(self):
        calls = []

        def resolve(_session, ref):
            calls.append((ref.driver, ref.selection_rule))
            if ref.driver not in self.laps:
                raise ComparisonValidationError("sin vuelta representativa",
                                                code="representative_lap_not_found")
            return self.laps[ref.driver][0]

        with patch.object(api_v2, "_resolve_lap", side_effect=resolve):
            body = self.get(rule="representative", **{"from": "7"}).get_json()
        self.assertIn(("NOR", "representative"), calls)
        self.assertEqual(body["rule"], "representative")
        self.assertEqual(len(body["rows"]), 2)
        # A driver the canonical resolver refuses is left out with ITS reason.
        self.assertEqual([e["driver"] for e in body["excluded"]], ["GHO"])
        self.assertIn("representativa", body["excluded"][0]["reason"])


if __name__ == "__main__":
    unittest.main()
