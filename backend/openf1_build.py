"""Turn OpenF1 rows into the structures a FastF1 ``Session`` holds.

See ``openf1_source`` for why. This module owns the shape-shifting: FastF1's column
names, its time conventions (everything on one session clock, ``SessionTime``), and
the handful of FastF1 helpers it reuses so track status, deleted laps and lap
accuracy are worked out by the same code as for a session F1 served itself.
"""

from __future__ import annotations

import logging
import threading

import numpy as np
import pandas as pd

from openf1_source import OpenF1Unavailable, _ts, fetch, find_session

log = logging.getLogger("rlo")

_COMPOUNDS = {"SOFT", "MEDIUM", "HARD", "INTERMEDIATE", "WET", "UNKNOWN", "TEST_UNKNOWN"}


def _td(seconds) -> pd.Timedelta:
    """Seconds as a Timedelta; None becomes NaT, as FastF1 does."""
    if seconds is None or (isinstance(seconds, float) and np.isnan(seconds)):
        return pd.NaT
    return pd.Timedelta(seconds=float(seconds))


def _num(value):
    return np.nan if value is None else value


def _normalise_stints(stints: list) -> list:
    """Stints with every lap bound filled in.

    OpenF1 sometimes leaves a stint's ``lap_start`` or ``lap_end`` null: a car that
    ran one tyre all session has neither. A missing start is lap 1 (or the lap
    after the previous stint); a missing end runs to the next stint or the flag.
    """
    ordered = sorted(stints, key=lambda s: s.get("stint_number") or 0)
    out = []
    for i, stint in enumerate(ordered):
        start = stint.get("lap_start")
        if start is None:
            start = (out[-1]["lap_end"] + 1) if out and out[-1]["lap_end"] is not None else 1
        end = stint.get("lap_end")
        if end is None and i + 1 < len(ordered) and ordered[i + 1].get("lap_start") is not None:
            end = ordered[i + 1]["lap_start"] - 1
        out.append({**stint, "lap_start": start, "lap_end": end})
    return out


def _f(value) -> float:
    return np.nan if value is None else float(value)


def _i(value) -> int:
    return 0 if value is None else int(value)


def _as_timedelta(series: pd.Series) -> pd.Series:
    """A time column as timedelta64, including one that is NaT for every lap."""
    if series.dtype.kind == "m":
        return series
    if series.dtype.kind == "M" or series.isna().all():
        return pd.Series(pd.NaT, index=series.index, dtype="timedelta64[ns]")
    return pd.to_timedelta(series)


# OpenF1 stamps a lap a little after the car crossed the timing line. Measured
# against F1's own feed over 2025 and 2026 races that lag is a steady 0.12 to 0.18 s
# (qualifying and practice: about 0.07 s), with a spread of roughly 0.1 s between
# cars. Lap boundaries are corrected by it, so the distance a lap's telemetry
# starts counting from lands where it does for a session F1 served itself.
START_LAG = {"race": pd.Timedelta(milliseconds=150), "other": pd.Timedelta(milliseconds=70)}


# --------------------------------------------------------------------------- #
# The session clock
# --------------------------------------------------------------------------- #
def session_clock(rows: dict) -> pd.Timestamp:
    """The instant SessionTime 0 refers to.

    Derived only from the cheap layers (laps, race control, weather), never from
    telemetry, so a session opened first without telemetry and later with it keeps
    one clock and every time already handed out stays valid.
    """
    stamps = []
    for key, field in (("laps", "date_start"), ("race_control", "date"), ("weather", "date")):
        values = [r[field] for r in rows.get(key, []) if r.get(field)]
        if values:
            stamps.append(min(_ts(v) for v in values))
    if not stamps:
        raise OpenF1Unavailable("OpenF1 returned no timing data for this session.")
    return min(stamps).floor("s")


