"""OpenF1 rows become the structures a FastF1 Session holds.

These are the shapes that broke on real sessions while the fallback was being
built, each pinned on synthetic rows so no network is needed:

* a lap's end minus the previous lap's end is its lap time (OpenF1's own lap-start
  stamps jitter, which made nearly every lap "inaccurate");
* a stint with a null lap_start/lap_end (one tyre all session);
* a telemetry channel that is null for a whole session (2026 has no DRS);
* an in-lap with no pit event (OpenF1 has none before 2024);
* telemetry fetched per driver, not for all twenty at once.
"""

from __future__ import annotations

import sys
import types
import unittest
from pathlib import Path
from unittest import mock

import numpy as np
import pandas as pd

BACKEND = Path(__file__).resolve().parents[1]
if str(BACKEND) not in sys.path:
    sys.path.insert(0, str(BACKEND))

import openf1_build as ob  # noqa: E402
import openf1_source as src  # noqa: E402

T0 = pd.Timestamp("2025-10-19 18:00:00")


def _msg(at, **kw):
    return {"date": (T0 + pd.Timedelta(seconds=at)).isoformat(), **kw}


class TrackStatusTests(unittest.TestCase):
    def status(self, rows):
        df = ob.build_track_status(rows, T0)
        return list(zip(df["Time"].dt.total_seconds(), df["Status"]))

    def test_a_virtual_safety_car_runs_until_the_track_is_clear(self):
        rows = [
            _msg(100, category="SafetyCar", message="VIRTUAL SAFETY CAR DEPLOYED"),
            _msg(160, category="SafetyCar", message="VIRTUAL SAFETY CAR ENDING"),
            _msg(170, category="Flag", flag="CLEAR", scope="Track", message="TRACK CLEAR"),
        ]
        self.assertEqual(self.status(rows), [(0.0, "1"), (100.0, "6"), (160.0, "7"), (170.0, "1")])

    def test_sector_yellows_make_the_track_yellow_until_the_last_is_cleared(self):
        rows = [
            _msg(10, category="Flag", flag="DOUBLE YELLOW", scope="Sector", sector=3, message="x"),
            _msg(12, category="Flag", flag="YELLOW", scope="Sector", sector=9, message="x"),
            _msg(20, category="Flag", flag="CLEAR", scope="Sector", sector=3, message="x"),
            _msg(30, category="Flag", flag="CLEAR", scope="Sector", sector=9, message="x"),
        ]
        self.assertEqual(self.status(rows), [(0.0, "1"), (10.0, "2"), (30.0, "1")])

    def test_a_safety_car_overrides_yellows_and_a_red_flag_overrides_both(self):
        rows = [
            _msg(10, category="Flag", flag="YELLOW", scope="Sector", sector=1, message="x"),
            _msg(20, category="SafetyCar", message="SAFETY CAR DEPLOYED"),
            _msg(40, category="Flag", flag="RED", scope="Track", message="RED FLAG"),
            _msg(90, category="Flag", flag="GREEN", scope="Track", message="x"),
        ]
        self.assertEqual(self.status(rows), [(0.0, "1"), (10.0, "2"), (20.0, "4"), (40.0, "5"), (90.0, "1")])


class SessionStatusTests(unittest.TestCase):
    def test_started_and_finished_are_mapped(self):
        rows = [_msg(5, category="SessionStatus", message="SESSION STARTED"),
                _msg(500, category="SessionStatus", message="SESSION FINISHED"),
                _msg(9, category="Other", message="SESSION STARTED")]
        df = ob.build_session_status(rows, T0)
        self.assertEqual(list(df["Status"]), ["Started", "Finished"])
        self.assertEqual(df["Time"].iloc[0], pd.Timedelta(seconds=5))


class StintTests(unittest.TestCase):
    def test_a_one_tyre_session_gets_its_bounds(self):
        out = ob._normalise_stints([{"stint_number": 1, "lap_start": None, "lap_end": None,
                                     "compound": "MEDIUM", "tyre_age_at_start": 3}])
        self.assertEqual((out[0]["lap_start"], out[0]["lap_end"]), (1, None))

    def test_a_missing_end_runs_to_the_next_stint(self):
        out = ob._normalise_stints([
            {"stint_number": 2, "lap_start": 21, "lap_end": None},
            {"stint_number": 1, "lap_start": None, "lap_end": None},
        ])
        self.assertEqual([(s["lap_start"], s["lap_end"]) for s in out], [(1, 20), (21, None)])


