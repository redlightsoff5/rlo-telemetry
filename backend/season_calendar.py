"""Season calendars, including one FastF1 does not have yet.

FastF1 publishes a season's schedule shortly before it starts. The calendar
itself is known months earlier, and OpenF1 carries it with every session time, so
the next season can be browsed as soon as it is announced. Three sources, in
order, and the first with any events wins:

1. FastF1's own schedule;
2. OpenF1's meetings and sessions;
3. a copy kept in ``backend/data``, for when OpenF1 is locked by a live session.

Whatever the source, callers get a FastF1 ``EventSchedule``, so a session built
from it behaves exactly like any other. The day FastF1 publishes the season it
takes over by itself.
"""

from __future__ import annotations

import datetime as _dt
import json
import logging
import threading
import time
from pathlib import Path

import fastf1
import fastf1.events
import pandas as pd

log = logging.getLogger("rlo")

DATA_DIR = Path(__file__).resolve().parent / "data"
_TTL = 6 * 3600.0
# A copy that came from the bundled file is a stand-in: ask again soon.
_TTL_FALLBACK = 600.0
_cache: dict[int, tuple[float, str, object]] = {}
_locks: dict[int, threading.Lock] = {}
_locks_guard = threading.Lock()

# OpenF1 names this circuit's town after the country; FastF1 does not, and the
# town is what joins one circuit's sessions across seasons.
_LOCATIONS = {"Bahrain": "Sakhir"}


def _offset(text) -> _dt.timedelta:
    """'-04:00:00' -> a timedelta. OpenF1 signs only the hours."""
    text = str(text or "00:00:00")
    sign = -1 if text.startswith("-") else 1
    hours, minutes, *_ = (int(p) for p in text.lstrip("+-").split(":"))
    return sign * _dt.timedelta(hours=hours, minutes=minutes)


def events_from_openf1(meetings: list, sessions: list) -> list[dict]:
    """OpenF1's meetings and sessions as this app's calendar events."""
    by_meeting: dict = {}
    for row in sessions:
        if not row.get("is_cancelled"):
            by_meeting.setdefault(row["meeting_key"], []).append(row)
    out = []
    for meeting in sorted(meetings, key=lambda m: m["date_start"]):
        rows = sorted(by_meeting.get(meeting["meeting_key"], []), key=lambda s: s["date_start"])
        # Testing has no race, and a cancelled Grand Prix is not a round.
        if meeting.get("is_cancelled") or not any(r["session_name"] == "Race" for r in rows):
            continue
        location = meeting.get("location") or meeting.get("circuit_short_name")
        out.append({
            "round": len(out) + 1,
            "name": meeting["meeting_name"],
            "officialName": meeting.get("meeting_official_name") or meeting["meeting_name"],
            "country": meeting.get("country_name"),
            "location": _LOCATIONS.get(location, location),
            "gmtOffset": meeting.get("gmt_offset"),
            "sessions": [{"name": r["session_name"], "start": r["date_start"]} for r in rows[:5]],
        })
    return out


def to_event_schedule(year: int, events: list[dict]):
    """Calendar events as the frame FastF1 would have returned for that season."""
    rows = []
    for event in events:
        tz = _dt.timezone(_offset(event.get("gmtOffset")))
        names = [s["name"] for s in event["sessions"]]
        row = {
            "RoundNumber": int(event["round"]), "Country": event["country"],
            "Location": event["location"], "OfficialEventName": event["officialName"],
            "EventName": event["name"],
            "EventFormat": "sprint_qualifying" if "Sprint" in names else "conventional",
            "F1ApiSupport": True,
        }
        for i in range(1, 6):
            item = event["sessions"][i - 1] if i <= len(event["sessions"]) else None
            start = pd.Timestamp(item["start"]) if item else None
            if start is not None and start.tzinfo is None:
                start = start.tz_localize("UTC")
            row[f"Session{i}"] = item["name"] if item else ""
            row[f"Session{i}Date"] = start.tz_convert(tz) if item else pd.NaT
            row[f"Session{i}DateUtc"] = start.tz_convert("UTC").tz_localize(None) if item else pd.NaT
        last = pd.Timestamp(event["sessions"][-1]["start"]).tz_convert(tz)
        row["EventDate"] = last.tz_localize(None).normalize()
        rows.append(row)
    return fastf1.events.EventSchedule(pd.DataFrame(rows), year=int(year), _force_default_cols=True)