# --------------------------------------------------------------------------- #
# Race control, session status, track status, weather
# --------------------------------------------------------------------------- #
def build_race_control(rows: list) -> pd.DataFrame:
    """FastF1's ``race_control_messages`` frame."""
    out = pd.DataFrame({
        "Time": [_ts(r["date"]) for r in rows],
        "Category": [r.get("category") for r in rows],
        "Message": [r.get("message") or "" for r in rows],
        "Status": [None] * len(rows),
        "Flag": [r.get("flag") for r in rows],
        "Scope": [r.get("scope") for r in rows],
        "Sector": [r.get("sector") for r in rows],
        "RacingNumber": [None if r.get("driver_number") is None else str(r["driver_number"]) for r in rows],
        "Lap": [r.get("lap_number") for r in rows],
    })
    return out.sort_values("Time", kind="stable").reset_index(drop=True)


def build_session_status(rows: list, t0: pd.Timestamp) -> pd.DataFrame:
    """FastF1's ``session_status``: Started / Aborted / Finished on the session clock."""
    mapping = {"SESSION STARTED": "Started", "SESSION RESUMED": "Started",
               "SESSION SUSPENDED": "Aborted", "SESSION STOPPED": "Aborted",
               "SESSION FINISHED": "Finished", "SESSION ENDS": "Ends"}
    times, states = [], []
    for r in sorted(rows, key=lambda x: x["date"]):
        message = (r.get("message") or "").upper()
        if r.get("category") == "SessionStatus" and message in mapping:
            times.append(_ts(r["date"]) - t0)
            states.append(mapping[message])
    return pd.DataFrame({"Time": pd.to_timedelta(times), "Status": states})


def build_track_status(rows: list, t0: pd.Timestamp) -> pd.DataFrame:
    """FastF1's ``track_status`` (1 clear, 2 yellow, 4 SC, 5 red, 6 VSC, 7 VSC ending).

    OpenF1 has no track-status stream, only race-control messages, so this is a
    small state machine over them: a safety car, VSC or red flag overrides
    everything until the track is declared clear, and otherwise any sector under
    yellow makes the status yellow.
    """
    names = {"1": "AllClear", "2": "Yellow", "4": "SCDeployed", "5": "Red",
             "6": "VSCDeployed", "7": "VSCEnding"}
    base, yellow, status = None, set(), "1"
    times, codes = [pd.Timedelta(0)], ["1"]
    for r in sorted(rows, key=lambda x: x["date"]):
        message = (r.get("message") or "").upper()
        flag = (r.get("flag") or "").upper()
        scope = r.get("scope")
        if r.get("category") == "SafetyCar":
            if "VIRTUAL" in message and "DEPLOYED" in message:
                base = "6"
            elif "VIRTUAL" in message and "ENDING" in message:
                base = "7"
            elif "DEPLOYED" in message:
                base = "4"
        elif flag == "RED" and scope == "Track":
            base = "5"
        elif scope == "Track" and flag in ("GREEN", "CLEAR"):
            base = None
            yellow.clear()
        elif scope == "Sector" and flag in ("YELLOW", "DOUBLE YELLOW"):
            yellow.add(r.get("sector"))
        elif scope == "Sector" and flag == "CLEAR":
            yellow.discard(r.get("sector"))
        else:
            continue
        new = base or ("2" if yellow else "1")
        if new != status:
            status = new
            times.append(_ts(r["date"]) - t0)
            codes.append(new)
    return pd.DataFrame({"Time": pd.to_timedelta(times), "Status": codes,
                         "Message": [names[c] for c in codes]})


def build_weather(rows: list, t0: pd.Timestamp) -> pd.DataFrame:
    """FastF1's ``weather_data``."""
    return pd.DataFrame({
        "Time": pd.to_timedelta([_ts(r["date"]) - t0 for r in rows]),
        "AirTemp": [r.get("air_temperature") for r in rows],
        "Humidity": [r.get("humidity") for r in rows],
        "Pressure": [r.get("pressure") for r in rows],
        "Rainfall": [bool(r.get("rainfall")) for r in rows],
        "TrackTemp": [r.get("track_temperature") for r in rows],
        "WindDirection": [r.get("wind_direction") for r in rows],
        "WindSpeed": [r.get("wind_speed") for r in rows],
    })


