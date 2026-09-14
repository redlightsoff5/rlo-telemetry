"""Who owns each piece of the circuit — and, far more often, who does not.

Every lap here is synthetic and every segment time is arithmetic, so the tests
pin the JUDGEMENT rather than the physics: a margin larger than the uncertainty
is a win, a margin smaller than it is a tie, and a tie is never quietly
upgraded into a win because the map would look better.

The three things a dominance map can get wrong, all pinned here:

* calling a winner on noise — the whole reason this layer exists;
* losing metres, so that "35 % of the lap" is 35 % of something that is not
  the lap;
* confusing "these two are equally fast" with "this cannot be measured", which
  are different sentences and get different colours.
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
import dominance as dm  # noqa: E402
import section_ranking as sr  # noqa: E402
from comparison import ComparisonValidationError  # noqa: E402
from tests.telemetry_fixtures import FakeSession  # noqa: E402
from tests.test_section_ranking import CORNERS, trace  # noqa: E402

SIGMAS = dm.DOMINANCE["sigmas"]


def car(driver, **kwargs):
    lap, tel = trace(**kwargs)
    return sr.car_from_lap(driver, lap, tel, info={"name": f"{driver} Driver",
                                                   "team": f"{driver} Team",
                                                   "color": "#ff8700", "styleIndex": 0})


def fleet_of(spec: dict) -> dict:
    """``{driver: [kmh per lap]}`` into the shape the payload builder wants."""
    out = {}
    for driver, speeds in spec.items():
        cars = []
        for index, kmh in enumerate(speeds):
            one = car(driver, kmh=kmh)
            one["lap"] = index + 1
            cars.append(one)
        out[driver] = {"info": {"name": f"{driver} Driver", "team": f"{driver} Team",
                                "color": "#ff8700", "styleIndex": 0}, "cars": cars}
    return out


# --------------------------------------------------------------------------- #
# One driver's figure, and how well it is known
# --------------------------------------------------------------------------- #
class FigureTests(unittest.TestCase):
    def test_the_figure_is_a_median_and_its_error_shrinks_with_more_laps(self):
        few = dm.figure([10.0, 10.1, 10.2], [1, 2, 3], detrend=False)
        many = dm.figure([10.0, 10.1, 10.2] * 4, list(range(1, 13)), detrend=False)
        self.assertAlmostEqual(few["seconds"], 10.1, places=6)
        self.assertAlmostEqual(many["seconds"], 10.1, places=6)
        self.assertLess(many["se"], few["se"], "more laps, a better known figure")
        self.assertEqual(few["laps"], 3)

    def test_one_lap_is_not_a_figure_at_all(self):
        """A single lap says nothing about its own repeatability, and it is not
        that driver's median either — it is closer to their best. Ranking it
        against everybody else's middle lap compares two different statistics.

        Found on real data: at Monza 2026 one driver had a single clean lap and
        came out 2.8 s clear through a corner, which is not a corner time."""
        self.assertIsNone(dm.figure([10.0], [1], detrend=False))
        answer = dm.verdict([("SOLO", dm.figure([10.0], [1], detrend=False)),
                             ("PAIR", dm.figure([12.0, 12.1], [1, 2], detrend=False))], 0.0)
        self.assertEqual(answer["status"], "unavailable",
                         "one usable figure is not a comparison")
        self.assertIsNone(answer["winner"])
        self.assertEqual(answer["nominal"], "PAIR", "and the one-lap driver is not P1")

    def test_no_laps_at_all_is_no_figure(self):
        self.assertIsNone(dm.figure([], [], detrend=False))

    def test_a_driver_who_cannot_be_compared_is_not_counted_as_tied(self):
        """Missing evidence is not a tie. Counting an unmeasurable comparison as
        "indistinguishable" would report a crowded segment on the strength of
        not having measured it — which is how a 2.8 s lead came out as 21 of 22
        drivers being level."""
        good = [("A", dm.figure([10.00, 10.01], [1, 2], detrend=False)),
                ("B", dm.figure([10.008, 10.018], [1, 2], detrend=False)),
                ("C", dm.figure([14.00, 14.02], [1, 2], detrend=False))]
        answer = dm.verdict(good, 0.0)
        self.assertEqual(answer["comparable"], 3)
        self.assertEqual(answer["incomparable"], 0)
        self.assertEqual(answer["indistinguishable"], 1, "B is level, C is not")
        self.assertAlmostEqual(answer["contested"], round(1 / 3, 3), places=3)

    def test_a_trend_is_removed_only_when_it_shrinks_the_scatter(self):
        """Qualifying: the track rubbers in and every lap is quicker than the
        last. Race: the scatter is the driver, and fitting a line to it adds a
        parameter without removing anything."""
        evolving = [(list(np.linspace(10.5, 10.0, 8)), list(range(1, 9)))] * 6
        apply, ratio = dm.trend_helps(evolving)
        self.assertTrue(apply)
        self.assertLess(ratio, dm.DOMINANCE["trend_keeps_below"])

        rng = np.random.default_rng(7)
        noisy = [(list(10.0 + rng.normal(0, 0.05, 8)), list(range(1, 9))) for _ in range(40)]
        apply, ratio = dm.trend_helps(noisy)
        self.assertFalse(apply)
        self.assertGreater(ratio, dm.DOMINANCE["trend_keeps_below"])

    def test_too_few_laps_to_see_a_trend_falls_back_to_the_median(self):
        short = dm.figure([10.0, 10.1, 10.2], [1, 2, 3], detrend=True)
        self.assertFalse(short["detrended"])
        self.assertAlmostEqual(short["seconds"], 10.1, places=6)

    def test_a_detrended_figure_is_read_in_the_middle_of_the_laps(self):
        """Not the first lap and not the last: the fitted value where the
        driver's laps actually sit, which is what the others are compared to."""
        rising = dm.figure(list(np.linspace(10.4, 10.0, 5)), [1, 2, 3, 4, 5], detrend=True)
        self.assertTrue(rising["detrended"])
        self.assertAlmostEqual(rising["seconds"], 10.2, places=6)