def _fake_session(name="Race"):
    results = pd.DataFrame({"DriverNumber": ["1", "4"], "Abbreviation": ["VER", "NOR"],
                            "TeamName": ["Red Bull Racing", "McLaren"]})
    return types.SimpleNamespace(name=name, results=results)


def _lap(driver, n, start, duration, **kw):
    return {"driver_number": driver, "lap_number": n,
            "date_start": (T0 + pd.Timedelta(seconds=start)).isoformat() if start is not None else None,
            "lap_duration": duration, "duration_sector_1": duration / 3, "duration_sector_2": duration / 3,
            "duration_sector_3": duration / 3, "i1_speed": 200, "i2_speed": 210, "st_speed": 300,
            "is_pit_out_lap": kw.get("out", False)}


class LapsFrameTests(unittest.TestCase):
    def rows(self, **extra):
        laps = []
        for n, (start, dur) in enumerate([(100.00, 90.0), (190.05, 89.0), (279.02, 91.0), (370.1, 90.5)], 1):
            laps.append(_lap(1, n, start, dur, out=(n == 3)))      # lap 3 is an out lap
            laps.append(_lap(4, n, start + 1.0, dur + 0.5))
        rows = {"laps": laps, "race_control": [], "stints": [
            {"driver_number": 1, "stint_number": 1, "lap_start": 1, "lap_end": 2, "compound": "MEDIUM",
             "tyre_age_at_start": 0},
            {"driver_number": 1, "stint_number": 2, "lap_start": 3, "lap_end": None, "compound": "hard",
             "tyre_age_at_start": 2},
        ], "pit": []}
        rows.update(extra)
        return rows

    def frame(self, **extra):
        return ob.build_laps_frame(_fake_session(), self.rows(**extra), T0)

    def test_each_laps_end_is_the_previous_end_plus_its_lap_time(self):
        df = self.frame()
        ver = df[df["Driver"] == "VER"].sort_values("LapNumber")
        gaps = ver["Time"].diff().dt.total_seconds().iloc[1:]
        laptimes = ver["LapTime"].dt.total_seconds().iloc[1:]
        np.testing.assert_allclose(gaps.to_numpy(), laptimes.to_numpy(), atol=1e-6)

    def test_tyre_columns_follow_the_stints(self):
        ver = self.frame()
        ver = ver[ver["Driver"] == "VER"].sort_values("LapNumber")
        self.assertEqual(list(ver["Compound"]), ["MEDIUM", "MEDIUM", "HARD", "HARD"])
        self.assertEqual(list(ver["TyreLife"]), [1.0, 2.0, 3.0, 4.0])     # age 2 at the start of lap 3
        self.assertEqual(list(ver["FreshTyre"]), [True, True, False, False])
        self.assertEqual(list(ver["Stint"]), [1.0, 1.0, 2.0, 2.0])

    def test_an_in_lap_without_a_pit_event_is_still_flagged(self):
        ver = self.frame()
        ver = ver[ver["Driver"] == "VER"].sort_values("LapNumber").reset_index(drop=True)
        self.assertTrue(pd.notna(ver.loc[1, "PitInTime"]))      # the lap before the out lap
        self.assertTrue(pd.notna(ver.loc[2, "PitOutTime"]))
        self.assertTrue(pd.isna(ver.loc[0, "PitInTime"]))

    def test_a_pit_event_gives_the_lane_time_between_in_and_out(self):
        pit = [{"driver_number": 1, "lap_number": 2, "date": (T0 + pd.Timedelta(seconds=270)).isoformat(),
                "lane_duration": 24.0}]
        ver = self.frame(pit=pit)
        ver = ver[ver["Driver"] == "VER"].sort_values("LapNumber").reset_index(drop=True)
        lane = (ver.loc[2, "PitOutTime"] - ver.loc[1, "PitInTime"]).total_seconds()
        self.assertAlmostEqual(lane, 24.0, places=3)

    def test_every_time_column_is_a_timedelta_even_when_one_is_all_nat(self):
        for column in ("Time", "LapTime", "PitInTime", "PitOutTime", "LapStartTime", "Sector1Time"):
            self.assertEqual(self.frame()[column].dtype.kind, "m", column)

    def test_the_finish_line_trap_is_absent_not_invented(self):
        self.assertTrue(self.frame()["SpeedFL"].isna().all())

    def test_race_positions_rank_cars_by_when_they_finished_the_lap(self):
        df = self.frame()
        lap2 = df[df["LapNumber"] == 2].set_index("Driver")["Position"]
        self.assertEqual((lap2["VER"], lap2["NOR"]), (1.0, 2.0))