# --------------------------------------------------------------------------- #
# Laps
# --------------------------------------------------------------------------- #
def build_laps_frame(session, rows: dict, t0: pd.Timestamp) -> pd.DataFrame:
    """The per-lap table, in FastF1's column names and conventions."""
    results = session.results
    abbr = {str(n): a for n, a in zip(results["DriverNumber"], results["Abbreviation"])}
    team = {str(n): t for n, t in zip(results["DriverNumber"], results["TeamName"])}
    race_like = session.name in ("Race", "Sprint")

    pits = {}
    for p in rows.get("pit", []):
        pits.setdefault((str(p["driver_number"]), p["lap_number"]), (_ts(p["date"]), p.get("lane_duration")))
    stints = {}
    for s in rows.get("stints", []):
        stints.setdefault(str(s["driver_number"]), []).append(s)

    session_start = None
    for r in sorted(rows.get("race_control", []), key=lambda x: x["date"]):
        if r.get("category") == "SessionStatus" and (r.get("message") or "").upper() == "SESSION STARTED":
            session_start = _ts(r["date"])
            break

    by_driver = {}
    for lap in rows["laps"]:
        by_driver.setdefault(str(lap["driver_number"]), []).append(lap)

    frames = []
    for number, laps in by_driver.items():
        if number not in abbr:
            continue                           # a car the results do not know
        laps = sorted(laps, key=lambda x: x["lap_number"])
        lag = START_LAG["race" if race_like else "other"]
        starts = [(_ts(x["date_start"]) - lag if x.get("date_start") else None) for x in laps]
        if starts[0] is None and race_like and session_start is not None:
            starts[0] = session_start
        dur = [x.get("lap_duration") for x in laps]
        # OpenF1's lap start stamps jitter by tens of milliseconds, while lap
        # durations are exact. Laps that follow one another are therefore chained
        # (each starts when the previous one ended), so a lap's end minus the
        # previous end is its lap time, as it is in F1's own feed. The stamp is
        # only used to anchor a lap that has no predecessor to chain from: the
        # first one, or one after a gap (a red flag, a missing lap time).
        for i in range(1, len(laps)):
            if starts[i - 1] is not None and dur[i - 1]:
                chained = starts[i - 1] + pd.Timedelta(seconds=dur[i - 1])
                if starts[i] is None or abs((starts[i] - chained).total_seconds()) < 1.0:
                    starts[i] = chained
        ends = []
        for i in range(len(laps)):
            if starts[i] is not None and dur[i]:
                ends.append(starts[i] + pd.Timedelta(seconds=dur[i]))
            elif i + 1 < len(laps) and starts[i + 1] is not None:
                ends.append(starts[i + 1])
            else:
                ends.append(None)

        best, personal_best = np.inf, []
        for d in dur:
            personal_best.append(bool(d) and d < best)
            if d:
                best = min(best, d)

        drv_stints = _normalise_stints(stints.get(number, []))
        records = []
        for i, lap in enumerate(laps):
            n = lap["lap_number"]
            stint = next((s for s in drv_stints
                          if s["lap_start"] <= n and (s.get("lap_end") is None or n <= s["lap_end"])), None)
            raw_compound = ((stint or {}).get("compound") or "").upper()
            compound = raw_compound if raw_compound in _COMPOUNDS else ("UNKNOWN" if raw_compound else "")
            age0 = (stint or {}).get("tyre_age_at_start")
            s1, s2, s3 = (lap.get("duration_sector_1"), lap.get("duration_sector_2"),
                          lap.get("duration_sector_3"))
            lap_start = (starts[i] - t0) if starts[i] is not None else pd.NaT
            end = (ends[i] - t0) if ends[i] is not None else pd.NaT
            pit_in = pits.get((number, n))
            next_is_out = i + 1 < len(laps) and bool(laps[i + 1].get("is_pit_out_lap"))
            # F1's feed times the pit lane: in when the car enters it, out when it
            # leaves. OpenF1 dates the entry and gives the lane time, so the exit is
            # the entry plus that, stamped on the out lap.
            previous = pits.get((number, n - 1))
            pit_out = lap_start
            if lap.get("is_pit_out_lap") and previous is not None and previous[1]:
                pit_out = (previous[0] + pd.Timedelta(seconds=previous[1])) - t0
            records.append({
                "Time": end,
                "Driver": abbr[number],
                "DriverNumber": number,
                "LapTime": _td(dur[i]),
                "LapNumber": float(n),
                "Stint": float(stint["stint_number"]) if stint else np.nan,
                "PitOutTime": pit_out if lap.get("is_pit_out_lap") else pd.NaT,
                # No pit event (OpenF1 has none before 2024): the lap before a pit-out
                # lap is still the in-lap, entered somewhere before it ended. It is
                # flagged with the lap's end so analyses keep it out of "clean" pace;
                # the stop itself cannot be timed, so no stop is reported for it.
                "PitInTime": ((pit_in[0] - t0) if pit_in is not None
                              else (end if next_is_out else pd.NaT)),
                "Sector1Time": _td(s1), "Sector2Time": _td(s2), "Sector3Time": _td(s3),
                "Sector1SessionTime": lap_start + _td(s1) if s1 and starts[i] is not None else pd.NaT,
                "Sector2SessionTime": (lap_start + _td(s1) + _td(s2)) if s1 and s2 and starts[i] is not None else pd.NaT,
                "Sector3SessionTime": end,
                "SpeedI1": _num(lap.get("i1_speed")),
                "SpeedI2": _num(lap.get("i2_speed")),
                "SpeedFL": np.nan,             # OpenF1 has no finish-line trap
                "SpeedST": _num(lap.get("st_speed")),
                "IsPersonalBest": bool(personal_best[i]),
                "Compound": compound,
                "TyreLife": (age0 + (n - stint["lap_start"]) + 1) if stint and age0 is not None else np.nan,
                "FreshTyre": bool(stint and age0 == 0),
                "Team": team[number],
                "LapStartTime": lap_start,
                "TrackStatus": "",
                "Position": np.nan,
                "Deleted": False,
                "DeletedReason": "",
                "FastF1Generated": False,
                "IsAccurate": False,
            })
        frames.append(pd.DataFrame.from_records(records))
    if not frames:
        raise OpenF1Unavailable("OpenF1 has no laps for this session.")
    df = pd.concat(frames, ignore_index=True)
    # A column that is NaT for every lap of one driver comes out as datetime64 or
    # object after the concat; every FastF1 time column is a timedelta.
    for col in ("Time", "LapTime", "PitOutTime", "PitInTime", "Sector1Time", "Sector2Time",
                "Sector3Time", "Sector1SessionTime", "Sector2SessionTime", "Sector3SessionTime",
                "LapStartTime"):
        df[col] = _as_timedelta(df[col])

    if race_like:                              # running order at the end of each lap
        df["Position"] = df.groupby("LapNumber")["Time"].rank(method="first")
        df.loc[df["Time"].isna(), "Position"] = np.nan
    return df.sort_values(["DriverNumber", "LapNumber"]).reset_index(drop=True)