# --------------------------------------------------------------------------- #
# The verdict
# --------------------------------------------------------------------------- #
class VerdictTests(unittest.TestCase):
    def cell(self, driver, seconds, se):
        return (driver, {"seconds": seconds, "se": se, "laps": 5, "detrended": False})

    def test_a_margin_larger_than_the_band_is_a_win(self):
        answer = dm.verdict([self.cell("VER", 10.0, 0.005), self.cell("NOR", 10.2, 0.005)], 0.0)
        self.assertEqual(answer["status"], "resolved")
        self.assertEqual(answer["winner"], "VER")
        self.assertEqual(answer["runnerUp"], "NOR")
        self.assertAlmostEqual(answer["margin"], 0.2, places=6)
        self.assertLess(answer["threshold"], answer["margin"])

    def test_a_margin_inside_the_band_is_a_tie_with_nobody_credited(self):
        answer = dm.verdict([self.cell("VER", 10.0, 0.05), self.cell("NOR", 10.01, 0.05)], 0.0)
        self.assertEqual(answer["status"], "tie")
        self.assertIsNone(answer["winner"])
        self.assertEqual(answer["nominal"], "VER", "nominal fastest is still reported")
        self.assertEqual(answer["indistinguishable"], 1)

    def test_the_band_is_the_two_errors_and_the_alignment_floor_in_quadrature(self):
        first = {"seconds": 10.0, "se": 0.03, "laps": 5, "detrended": False}
        second = {"seconds": 10.1, "se": 0.04, "laps": 5, "detrended": False}
        self.assertAlmostEqual(dm.uncertainty(first, second, 0.0), 0.05, places=9)
        self.assertAlmostEqual(dm.uncertainty(first, second, 0.12), 0.13, places=9)

    def test_the_alignment_floor_alone_can_turn_a_win_into_a_tie(self):
        """It is the part no number of extra laps removes, so it is charged for
        even when the drivers themselves are perfectly repeatable."""
        cells = [self.cell("VER", 10.000, 0.001), self.cell("NOR", 10.020, 0.001)]
        self.assertEqual(dm.verdict(cells, 0.0)["status"], "resolved")
        self.assertEqual(dm.verdict(cells, 0.05)["status"], "tie")

    def test_everyone_inside_the_band_is_counted_not_just_the_runner_up(self):
        cells = [self.cell("A", 10.00, 0.02), self.cell("B", 10.01, 0.02),
                 self.cell("C", 10.02, 0.02), self.cell("D", 11.00, 0.02)]
        answer = dm.verdict(cells, 0.0)
        self.assertEqual(answer["status"], "tie")
        self.assertEqual(answer["indistinguishable"], 2, "B and C, not D")
        self.assertEqual(answer["drivers"], 4)

    def test_a_segment_nobody_can_read_is_unavailable_not_a_tie(self):
        """Different sentences, different colours: 'equally fast' is not 'not
        measured'."""
        self.assertEqual(dm.verdict([("VER", None), ("NOR", None)], 0.0)["status"], "unavailable")
        one = dm.verdict([("VER", {"seconds": 10.0, "se": 0.01, "laps": 5}), ("NOR", None)], 0.0)
        self.assertEqual(one["status"], "unavailable")
        self.assertEqual(one["nominal"], "VER")
        self.assertIn("Sólo un piloto", one["reason"])


