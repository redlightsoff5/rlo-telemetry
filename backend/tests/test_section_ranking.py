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
from comparison import ComparisonValidationError  # noqa: E402
from metrics import corner_windows, section_reading  # noqa: E402
from tests.telemetry_fixtures import FakeSession  # noqa: E402

RES = sr.SECTION_RANKING["resolution_s"]


def stadium_xy(dist, lap_distance=4000.0, radius=400.0):
    """X/Y for a lap shaped like a running track: two dead-straight sides and
    two semicircles, and a path whose length IS the distance axis. A piece of it
    therefore either measures straight or measurably does not, which is what the
    naming of a straight turns on.

    Returned in tenths of a metre, the units FastF1 publishes position in.
    """
    straight = (float(lap_distance) - 2 * math.pi * radius) / 2.0
    out = []
    for value in np.asarray(dist, dtype=float):
        s = float(value) % float(lap_distance)
        if s < straight:
            x, y = s, 0.0
        elif s < straight + math.pi * radius:
            a = (s - straight) / radius
            x, y = straight + radius * math.sin(a), radius - radius * math.cos(a)
        elif s < 2 * straight + math.pi * radius:
            x, y = straight - (s - straight - math.pi * radius), 2 * radius
        else:
            a = (s - 2 * straight - math.pi * radius) / radius
            x, y = -radius * math.sin(a), radius + radius * math.cos(a)
        out.append((x * 10.0, y * 10.0))
    return np.asarray(out)