def ensure_results(session, drivers: list, result_rows: list) -> None:
    """Give the session a driver list when FastF1 could not build one.

    Ergast has no results for a sprint qualifying or a practice session, and F1's
    own driver list is what FastF1 falls back to; with that unreachable the
    session knows no drivers and every lap would be dropped. The list is rebuilt
    from OpenF1 only when it is missing a driver that has laps, so a session whose
    results Ergast did supply keeps them.
    """
    from fastf1.core import SessionResults

    current = getattr(session, "_results", None)
    have = set(map(str, current["DriverNumber"])) if current is not None and len(current) else set()
    need = {str(d["driver_number"]) for d in drivers}
    if not drivers or need <= have:
        return
    finish = {str(r["driver_number"]): r for r in result_rows}
    records = []
    for d in drivers:
        number = str(d["driver_number"])
        res = finish.get(number, {})
        status = ("Disqualified" if res.get("dsq") else "Did not start" if res.get("dns")
                  else "Retired" if res.get("dnf") else "Finished" if res else "")
        position = res.get("position")
        records.append({
            "DriverNumber": number,
            "BroadcastName": d.get("broadcast_name") or "",
            "Abbreviation": d.get("name_acronym") or "",
            "DriverId": (d.get("last_name") or "").lower(),
            "TeamName": d.get("team_name") or "",
            "TeamColor": (d.get("team_colour") or "").lstrip("#"),
            "TeamId": (d.get("team_name") or "").lower().replace(" ", "_"),
            "FirstName": d.get("first_name") or "",
            "LastName": d.get("last_name") or "",
            "FullName": d.get("full_name") or "",
            "HeadshotUrl": d.get("headshot_url") or "",
            "CountryCode": d.get("country_code") or "",
            "Position": float(position) if isinstance(position, (int, float)) else np.nan,
            "ClassifiedPosition": str(int(position)) if isinstance(position, (int, float)) else "",
            "GridPosition": np.nan,
            "Status": status,
            "Points": float(res["points"]) if res.get("points") is not None else np.nan,
            "Laps": float(res["number_of_laps"]) if res.get("number_of_laps") is not None else np.nan,
        })
    frame = pd.DataFrame.from_records(records).set_index("DriverNumber", drop=False)
    session._results = SessionResults(frame, _force_default_cols=True)
    if "Position" in session._results:
        session._results = session._results.sort_values("Position")