def _from_openf1(year: int) -> list[dict]:
    import openf1_source

    if not openf1_source.supports(year):
        return []
    meetings = openf1_source.fetch("meetings", {"year": year}, final=False)
    sessions = openf1_source.fetch("sessions", {"year": year}, final=False) if meetings else []
    return events_from_openf1(meetings, sessions)


def _bundled(year: int) -> list[dict]:
    file = DATA_DIR / f"calendar_{int(year)}.json"
    if not file.exists():
        return []
    return json.loads(file.read_text(encoding="utf-8"))["events"]


def _load(year: int):
    failure = None
    try:
        frame = fastf1.get_event_schedule(year, include_testing=False)
        if frame is not None and len(frame):
            return "fastf1", frame
    except Exception as exc:  # noqa: BLE001 - the other sources may still have it
        failure = exc
    for source, read in (("openf1", _from_openf1), ("bundled", _bundled)):
        try:
            events = read(year)
            if events:
                return source, to_event_schedule(year, events)
        except Exception as exc:  # noqa: BLE001
            log.info("calendar %s: %s did not answer (%s)", year, source, exc)
            failure = failure or exc
    if failure is not None:
        raise failure
    return "none", None


def schedule_with_source(year: int):
    """``(source, EventSchedule or None)`` for a season, remembered for a while."""
    year = int(year)
    with _locks_guard:
        lock = _locks.setdefault(year, threading.Lock())   # one slow season, one queue
    with lock:
        hit = _cache.get(year)
        if hit:
            ttl = _TTL_FALLBACK if hit[1] in ("bundled", "none") else _TTL
            if time.time() - hit[0] < ttl:
                return hit[1], hit[2]
        try:
            source, frame = _load(year)
        except Exception:
            if hit:                     # an old calendar beats no calendar
                return hit[1], hit[2]
            raise
        _cache[year] = (time.time(), source, frame)
        return source, frame


def season_schedule(year: int):
    """The season's rounds (no testing). An empty frame when nobody has it."""
    _, frame = schedule_with_source(year)
    return frame if frame is not None else pd.DataFrame(columns=["RoundNumber"])


def warm(year: int) -> None:
    """Fetch a season's calendar in the background, if it is not in memory yet."""
    def run():
        try:
            schedule_with_source(year)
        except Exception as exc:  # noqa: BLE001 - whoever asks for it will retry
            log.info("calendar %s could not be warmed: %s", year, exc)

    if int(year) not in _cache:
        threading.Thread(target=run, name=f"calendar-{year}", daemon=True).start()


def next_season_known(current: int) -> bool:
    """Is next season's calendar out? The bundled copy answers without a request."""
    if (DATA_DIR / f"calendar_{current + 1}.json").exists():
        return True
    try:
        return len(season_schedule(current + 1)) > 0
    except Exception:  # noqa: BLE001 - not being able to tell is a no
        return False


def season_started(year: int, now: pd.Timestamp | None = None) -> bool:
    """Has the season's first session begun? True when nobody can say."""
    now = now if now is not None else pd.Timestamp.now("UTC").tz_localize(None)
    try:
        first = pd.to_datetime(season_schedule(year)["Session1DateUtc"]).min()
    except Exception:  # noqa: BLE001
        return True
    return bool(pd.isna(first) or now >= first)


def session_from_calendar(year: int, rnd: int, code: str, missing: Exception | None = None):
    """A FastF1 session for a season FastF1 has no schedule for.

    When FastF1 does have the schedule, the session asked for is simply not in
    it, and the answer says which ones that weekend has.
    """
    source, frame = schedule_with_source(year)
    try:
        event = frame.get_event_by_round(int(rnd))
    except (AttributeError, ValueError):
        raise ValueError(f"Round {rnd} does not exist in {year}.") from missing
    if source == "fastf1":
        names = [event.get(f"Session{i}") for i in range(1, 6)]
        listed = ", ".join(n for n in names if isinstance(n, str) and n and n != "None")
        raise ValueError(f"The {event['EventName']} {year} has no {code} session. "
                         f"It has: {listed}.") from missing
    return event.get_session(code)