class CarDataTests(unittest.TestCase):
    def test_a_null_drs_channel_is_off_not_an_error(self):
        rows = [{"date": (T0 + pd.Timedelta(seconds=i)).isoformat(), "rpm": 11000 + i, "speed": 250 + i,
                 "n_gear": 6, "throttle": 100, "brake": 0, "drs": None} for i in range(3)]
        df = ob.build_car_data(rows, T0)
        self.assertEqual(list(df["DRS"]), [0, 0, 0])
        self.assertEqual(df["Time"].iloc[1], pd.Timedelta(seconds=1))


class LazyTelemetryTests(unittest.TestCase):
    def make(self):
        calls = []

        def loader(number):
            calls.append(number)
            return f"telemetry-{number}"

        return ob.LazyTelemetry(["1", "4", "16"], loader), calls

    def test_only_the_driver_asked_for_is_fetched(self):
        lazy, calls = self.make()
        self.assertEqual(lazy["4"], "telemetry-4")
        self.assertEqual(calls, ["4"])

    def test_asking_twice_fetches_once(self):
        lazy, calls = self.make()
        lazy["4"], lazy["4"]
        self.assertEqual(calls, ["4"])

    def test_length_is_cheap_and_an_unknown_driver_is_a_key_error(self):
        lazy, calls = self.make()
        self.assertEqual(len(lazy), 3)
        self.assertEqual(calls, [])
        with self.assertRaises(KeyError):
            lazy["99"]
        self.assertNotIn("99", lazy)

    def test_a_loop_over_the_grid_switches_to_parallel_fetching(self):
        import threading
        import time

        names = [str(n) for n in range(12)]
        seen, lock = [], threading.Lock()

        def loader(number):
            with lock:
                seen.append(threading.current_thread().name)
            time.sleep(0.02)
            return f"telemetry-{number}"

        lazy = ob.LazyTelemetry(names, loader)
        for n in names[:3]:                     # three drivers, one after another
            lazy[n]
        deadline = time.time() + 5
        while len(dict.keys(lazy)) < len(names) and time.time() < deadline:
            time.sleep(0.02)
        self.assertEqual(len(dict.keys(lazy)), len(names))
        self.assertGreater(len(set(seen)), 1, "the rest should have been fetched on other threads")
        self.assertEqual(sorted(seen).count(threading.current_thread().name), 3)

    def test_one_or_two_drivers_never_start_a_prefetch(self):
        import time

        lazy, calls = self.make()
        lazy["1"], lazy["4"]
        time.sleep(0.1)
        self.assertEqual(sorted(calls), ["1", "4"])

    def test_walking_the_mapping_fetches_everyone(self):
        lazy, calls = self.make()
        self.assertEqual(sorted(k for k, _ in lazy.items()), ["1", "16", "4"])
        self.assertEqual(sorted(calls), ["1", "16", "4"])


class FetchCacheTests(unittest.TestCase):
    def setUp(self):
        import tempfile

        self.tmp = Path(tempfile.mkdtemp())
        patcher = mock.patch.object(src, "_cache_dir", return_value=self.tmp)
        patcher.start()
        self.addCleanup(patcher.stop)

    def test_a_finished_session_is_fetched_once(self):
        with mock.patch.object(src, "_http_get", return_value=[{"a": 1}]) as get:
            src.fetch("laps", {"session_key": 1})
            self.assertEqual(src.fetch("laps", {"session_key": 1}), [{"a": 1}])
        self.assertEqual(get.call_count, 1)

    def test_an_empty_answer_is_never_kept(self):
        with mock.patch.object(src, "_http_get", return_value=[]) as get:
            src.fetch("laps", {"session_key": 1})
            src.fetch("laps", {"session_key": 1})
        self.assertEqual(get.call_count, 2)

    def test_a_running_session_is_never_written_to_disk(self):
        with mock.patch.object(src, "_http_get", return_value=[{"a": 1}]) as get:
            src.fetch("laps", {"session_key": 1}, final=False)
            src.fetch("laps", {"session_key": 1}, final=False)
        self.assertEqual(get.call_count, 2)


class CoverageTests(unittest.TestCase):
    def test_nothing_before_2023_is_claimed(self):
        self.assertFalse(src.supports(2022))
        self.assertTrue(src.supports(2023))


if __name__ == "__main__":
    unittest.main()