class LazyTelemetry(dict):
    """Per-driver telemetry that is fetched the first time a driver is asked for.

    A season's worth of laps needs every driver's car data once, but most views
    look at one or two drivers. Fetching all twenty (about 200 MB from OpenF1 for a
    race) before the first chart can draw is what made the circuit map take a
    couple of minutes. Reading ``session.car_data[number]`` fetches just that
    driver; anything that walks the whole mapping fetches the rest.
    """

    # Three different drivers asked for one after another is a loop over the grid
    # (a throttle or speed comparison), not a single-driver view. From then on the
    # rest are fetched in parallel instead of one request at a time.
    BURST_AFTER = 3
    BURST_WORKERS = 4

    def __init__(self, numbers, loader):
        super().__init__()
        self._numbers = list(numbers)
        self._loader = loader
        self._tried = set()
        self._guard = threading.Lock()
        self._locks = {}
        self._bursting = False

    def _load(self, key):
        if key not in self._numbers:
            return
        with self._guard:
            lock = self._locks.setdefault(key, threading.Lock())
        with lock:                      # a second caller waits for the first fetch
            if key in self._tried:
                return
            self._tried.add(key)
            value = self._loader(key)
            if value is not None:
                dict.__setitem__(self, key, value)
        self._maybe_burst()

    def _maybe_burst(self):
        with self._guard:
            if self._bursting or len(self._tried) < self.BURST_AFTER:
                return
            self._bursting = True
        rest = [k for k in self._numbers if k not in self._tried]

        def run():
            from concurrent.futures import ThreadPoolExecutor

            def one(key):
                try:
                    self._load(key)
                except Exception:  # noqa: BLE001 - the caller that needs it will see it
                    log.exception("OpenF1 telemetry prefetch failed for driver %s", key)

            with ThreadPoolExecutor(self.BURST_WORKERS) as pool:
                list(pool.map(one, rest))

        threading.Thread(target=run, daemon=True).start()

    def _all(self):
        for key in self._numbers:
            self._load(key)

    def __missing__(self, key):
        self._load(key)
        if dict.__contains__(self, key):
            return dict.__getitem__(self, key)
        raise KeyError(key)

    def get(self, key, default=None):
        try:
            return self[key]
        except KeyError:
            return default

    def __contains__(self, key):
        self._load(key)
        return dict.__contains__(self, key)

    def __len__(self):                 # cheap on purpose: "is there any telemetry?"
        return len(self._numbers)

    def __iter__(self):
        self._all()
        return dict.__iter__(self)

    def keys(self):
        self._all()
        return dict.keys(self)

    def values(self):
        self._all()
        return dict.values(self)

    def items(self):
        self._all()
        return dict.items(self)