# --------------------------------------------------------------------------- #
# The whole lap
# --------------------------------------------------------------------------- #
class PayloadTests(unittest.TestCase):
    def build(self, spec, **kwargs):
        fleet = fleet_of(spec)
        every = [c for entry in fleet.values() for c in entry["cars"]]
        catalogue = sr.segment_catalogue(sr.choose_reference(every), CORNERS, None, cars=every)
        return dm.dominance_payload(fleet, catalogue, CORNERS, **kwargs)

    def test_two_clearly_different_drivers_resolve_every_segment(self):
        body = self.build({"FAS": [240.0, 240.1, 240.0, 239.9],
                           "SLO": [220.0, 220.1, 220.0, 219.9]})
        self.assertEqual(body["counts"]["tie"], 0)
        self.assertEqual(body["counts"]["resolved"], body["counts"]["segments"])
        self.assertTrue(all(row["winner"] == "FAS" for row in body["segments"]))
        won = next(item for item in body["summary"] if item["driver"] == "FAS")
        self.assertEqual(won["segments"], body["counts"]["segments"])
        self.assertGreater(won["gain"], 0)

    def test_two_indistinguishable_drivers_resolve_nothing(self):
        """The same car twice, with the same lap-to-lap wobble. Nobody wins a
        metre of it."""
        body = self.build({"ONE": [220.0, 220.4, 219.6, 220.2],
                           "TWO": [220.1, 220.3, 219.7, 220.1]})
        self.assertEqual(body["counts"]["resolved"], 0)
        self.assertEqual(body["metres"]["won"], 0.0)
        self.assertTrue(all(row["nominal"] for row in body["segments"]),
                        "a nominal fastest is still named on every segment")

    def test_the_metres_always_add_up_to_the_lap(self):
        """35 % of the lap has to be 35 % of the lap. Every piece of the
        partition lands in exactly one of won, tied or unavailable."""
        for spec in ({"FAS": [240.0, 240.1, 240.0, 239.9], "SLO": [220.0, 220.1, 220.0, 219.9]},
                     {"ONE": [220.0, 220.4, 219.6, 220.2], "TWO": [220.1, 220.3, 219.7, 220.1]}):
            body = self.build(spec)
            metres = body["metres"]
            self.assertAlmostEqual(metres["won"] + metres["tie"] + metres["unavailable"],
                                   metres["lap"], places=1)
            self.assertAlmostEqual(sum(row["length"] for row in body["segments"]),
                                   metres["lap"], places=1)

    def test_the_partition_is_corners_and_tramos_and_never_a_sector(self):
        body = self.build({"FAS": [240.0, 240.1, 240.0, 239.9],
                           "SLO": [220.0, 220.1, 220.0, 219.9]})
        self.assertEqual(sorted({row["type"] for row in body["segments"]}),
                         ["corner", "straight"])
        ordered = sorted(body["segments"], key=lambda row: row["start"])
        for first, second in zip(ordered, ordered[1:]):
            self.assertAlmostEqual(first["end"], second["start"], places=6,
                                   msg=f"{first['id']} → {second['id']}")
        ids = [row["id"] for row in body["segments"]]
        self.assertEqual(len(ids), len(set(ids)))

    def test_a_piece_too_short_to_measure_is_unavailable_and_keeps_its_metres(self):
        tight = CORNERS + [{"number": 8, "label": "8", "distance": 2420.0, "x": 6.0, "y": 6.0}]
        fleet = fleet_of({"FAS": [240.0, 240.1, 240.0, 239.9],
                          "SLO": [220.0, 220.1, 220.0, 219.9]})
        every = [c for entry in fleet.values() for c in entry["cars"]]
        catalogue = sr.segment_catalogue(sr.choose_reference(every), tight, None, cars=every)
        body = dm.dominance_payload(fleet, catalogue, tight)
        short = [row for row in body["segments"] if row["status"] == "unavailable"]
        self.assertEqual([row["id"] for row in short], ["straight:7-8"])
        self.assertIn("por debajo del mínimo", short[0]["reason"])
        self.assertAlmostEqual(body["metres"]["won"] + body["metres"]["tie"]
                               + body["metres"]["unavailable"], body["metres"]["lap"], places=1)

    def test_one_driver_is_not_a_comparison(self):
        with self.assertRaises(ComparisonValidationError) as raised:
            self.build({"ONE": [220.0, 220.1]})
        self.assertEqual(raised.exception.code, "insufficient_drivers")

    def test_three_drivers_are_all_listed_even_the_ones_who_won_nothing(self):
        spec = {name: [220.0 + i * 0.05, 220.1 + i * 0.05, 220.0 + i * 0.05]
                for i, name in enumerate(("AAA", "BBB", "CCC"))}
        body = self.build(spec, mode="selected")
        self.assertEqual([item["driver"] for item in body["summary"]],
                         sorted(item["driver"] for item in body["summary"]),
                         "sorted by metres then name; all ties here")
        self.assertEqual(len(body["summary"]), 3)
        self.assertEqual(body["counts"]["drivers"], 3)

    def test_every_segment_says_how_compressed_the_field_is_there(self):
        """The count is what a reader quotes; the fraction is what a colour
        scale can use on any circuit with any number of cars."""
        spec = {name: [220.0, 220.1, 220.0] for name in ("AAA", "BBB", "CCC")}
        body = self.build(spec, mode="field")
        for row in body["segments"]:
            if row["status"] == "unavailable":
                continue
            self.assertEqual(row["contested"],
                             round(row["indistinguishable"] / row["drivers"], 3))
            self.assertGreaterEqual(row["contested"], 0.0)
            self.assertLess(row["contested"], 1.0, "the leader is never inside their own band")

    def test_the_whole_field_lists_only_the_drivers_who_took_something(self):
        spec = {name: [220.0, 220.1, 220.0] for name in ("AAA", "BBB", "CCC", "DDD")}
        spec["FAS"] = [245.0, 245.1, 245.0]
        body = self.build(spec, mode="field")
        self.assertEqual([item["driver"] for item in body["summary"]], ["FAS"])
        self.assertEqual(body["counts"]["withoutSegments"], 4)

    def test_the_payload_says_how_many_laps_hold_it_up(self):
        body = self.build({"FAS": [240.0, 240.1, 240.0, 239.9],
                           "SLO": [220.0, 220.1, 220.0]})
        self.assertEqual(body["laps"], {"FAS": 4, "SLO": 3})
        self.assertIn("applied", body["trend"])
        self.assertEqual(body["sigmas"], SIGMAS)
        for row in body["segments"]:
            if row["status"] != "unavailable":
                self.assertGreaterEqual(row["laps"], 1)

    def test_the_methodology_never_promises_more_than_was_measured(self):
        body = self.build({"FAS": [240.0, 240.1, 240.0, 239.9],
                           "SLO": [220.0, 220.1, 220.0, 219.9]})
        text = " ".join(body["methodology"].values())
        self.assertIn("mediana", text)
        self.assertIn("empate técnico", text)
        self.assertIn("no puede distinguirlos", text)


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
        rows = []
        for driver, kmh in (("NOR", 231.0), ("PIA", 230.0), ("VER", 219.0)):
            for number in (5, 6, 7, 8):
                lap, tel = trace(kmh=kmh + 0.1 * (number - 5))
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
                     "event": "Dutch Grand Prix", "location": "Zandvoort"},
        }

    def _lap_telemetry(self, _session, abbr, number, _key):
        return self.laps.get((abbr, number if number else 5), (None, None))

    def _clean(self, frame, _kind, **_kwargs):
        return frame, {"total": len(frame), "kept": len(frame), "removed": {}}

    def _frame(self, _session):
        return pd.DataFrame([
            {"Driver": driver, "LapNumber": number,
             "secs": float(self.laps[(driver, number)][0]["LapTime"].total_seconds())}
            for driver, number in self.laps
        ])

    def get(self, **query):
        with (
            patch.object(api_v2, "_prepare", return_value=(self.ctx, None)),
            patch.object(api_v2, "_lap_telemetry", side_effect=self._lap_telemetry),
            patch.object(api_v2, "_corners", return_value=CORNERS),
            patch.object(api_v2, "lap_frame", side_effect=self._frame),
            patch.object(api_v2, "clean_laps", side_effect=self._clean),
        ):
            return self.client.get("/api/v2/segmentdominance",
                                   query_string={"year": 2026, "round": 12,
                                                 "session": "Q", **query})

    def test_two_drivers_are_compared_over_the_whole_partition(self):
        response = self.get(drivers="NOR,VER")
        self.assertEqual(response.status_code, 200, response.get_data(as_text=True))
        body = response.get_json()
        self.assertEqual(body["mode"], "selected")
        self.assertEqual(body["counts"]["drivers"], 2)
        self.assertEqual(body["laps"], {"NOR": 4, "VER": 4})
        self.assertAlmostEqual(body["metres"]["won"] + body["metres"]["tie"]
                               + body["metres"]["unavailable"], body["metres"]["lap"], places=1)
        for key in ("map", "corners", "summary", "segments", "methodology", "trend", "event"):
            self.assertIn(key, body)

    def test_no_drivers_asks_the_whole_field(self):
        body = self.get().get_json()
        self.assertEqual(body["mode"], "field")
        self.assertEqual(body["counts"]["drivers"], 3)
        self.assertEqual(sorted(body["available"]), ["NOR", "PIA", "VER"])

    def test_the_selector_refuses_a_comparison_it_cannot_resolve(self):
        """One driver is not a comparison; four is a map that is 77 % grey."""
        self.assertEqual(self.get(drivers="NOR").status_code, 400)
        self.assertEqual(self.get(drivers="NOR,PIA,VER,HAM").status_code, 400)
        self.assertEqual(self.get(drivers="A,B,C,D,E,F").status_code, 400)
        self.assertEqual(self.get(drivers="NOR,PIA,VER").status_code, 200)

    def test_a_driver_who_is_not_in_the_session_is_named(self):
        response = self.get(drivers="NOR,ZZZ")
        self.assertEqual(response.status_code, 404)
        self.assertIn("ZZZ", response.get_json()["error"])

    def test_the_same_driver_twice_is_one_driver(self):
        body = self.get(drivers="NOR,NOR,VER").get_json()
        self.assertEqual(body["counts"]["drivers"], 2)

    def test_one_call_reads_every_segment(self):
        """Twenty segments must not cost twenty telemetry loads."""
        seen = []

        def counting(session, abbr, number, key):
            seen.append((abbr, number))
            return self._lap_telemetry(session, abbr, number, key)

        with (
            patch.object(api_v2, "_prepare", return_value=(self.ctx, None)),
            patch.object(api_v2, "_lap_telemetry", side_effect=counting),
            patch.object(api_v2, "_corners", return_value=CORNERS),
            patch.object(api_v2, "lap_frame", side_effect=self._frame),
            patch.object(api_v2, "clean_laps", side_effect=self._clean),
        ):
            body = self.client.get("/api/v2/segmentdominance",
                                   query_string={"year": 2026, "round": 12, "session": "Q",
                                                 "drivers": "NOR,VER"}).get_json()
        self.assertEqual(len(seen), 8, "four laps each, loaded once")
        self.assertGreater(len(body["segments"]), 8, "and many more segments than that")


if __name__ == "__main__":
    unittest.main()