def trace(*, lap_distance=4000.0, samples=801, kmh=216.0, start=0.0, speed_at=None,
          drop=None, sector_fractions=(0.35, 0.70), lap_start=100.0, sectors_sum_off=0.0,
          shape="ellipse", shape_radius=400.0):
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
    if shape == "stadium":
        xy = stadium_xy(dist, lap_distance, radius=shape_radius)
        px, py = xy[:, 0], xy[:, 1]
    else:
        angle = (dist - start) / (lap_distance - start) * 2 * np.pi
        px, py = np.cos(angle) * 10000.0, np.sin(angle) * 6000.0
    tel = pd.DataFrame({
        "Distance": dist[keep],
        "Time": pd.to_timedelta(elapsed[keep], unit="s"),
        "SessionTime": pd.to_timedelta(lap_start + elapsed[keep], unit="s"),
        "Speed": speed[keep],
        "X": px[keep],
        "Y": py[keep],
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

# Five corners placed on the two bends of the stadium lap, so that the pieces
# between them are one true straight, one bend nobody would call a straight,
# and the two halves of the start/finish straight.
STADIUM_CORNERS = [
    {"number": n, "label": str(n), "distance": d, "x": float(n), "y": float(n)}
    for n, d in enumerate((1000.0, 1400.0, 1800.0, 3000.0, 3300.0), start=1)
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
        self.assertIn("do not add up", c["anchorNote"])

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
        section = {"type": "sector", "number": 1, "start": 0.0, "end": ref["knots"][1]}
        rows, excluded = sr.rank_section([ref, late], ref, section)
        self.assertEqual(len(rows), 2)
        self.assertEqual(excluded, [])


# --------------------------------------------------------------------------- #
# The segment catalogue: what exists, where it starts and ends, what it is called
# --------------------------------------------------------------------------- #
class CatalogueTests(unittest.TestCase):
    def setUp(self):
        self.ref = car("NOR", lap_distance=4000.0)
        self.catalogue = sr.segment_catalogue(self.ref, CORNERS, "zandvoort")
        self.windows = corner_windows(CORNERS, 4000.0)

    def ids(self, kind=None):
        return [s["id"] for s in self.catalogue["segments"] if kind is None or s["type"] == kind]

    def test_one_entry_per_sector_per_corner_and_per_piece_between_corners(self):
        self.assertEqual(self.ids("sector"), ["sector:1", "sector:2", "sector:3"])
        self.assertEqual(self.ids("corner"),
                         ["corner:1", "corner:2", "corner:7", "corner:20", "corner:21"])
        self.assertEqual(self.ids("straight"),
                         ["straight:sf-1", "straight:2-7", "straight:7-20", "straight:21-sf"])
        self.assertEqual([s["name"] for s in self.catalogue["segments"] if s["type"] == "straight"],
                         ["Straight S/F → T1", "Straight T2 → T7", "Straight T7 → T20", "Straight T21 → S/F"])
        self.assertEqual(self.ids("named"), [])

    def test_every_entry_carries_metres_a_fraction_a_name_and_where_it_came_from(self):
        for segment in self.catalogue["segments"]:
            for key in ("id", "type", "name", "label", "start", "end", "length",
                        "startFraction", "endFraction", "provenance", "timeSource", "rankable"):
                self.assertIn(key, segment, segment["id"])
            self.assertTrue(str(segment["provenance"]).strip(), segment["id"])
            self.assertAlmostEqual(segment["length"], segment["end"] - segment["start"], places=1)
            self.assertAlmostEqual(segment["startFraction"], segment["start"] / 4000.0, places=4)
            self.assertAlmostEqual(segment["endFraction"], segment["end"] / 4000.0, places=4)

    def test_corners_and_straights_cover_the_whole_lap_exactly_once(self):
        """The partition is metrics.lap_segments, not a second one built here:
        no overlap and no hole, which is what makes a future dominance map add
        up to a lap instead of to most of one."""
        pieces = sorted([s for s in self.catalogue["segments"] if s["type"] in ("corner", "straight")],
                        key=lambda s: s["start"])
        self.assertEqual(pieces[0]["start"], 0.0)
        self.assertAlmostEqual(pieces[-1]["end"], self.ref["lapDistance"], places=1)
        for first, second in zip(pieces, pieces[1:]):
            self.assertAlmostEqual(first["end"], second["start"], places=6,
                                   msg=f"{first['id']} → {second['id']}")
        self.assertAlmostEqual(sum(p["length"] for p in pieces), self.ref["lapDistance"], places=1)

    def test_a_corner_segment_is_exactly_its_window_from_the_corner_table(self):
        for window in self.windows:
            entry = next(s for s in self.catalogue["segments"] if s["id"] == f"corner:{window['label']}")
            self.assertEqual((entry["start"], entry["end"]), (window["start"], window["end"]))
            self.assertEqual(entry["name"], f"Turn {window['label']}")

    def test_a_straight_runs_from_one_window_edge_to_the_next_and_touches_neither(self):
        """The one boundary rule between the two kinds: a straight begins where
        a corner window ends, to the metre, and contains no corner."""
        for entry in self.catalogue["segments"]:
            if entry["type"] != "straight":
                continue
            if entry.get("fromCorner"):
                before = next(w for w in self.windows if str(w["label"]) == entry["fromCorner"])
                self.assertEqual(entry["start"], before["end"])
            if entry.get("toCorner"):
                after = next(w for w in self.windows if str(w["label"]) == entry["toCorner"])
                self.assertEqual(entry["end"], after["start"])
            for corner in CORNERS:
                self.assertFalse(entry["start"] < corner["distance"] < entry["end"],
                                 f"{entry['id']} contains T{corner['label']}")

    def test_the_official_sectors_overlap_the_partition_on_purpose(self):
        """Two complete ways of cutting the same lap, not one cut twice. The
        sectors tile it, the corners and straights tile it, and their edges do
        not line up — so an overlap between a sector and a corner is intended,
        while an overlap INSIDE the partition is the bug the test above finds."""
        sectors = [s for s in self.catalogue["segments"] if s["type"] == "sector"]
        self.assertAlmostEqual(sum(s["length"] for s in sectors), self.ref["lapDistance"], places=1)
        edges = {s["start"] for s in sectors} | {s["end"] for s in sectors}
        pieces = [s for s in self.catalogue["segments"] if s["type"] in ("corner", "straight")]
        straddling = [p for p in pieces if any(p["start"] < e < p["end"] for e in edges)]
        self.assertTrue(straddling, "a sector line should fall inside some piece")
        self.assertFalse(edges <= ({p["start"] for p in pieces} | {p["end"] for p in pieces}))

    def test_a_piece_too_short_to_measure_stays_in_the_partition_but_is_not_offered(self):
        # T8 sits 420 m after T7: their windows leave 20 m between them, which
        # is shorter than the minimum a boundary can be placed to.
        tight = CORNERS + [{"number": 8, "label": "8", "distance": 2420.0, "x": 6.0, "y": 6.0}]
        catalogue = sr.segment_catalogue(self.ref, tight, None)
        short = [s for s in catalogue["segments"] if not s["rankable"]]
        self.assertEqual([s["id"] for s in short], ["straight:7-8"])
        self.assertTrue(all(s["length"] < sr.SECTION_RANKING["min_length_m"] for s in short))
        pieces = sorted([s for s in catalogue["segments"] if s["type"] in ("corner", "straight")],
                        key=lambda s: s["start"])
        for first, second in zip(pieces, pieces[1:]):
            self.assertAlmostEqual(first["end"], second["start"], places=6)

    def test_the_types_offered_are_the_ones_with_something_to_offer(self):
        types = {t["type"]: t for t in self.catalogue["types"]}
        self.assertEqual(types["straight"]["label"], "Straights")
        self.assertEqual(list(types), ["sector", "corner", "straight", "group"])
        self.assertEqual(types["corner"]["count"], 5)
        self.assertEqual(types["straight"]["count"], 4)
        self.assertIsNone(types["group"]["count"])
        self.assertEqual(self.catalogue["default"], "sector:1")

    def test_without_sector_lines_there_are_no_sectors_and_the_default_is_a_corner(self):
        ref = car("NOR", sectors_sum_off=0.5)
        catalogue = sr.segment_catalogue(ref, CORNERS)
        self.assertEqual([s for s in catalogue["segments"] if s["type"] == "sector"], [])
        self.assertEqual(catalogue["default"], "corner:1")
        self.assertEqual(sr.resolve_section(None, catalogue, ref, CORNERS)["title"], "Turn 1")

    def test_no_sectors_and_no_corners_is_a_stated_refusal(self):
        ref = car("NOR", sectors_sum_off=0.5)
        with self.assertRaises(ComparisonValidationError) as raised:
            sr.resolve_section(None, sr.segment_catalogue(ref, []), ref, [])
        self.assertEqual(raised.exception.code, "no_sections")


class StraightNameTests(unittest.TestCase):
    """A piece between two corners is named for those corners and for nothing
    else. How straight it runs is a measured number published beside it."""

    def setUp(self):
        self.ref = car("REF", lap_distance=4000.0, shape="stadium")
        self.catalogue = sr.segment_catalogue(self.ref, STADIUM_CORNERS, None)
        self.by_id = {s["id"]: s for s in self.catalogue["segments"]}

    def test_a_piece_is_named_for_the_corners_either_side_of_it(self):
        entry = self.by_id["straight:3-4"]
        self.assertEqual(entry["name"], "Straight T3 → T4")
        self.assertEqual(entry["label"], "T3 → T4")
        self.assertEqual(entry["id"], "straight:3-4")

    def test_how_straight_it_runs_is_a_number_next_to_the_name_not_in_it(self):
        """The naming cannot move with the data: the piece that runs dead
        straight and the piece that is a bend are named the same way, and only
        the published number tells them apart."""
        straight = self.by_id["straight:3-4"]
        bend = self.by_id["straight:5-sf"]
        self.assertEqual(straight["name"].split()[0], bend["name"].split()[0])
        self.assertGreater(straight["straightness"], 0.99)
        self.assertLess(bend["straightness"], 0.95)
        self.assertIn("straightness", straight["provenance"])
        self.assertEqual(straight["straightnessLaps"], 1)

    def test_the_number_is_the_median_of_the_field_not_of_one_lap(self):
        """One lap is not a measurement of the track: in the 2026 Monza race
        the 21 fastest laps read the main straight anywhere from 0.821 to
        1.000. A single outlier must not move the published figure."""
        good = [car(f"G{i}", lap_distance=4000.0, shape="stadium") for i in range(4)]
        rogue = car("BAD", lap_distance=4000.0, shape="stadium")
        # One lap whose position trace wanders: its own reading is nonsense.
        rogue["x"] = rogue["x"] * 0.0
        rogue["y"] = rogue["y"] * 0.0
        alone = sr.segment_catalogue(rogue, STADIUM_CORNERS, None)
        self.assertEqual(next(s["straightness"] for s in alone["segments"]
                              if s["id"] == "straight:3-4"), 0.0)
        field = sr.segment_catalogue(good[0], STADIUM_CORNERS, None, cars=[*good, rogue])
        entry = next(s for s in field["segments"] if s["id"] == "straight:3-4")
        self.assertGreater(entry["straightness"], 0.99, "the median ignores the rogue lap")
        self.assertEqual(entry["straightnessLaps"], 5)

    def test_the_start_finish_straight_is_published_as_its_two_halves(self):
        """A lap begins and ends on the line, so a segment cannot cross it. Both
        halves say so in their name instead of pretending to be one piece."""
        first, last = self.by_id["straight:sf-1"], self.by_id["straight:5-sf"]
        self.assertEqual(first["name"], "Straight S/F → T1")
        self.assertEqual(last["name"], "Straight T5 → S/F")
        self.assertTrue(first["startFinish"] and last["startFinish"])
        self.assertEqual(first["start"], 0.0)
        self.assertAlmostEqual(last["end"], self.ref["lapDistance"], places=1)
        self.assertIn("two halves", first["provenance"])

    def test_without_position_data_the_number_is_absent_rather_than_invented(self):
        lap, tel = trace(shape="stadium")
        ref = sr.car_from_lap("REF", lap, tel.drop(columns=["X", "Y"]))
        catalogue = sr.segment_catalogue(ref, STADIUM_CORNERS, None)
        entry = next(s for s in catalogue["segments"] if s["id"] == "straight:3-4")
        self.assertEqual(entry["name"], "Straight T3 → T4", "the name does not depend on it")
        self.assertIsNone(entry.get("straightness"))
        self.assertIsNone(entry.get("straightnessLaps"))
        self.assertNotIn("rectitud", entry["provenance"])


# --------------------------------------------------------------------------- #
# Asking for a segment, and being refused one
# --------------------------------------------------------------------------- #
class ResolveTests(unittest.TestCase):
    def setUp(self):
        self.ref = car("NOR", lap_distance=4000.0)
        self.catalogue = sr.segment_catalogue(self.ref, CORNERS, "zandvoort")
        self.windows = corner_windows(CORNERS, 4000.0)

    def resolve(self, request):
        return sr.resolve_section(request, self.catalogue, self.ref, CORNERS)

    def by_id(self, segment_id):
        return self.resolve({"type": "segment", "id": segment_id})

    def test_the_default_is_sector_one_and_says_it_is_the_default(self):
        section = self.resolve(None)
        self.assertEqual(section["title"], "Sector 1")
        self.assertTrue(section["default"])
        self.assertEqual(section["timeSource"], "timing")

    def test_a_resolved_segment_is_the_catalogue_entry_to_the_metre(self):
        """One geometry, quoted once: the picker, the chart title and the red on
        the map all read the same start and end."""
        for entry in self.catalogue["segments"]:
            if not entry["rankable"]:
                continue
            section = self.by_id(entry["id"])
            self.assertEqual((section["start"], section["end"], section["length"]),
                             (entry["start"], entry["end"], entry["length"]))
            self.assertEqual(section["title"], entry["name"])
            self.assertFalse(section["default"])

    def test_a_corner_is_read_for_entry_minimum_and_exit(self):
        section = self.by_id("corner:7")
        self.assertEqual(section["title"], "Turn 7")
        self.assertEqual([m["key"] for m in section["metrics"]],
                         ["entrySpeed", "minSpeed", "exitSpeed"])
        self.assertEqual(section["highlight"], "minSpeed")
        self.assertEqual(section["cornersInside"], ["7"])

    def test_a_straight_is_read_for_vmax_and_what_it_gained(self):
        section = self.by_id("straight:7-20")
        self.assertEqual([m["key"] for m in section["metrics"]],
                         ["entrySpeed", "maxSpeed", "exitSpeed", "speedGain"])
        self.assertEqual(section["highlight"], "maxSpeed")
        self.assertEqual([m["label"] for m in section["metrics"]][2], "Before braking")

    def test_a_mixed_section_claims_no_single_headline_number(self):
        for segment_id in ("sector:2", "group:20-21"):
            section = (self.by_id(segment_id) if segment_id.startswith("sector")
                       else self.resolve({"type": "group", "from": "20", "to": "21"}))
            self.assertIsNone(section["highlight"])
            self.assertEqual([m["key"] for m in section["metrics"]],
                             ["entrySpeed", "minSpeed", "maxSpeed", "exitSpeed"])

    def test_a_corner_pair_runs_from_the_first_window_to_the_last(self):
        section = self.resolve({"type": "group", "from": "20", "to": "21"})
        self.assertEqual(section["title"], "Section T20–T21")
        self.assertEqual(section["label"], "T20–T21")
        self.assertEqual(section["start"], self.windows[3]["start"])
        self.assertEqual(section["end"], self.windows[4]["end"])
        self.assertEqual(section["cornersInside"], ["20", "21"])

    def test_a_corner_combined_with_itself_is_just_that_corner(self):
        """The same tarmac cannot be two segments depending on how it was asked
        for, so from=7&to=7 answers with the corner and its own id."""
        section = self.resolve({"type": "group", "from": "7", "to": "7"})
        self.assertEqual((section["id"], section["title"]), ("corner:7", "Turn 7"))

    def test_a_backwards_pair_is_refused_not_turned_round(self):
        with self.assertRaises(ComparisonValidationError) as raised:
            self.resolve({"type": "group", "from": "21", "to": "20"})
        self.assertEqual(raised.exception.code, "invalid_section")
        self.assertEqual(raised.exception.status, 400)

    def test_a_corner_that_does_not_exist_is_refused_with_the_ones_that_do(self):
        for request in ({"type": "group", "from": "99", "to": "99"},
                        {"type": "segment", "id": "corner:99"}):
            with self.assertRaises(ComparisonValidationError) as raised:
                self.resolve(request)
            self.assertEqual(raised.exception.code, "unknown_corner")
            self.assertEqual(raised.exception.details["valid"], ["1", "2", "7", "20", "21"])

    def test_a_segment_this_circuit_does_not_have_is_refused(self):
        with self.assertRaises(ComparisonValidationError) as raised:
            self.by_id("straight:1-2")
        self.assertEqual(raised.exception.code, "unknown_section")
        self.assertIn("straight:2-7", raised.exception.details["valid"])

    def test_a_sector_a_lap_cannot_place_is_refused_with_the_reason(self):
        ref = car("NOR", sectors_sum_off=0.5)
        catalogue = sr.segment_catalogue(ref, CORNERS)
        with self.assertRaises(ComparisonValidationError) as raised:
            sr.resolve_section({"type": "segment", "id": "sector:2"}, catalogue, ref, CORNERS)
        self.assertEqual(raised.exception.code, "section_unavailable")
        self.assertIn("do not add up", raised.exception.message)

    def test_a_range_is_named_by_its_metres_and_only_captioned_by_its_corners(self):
        """"No inventes nombres falsos": a range that happens to contain T20
        and T21 did not earn their name. It is a range."""
        section = self.resolve({"type": "range", "start": 3200.0, "end": 3650.0, "domain": 4000.0})
        self.assertEqual(section["title"], "Section 3200 m – 3650 m")
        self.assertEqual(section["cornersInside"], ["20", "21"])
        self.assertNotIn("T20", section["title"])

    def test_a_range_drawn_on_another_lap_travels_as_a_fraction_of_it(self):
        section = self.resolve({"type": "range", "start": 1000.0, "end": 1500.0, "domain": 5000.0})
        self.assertAlmostEqual(section["start"], 800.0, places=1)
        self.assertAlmostEqual(section["end"], 1200.0, places=1)

    def test_a_malformed_range_is_refused(self):
        for request in ({"type": "range", "start": 1500.0, "end": 1000.0, "domain": 4000.0},
                        {"type": "range", "start": -10.0, "end": 400.0, "domain": 4000.0},
                        {"type": "range", "start": 3900.0, "end": 4300.0, "domain": 4000.0}):
            with self.assertRaises(ComparisonValidationError):
                self.resolve(request)

    def test_a_segment_shorter_than_its_boundary_error_is_refused(self):
        with self.assertRaises(ComparisonValidationError) as raised:
            self.resolve({"type": "range", "start": 1000.0, "end": 1020.0, "domain": 4000.0})
        self.assertEqual(raised.exception.code, "section_too_short")

    def test_a_name_ships_only_with_a_source(self):
        named = {"zandvoort": [
            {"id": "sinsource", "name": "Sin fuente", "from": "20", "to": "21"},
            {"id": "arena", "name": "Arena", "from": "20", "to": "21", "source": "https://example.org/map"},
        ]}
        with patch.dict(sr.NAMED_SECTIONS, named, clear=True):
            catalogue = sr.segment_catalogue(self.ref, CORNERS, "zandvoort")
            ids = [s["id"] for s in catalogue["segments"] if s["type"] == "named"]
            self.assertEqual(ids, ["named:arena"])
            section = sr.resolve_section({"type": "segment", "id": "named:arena"},
                                         catalogue, self.ref, CORNERS)
        self.assertEqual(section["title"], "Arena")
        self.assertEqual(section["cornerLabel"], "T20–T21")
        self.assertEqual(section["nameSource"], "https://example.org/map")

    def test_the_query_string_is_read_strictly(self):
        self.assertIsNone(sr.parse_section_request({}))
        self.assertEqual(sr.parse_section_request({"segment": "straight:2-7"}),
                         {"type": "segment", "id": "straight:2-7"})
        self.assertEqual(sr.parse_section_request({"sector": "2"}),
                         {"type": "segment", "id": "sector:2"})
        self.assertEqual(sr.parse_section_request({"corner": "7"}),
                         {"type": "segment", "id": "corner:7"})
        self.assertEqual(sr.parse_section_request({"straight": "2-7"}),
                         {"type": "segment", "id": "straight:2-7"})
        self.assertEqual(sr.parse_section_request({"named": "arena"}),
                         {"type": "segment", "id": "named:arena"})
        self.assertEqual(sr.parse_section_request({"from": "7"}),
                         {"type": "group", "from": "7", "to": "7"})
        self.assertEqual(sr.parse_section_request({"start": "10", "end": "90", "domain": "4000"}),
                         {"type": "range", "start": 10.0, "end": 90.0, "domain": 4000.0})
        for bad in ({"sector": "4"}, {"sector": "x"}, {"start": "a", "end": "3"}):
            with self.assertRaises(ComparisonValidationError):
                sr.parse_section_request(bad)


# --------------------------------------------------------------------------- #
# The ranking
# --------------------------------------------------------------------------- #
class RankingTests(unittest.TestCase):
    def section(self, ref, start=1000.0, end=1600.0):
        return {"type": "range", "start": start, "end": end}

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
        section = {"type": "sector", "number": 2, "start": ref["knots"][1], "end": ref["knots"][2]}
        rows, _ = sr.rank_section([ref, other], ref, section)
        for row in rows:
            source = ref if row["driver"] == "NOR" else other
            self.assertEqual(row["timeSource"], "timing")
            self.assertAlmostEqual(row["seconds"], source["sectors"][1], places=3)
            # Anchored telemetry lands on the same number: the knots are the lines.
            self.assertAlmostEqual(row["telemetrySeconds"], row["seconds"], delta=0.002)

    def test_the_speeds_of_a_straight_are_read_inside_it_and_nowhere_else(self):
        """A spike 50 m before the straight and a stop 50 m after it must not
        reach its entry, its Vmax or the speed it carries into the next braking
        zone. Both bounds are included on purpose — the fastest metre of a
        straight is usually its last — and nothing beyond them ever is."""
        def profile(d):
            if d < 995.0:
                return 340.0
            if d > 1605.0:
                return 40.0
            return 200.0 + (d - 1000.0) * 0.1

        c = car("ONE", speed_at=profile)
        section = {"type": "straight", "start": 1000.0, "end": 1600.0}
        row = sr.rank_section([c], c, section)[0][0]
        self.assertAlmostEqual(row["entrySpeed"], 200.0, places=3)
        self.assertAlmostEqual(row["maxSpeed"], 260.0, places=3)
        self.assertAlmostEqual(row["exitSpeed"], 260.0, places=3)
        self.assertAlmostEqual(row["speedGain"], 60.0, places=3)
        self.assertLess(row["maxSpeed"], 340.0)

    def test_the_speeds_of_a_corner_are_read_inside_it_and_nowhere_else(self):
        """The slow point of the NEXT corner is not this corner's minimum."""
        def profile(d):
            if 1200.0 <= d <= 1300.0:
                return 90.0            # the corner itself
            if 1700.0 <= d <= 1800.0:
                return 60.0            # the next one, outside the window
            return 250.0

        c = car("ONE", speed_at=profile)
        section = {"type": "corner", "start": 1100.0, "end": 1500.0}
        row = sr.rank_section([c], c, section)[0][0]
        self.assertAlmostEqual(row["minSpeed"], 90.0, places=3)
        self.assertAlmostEqual(row["entrySpeed"], 250.0, places=3)
        self.assertAlmostEqual(row["exitSpeed"], 250.0, places=3)

    def test_every_row_carries_every_speed_whatever_the_segment_is(self):
        """The columns on screen depend on the kind of segment; the CSV does
        not, and neither does a row."""
        c = car("ONE", kmh=220.0)
        row = sr.rank_section([c], c, {"type": "corner", "start": 1000.0, "end": 1600.0})[0][0]
        for key in ("entrySpeed", "minSpeed", "maxSpeed", "exitSpeed", "speedGain"):
            self.assertIn(key, row)
            self.assertIsNotNone(row[key])

    def test_a_straight_is_ranked_on_time_even_when_someone_else_is_faster_at_the_end(self):
        """The one thing a top-speed table gets wrong: the car that reaches the
        highest number is not always the car that got through quickest."""
        def slow_then_fast(d):
            return 180.0 if d < 1400.0 else 320.0

        def steady(d):  # noqa: ARG001
            return 240.0

        cars = [car("TRAP", speed_at=slow_then_fast), car("QUICK", speed_at=steady)]
        ref = sr.choose_reference(cars)
        rows, _ = sr.rank_section(cars, ref, {"type": "straight", "start": 1000.0, "end": 1600.0})
        self.assertEqual(rows[0]["driver"], "QUICK")
        self.assertGreater(next(r["maxSpeed"] for r in rows if r["driver"] == "TRAP"),
                           rows[0]["maxSpeed"])
        self.assertEqual([r["rank"] for r in rows], [1, 2])
        self.assertEqual(rows[0]["delta"], 0.0)
        self.assertGreater(rows[1]["delta"], 0.0)

    def test_a_sector_without_an_official_time_is_left_out(self):
        ref = car("NOR")
        other = car("ALO")
        other["sectors"][1] = None
        section = {"type": "sector", "number": 2, "start": ref["knots"][1], "end": ref["knots"][2]}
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
        self.assertEqual(body["section"]["title"], "Section T20–T21")
        self.assertEqual([r["driver"] for r in body["rows"]], ["NOR", "ALO"])
        self.assertEqual(body["counts"], {"ranked": 2, "excluded": 1, "drivers": 3})
        ghost = body["excluded"][0]
        self.assertEqual((ghost["driver"], ghost["code"]), ("GHO", "no_lap"))
        self.assertEqual(ghost["reason"], "No timed lap in this session")
        for key in ("map", "corners", "catalogue", "methodology", "resolution", "reference", "event"):
            self.assertIn(key, body)
        self.assertEqual(body["resolution"], RES)

    def test_the_default_section_is_sector_one_on_the_official_time(self):
        body = self.get().get_json()
        self.assertEqual(body["section"]["title"], "Sector 1")
        self.assertTrue(all(r["timeSource"] == "timing" for r in body["rows"]))

    def test_a_segment_is_asked_for_by_its_catalogue_id(self):
        body = self.get(segment="corner:7").get_json()
        self.assertEqual(body["section"]["id"], "corner:7")
        self.assertEqual(body["section"]["title"], "Turn 7")
        self.assertEqual([m["key"] for m in body["section"]["metrics"]],
                         ["entrySpeed", "minSpeed", "exitSpeed"])
        self.assertTrue(all(r["minSpeed"] is not None for r in body["rows"]))

    def test_a_straight_is_published_with_its_vmax_and_its_gain(self):
        body = self.get(segment="straight:7-20").get_json()
        self.assertEqual(body["section"]["type"], "straight")
        self.assertEqual(body["section"]["highlight"], "maxSpeed")
        for row in body["rows"]:
            self.assertIsNotNone(row["maxSpeed"])
            self.assertAlmostEqual(row["speedGain"], row["maxSpeed"] - row["entrySpeed"], places=1)

    def test_the_catalogue_travels_with_every_answer(self):
        catalogue = self.get().get_json()["catalogue"]
        self.assertEqual([t["type"] for t in catalogue["types"]],
                         ["sector", "corner", "straight", "group"])
        self.assertEqual(catalogue["default"], "sector:1")
        self.assertTrue(all({"id", "type", "name", "start", "end", "provenance", "rankable"}
                            <= set(s) for s in catalogue["segments"]))

    def test_a_hand_drawn_range_adds_its_own_type_to_the_selector(self):
        body = self.get(start="1000", end="1600", domain="4000").get_json()
        self.assertEqual(body["section"]["type"], "range")
        self.assertIn("range", [t["type"] for t in body["catalogue"]["types"]])
        # And it is not in the catalogue itself: it was drawn, not published.
        self.assertFalse([s for s in body["catalogue"]["segments"] if s["type"] == "range"])

    def test_a_segment_id_this_circuit_does_not_have_is_refused(self):
        response = self.get(segment="corner:99")
        self.assertEqual(response.status_code, 422)
        self.assertEqual(response.get_json()["code"], "unknown_corner")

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
        self.assertIn("representative", body["excluded"][0]["reason"])


if __name__ == "__main__":
    unittest.main()