# --------------------------------------------------------------------------- #
# Telemetry
# --------------------------------------------------------------------------- #
def build_car_data(rows: list, t0: pd.Timestamp) -> pd.DataFrame:
    date = pd.to_datetime([_ts(r["date"]) for r in rows]).round("ms")
    frame = pd.DataFrame({
        "Date": date,
        # A channel can be null for a whole session: 2026 cars have no DRS (active
        # aero replaced it), so every sample's "drs" is null. Null is "off", not an
        # error that discards the driver's telemetry.
        "RPM": [_f(r.get("rpm")) for r in rows],
        "Speed": [_f(r.get("speed")) for r in rows],
        "nGear": [_i(r.get("n_gear")) for r in rows],
        "Throttle": [_f(r.get("throttle")) for r in rows],
        "Brake": [bool(r.get("brake")) for r in rows],
        "DRS": [_i(r.get("drs")) for r in rows],
        "Source": "car",
    }).sort_values("Date", kind="stable").reset_index(drop=True)
    frame["Time"] = frame["Date"] - t0
    frame["SessionTime"] = frame["Time"]
    return frame


def build_pos_data(rows: list, t0: pd.Timestamp) -> pd.DataFrame:
    date = pd.to_datetime([_ts(r["date"]) for r in rows]).round("ms")
    frame = pd.DataFrame({
        "Date": date,
        "Status": "OnTrack",
        "X": [_f(r.get("x")) for r in rows],
        "Y": [_f(r.get("y")) for r in rows],
        "Z": [_f(r.get("z")) for r in rows],
        "Source": "pos",
    }).sort_values("Date", kind="stable").reset_index(drop=True)
    frame["Time"] = frame["Date"] - t0
    frame["SessionTime"] = frame["Time"]
    return frame


# --------------------------------------------------------------------------- #
# The two lookups FastF1 makes against F1's timing server for every session
# --------------------------------------------------------------------------- #
_DRIVER_INFO: dict = {}
_SESSION_INFO: dict = {}


def _install_driver_info_fallback():
    """Answer FastF1's driver-list and session-info lookups from OpenF1.

    ``Session.load`` always asks F1 for both, whatever layers it is loading, and so
    do ``get_driver_color`` and friends (again, and slowly, on every driver of every
    request). With the server answering 401 each is a refused request counted
    against FastF1's hourly cap, and the app also loses its team colours. A session
    registered here is answered from OpenF1's data without a round trip.
    """
    import fastf1._api as api

    for name, registry in (("driver_info", _DRIVER_INFO), ("session_info", _SESSION_INFO)):
        original = getattr(api, name)
        if getattr(original, "_rlo_wrapped", False):
            continue

        def make(original, registry):
            def lookup(path, *args, **kwargs):
                if path in registry:
                    return registry[path]
                return original(path, *args, **kwargs)
            lookup._rlo_wrapped = True
            return lookup

        setattr(api, name, make(original, registry))


def build_session_info(record: dict) -> dict:
    """An OpenF1 session record in the shape of F1's SessionInfo feed."""
    return {
        "Meeting": {"Key": record["meeting_key"], "Name": record.get("circuit_short_name"),
                    "Location": record.get("location"),
                    "Country": {"Name": record.get("country_name"), "Code": record.get("country_code")},
                    "Circuit": {"Key": record["circuit_key"], "ShortName": record.get("circuit_short_name")}},
        "Key": record["session_key"], "Type": record.get("session_type"), "Name": record.get("session_name"),
        "StartDate": record.get("date_start"), "EndDate": record.get("date_end"),
        "GmtOffset": record.get("gmt_offset"), "Path": "", "Source": "OpenF1",
    }


def prime_session(session) -> None:
    """Register a session's driver list and session info before FastF1 loads it.

    Called only when FastF1 is about to load a session it has nothing stored for
    from a server that will refuse it, so its two unconditional lookups are
    answered here instead of costing two refused requests each.
    """
    record = find_session(session)
    drivers = fetch("drivers", {"session_key": record["session_key"]}, final=_final(session))
    _install_driver_info_fallback()
    _SESSION_INFO[session.api_path] = build_session_info(record)
    if drivers:
        _DRIVER_INFO[session.api_path] = build_driver_info(drivers)


def _install_lap_telemetry_patch():
    """Keep ``Lap.get_telemetry`` from fetching every driver's telemetry.

    FastF1 adds "driver ahead" and "distance to driver ahead" to a lap's merged
    telemetry, which needs the car data of all twenty drivers for that lap's
    window. With telemetry on disk that is free; fetched from OpenF1 it is twenty
    round trips (two minutes) before a single circuit map can draw, for channels
    nothing in this app reads. For sessions filled from OpenF1 the merge is done
    without them (the columns stay, empty, so the frame keeps its shape).
    """
    from fastf1.core import Lap, Laps

    for cls in (Lap, Laps):                  # one lap, and several laps together
        if getattr(cls.get_telemetry, "_rlo_wrapped", False):
            continue

        def make(original):
            def get_telemetry(self, *, frequency=None):
                if not getattr(self.session, "_rlo_openf1", False):
                    return original(self, frequency=frequency)
                pos = self.get_pos_data(pad=1, pad_side="both")
                car = self.get_car_data(pad=1, pad_side="both").add_distance().add_relative_distance()
                merged = pos.merge_channels(car, frequency=frequency).slice_by_lap(
                    self, interpolate_edges=True)
                merged["DriverAhead"] = ""
                merged["DistanceToDriverAhead"] = np.nan
                return merged

            get_telemetry._rlo_wrapped = True
            return get_telemetry

        cls.get_telemetry = make(cls.get_telemetry)


def build_driver_info(rows: list) -> dict:
    """OpenF1's /drivers in the shape of F1's DriverList feed."""
    out = {}
    for r in rows:
        number = str(r["driver_number"])
        out[number] = {
            "RacingNumber": number,
            "BroadcastName": r.get("broadcast_name") or "",
            "FullName": r.get("full_name") or "",
            "Tla": r.get("name_acronym") or "",
            "TeamName": r.get("team_name") or "",
            "TeamColour": (r.get("team_colour") or "9aa0a6").lstrip("#"),
            "FirstName": r.get("first_name") or "",
            "LastName": r.get("last_name") or "",
            "CountryCode": r.get("country_code") or "",
        }
    return out


# --------------------------------------------------------------------------- #
# Filling the session
# --------------------------------------------------------------------------- #
def _final(session) -> bool:
    """A session old enough that OpenF1's answer will not change any more."""
    try:
        return pd.Timestamp(session.date) < pd.Timestamp.now() - pd.Timedelta(hours=12)
    except Exception:  # noqa: BLE001
        return False


def _align_clock(session, rows: dict, fallback: pd.Timestamp) -> pd.Timestamp:
    """The OpenF1-derived instant matching SessionTime 0 of laps FastF1 already holds.

    A session F1 served laps for, but not telemetry, has its own clock. Telemetry,
    weather or messages filled from OpenF1 must be placed on THAT clock, or every
    time in them would be off by however far the two sources' zero points differ.
    """
    lag = START_LAG["race" if session.name in ("Race", "Sprint") else "other"]
    ours = {}
    for lap in rows.get("laps", []):
        if lap.get("date_start") and lap.get("lap_duration"):
            ours[(str(lap["driver_number"]), int(lap["lap_number"]))] = (
                _ts(lap["date_start"]) - lag + pd.Timedelta(seconds=lap["lap_duration"]))
    native = session._laps
    offsets = []
    for number, n, end in zip(native["DriverNumber"], native["LapNumber"], native["Time"]):
        key = (str(number), int(n))
        if key in ours and pd.notna(end):
            offsets.append(ours[key] - end)
    if len(offsets) < 5:
        return fallback
    return pd.Series(offsets).median().round("ms")


def fill_session(session, *, laps=True, telemetry=False, weather=False, messages=False) -> dict:
    """Fill ``session`` from OpenF1. Returns which layers were filled.

    Only the layers asked for are touched, so a session F1 served partly (laps but
    no weather, say) keeps what it has. Raises ``OpenF1Unavailable`` when the
    session cannot be built, leaving it exactly as FastF1 left it.
    """
    from fastf1.core import Laps, Telemetry

    record = find_session(session)
    key = record["session_key"]
    final = _final(session)
    get = lambda path, **params: fetch(path, {"session_key": key, **params}, final=final)  # noqa: E731

    rows = {"laps": get("laps"), "race_control": get("race_control"), "weather": get("weather")}
    drivers = get("drivers")
    if drivers:
        _install_driver_info_fallback()
        _DRIVER_INFO[session.api_path] = build_driver_info(drivers)
        if laps or telemetry:
            ensure_results(session, drivers, get("session_result"))
    if laps or telemetry:
        if not rows["laps"]:
            raise OpenF1Unavailable("OpenF1 has no laps for this session.")
        rows["stints"] = get("stints")
        rows["pit"] = get("pit")

    has_laps = getattr(session, "_laps", None) is not None
    t0 = getattr(session, "_t0_date", None)
    if t0 is None:
        t0 = session_clock(rows)
        if has_laps and not laps:
            t0 = _align_clock(session, rows, t0)
    loaded = {"laps": False, "telemetry": False, "weather": False, "messages": False}
    session._rlo_openf1 = True
    _install_lap_telemetry_patch()

    if getattr(session, "_t0_date", None) is None:
        session._t0_date = t0
    if getattr(session, "_session_info", None) is None:
        session._session_info = build_session_info(record)

    if (messages or laps) and rows["race_control"]:
        session._race_control_messages = build_race_control(rows["race_control"])
        loaded["messages"] = bool(messages)
    if weather and rows["weather"]:
        session._weather_data = build_weather(rows["weather"], t0)
        loaded["weather"] = True

    if laps:
        session._session_status = build_session_status(rows["race_control"], t0)
        started = session._session_status[session._session_status["Status"] == "Started"]
        session._session_start_time = started["Time"].iloc[0] if len(started) else None
        session._track_status = build_track_status(rows["race_control"], t0)
        session._total_laps = None
        if session.name in ("Race", "Sprint"):
            counts = [r["number_of_laps"] for r in get("session_result") if r.get("number_of_laps")]
            session._total_laps = max(counts) if counts else None

        frame = build_laps_frame(session, rows, t0)
        session._add_track_status_to_laps(frame)
        session._laps = Laps(frame, session=session, _force_default_cols=True)
        session._laps["LapStartDate"] = session._laps["LapStartTime"] + t0
        loaded["laps"] = True
    if (laps or loaded["messages"]) and getattr(session, "_laps", None) is not None:
        session._set_laps_deleted_from_rcm()
    if laps:
        session._check_lap_accuracy()

    if telemetry:
        with_laps = {str(l["driver_number"]) for l in rows["laps"]}
        numbers = [n for n in session.drivers if n in with_laps]

        def loader(endpoint, build):
            def load(number):
                data = get(endpoint, driver_number=int(number))
                if not data:
                    return None
                return Telemetry(build(data, t0), session=session, driver=number,
                                 drop_unknown_channels=True, _cast_default_cols=True)
            return load

        car = LazyTelemetry(numbers, loader("car_data", build_car_data))
        pos = LazyTelemetry(numbers, loader("location", build_pos_data))
        # OpenF1 has laps for some sessions but no car data at all (a few sprint
        # qualifyings and practices). One driver with data proves it is there; three
        # without prove it is not, and the layer is then reported as absent rather
        # than failing later with a bare KeyError.
        available = False
        for number in sorted(numbers, key=lambda n: -sum(1 for l in rows["laps"] if str(l["driver_number"]) == n))[:3]:
            car._load(number)
            if dict.__contains__(car, number):
                available = True
                break
        if not available:
            car, pos = LazyTelemetry([], None), LazyTelemetry([], None)
        session._car_data, session._pos_data = car, pos
        loaded["telemetry"] = available
        if getattr(session, "_laps", None) is not None and "LapStartDate" not in session._laps:
            session._laps["LapStartDate"] = session._laps["LapStartTime"] + t0
    return loaded
