"""The next season's calendar, and what happens around sessions not yet run."""

import datetime as dt
import json
import threading
import time
from types import SimpleNamespace
from unittest import mock

import pandas as pd
import pytest

import core
import season_calendar as sc


@pytest.fixture(autouse=True)
def _fresh():
    sc._cache.clear()
    yield
    sc._cache.clear()


def _meeting(key, name, **kw):
    return {"meeting_key": key, "meeting_name": name, "location": "Somewhere", "country_name": "X",
            "date_start": f"2027-0{key}-01T00:00:00+00:00", "gmt_offset": "03:00:00", **kw}


def _session(key, name, start, **kw):
    return {"meeting_key": key, "session_name": name, "date_start": start, **kw}


def test_testing_and_cancelled_weekends_are_not_rounds():
    meetings = [_meeting(1, "Testing"), _meeting(2, "Off", is_cancelled=True), _meeting(3, "Real")]
    sessions = [_session(1, "Day 1", "2027-01-01T10:00:00+00:00"),
                _session(2, "Race", "2027-02-01T10:00:00+00:00"),
                _session(3, "Race", "2027-03-02T10:00:00+00:00"),
                _session(3, "Practice 1", "2027-03-01T10:00:00+00:00")]
    events = sc.events_from_openf1(meetings, sessions)
    assert [(e["round"], e["name"]) for e in events] == [(1, "Real")]
    assert [s["name"] for s in events[0]["sessions"]] == ["Practice 1", "Race"]


def test_negative_offsets_apply_to_the_minutes_too():
    assert sc._offset("-03:30:00") == dt.timedelta(hours=-3, minutes=-30)
    assert sc._offset("05:30:00") == dt.timedelta(hours=5, minutes=30)


def test_bundled_2027_is_complete_and_builds_real_sessions():
    events = sc._bundled(2027)
    assert len(events) == 24
    assert all(len(e["sessions"]) == 5 and e["sessions"][-1]["name"] == "Race" for e in events)
    frame = sc.to_event_schedule(2027, events)
    assert (frame["EventFormat"] == "sprint_qualifying").sum() == 10
    session = frame.get_event_by_round(1).get_session("R")
    assert session.date == pd.Timestamp("2027-03-14 15:00")


def test_sources_are_tried_in_order_and_the_copy_is_the_last_resort():
    with mock.patch("fastf1.get_event_schedule", return_value=pd.DataFrame()), \
            mock.patch.object(sc, "_from_openf1", side_effect=RuntimeError("locked")):
        source, frame = sc.schedule_with_source(2027)
    assert source == "bundled" and len(frame) == 24


def test_fastf1_takes_over_when_it_has_the_season():
    theirs = pd.DataFrame({"RoundNumber": [1]})
    with mock.patch("fastf1.get_event_schedule", return_value=theirs), \
            mock.patch.object(sc, "_from_openf1") as openf1:
        assert sc.schedule_with_source(2027) == ("fastf1", theirs)
    openf1.assert_not_called()


def test_an_unknown_season_is_empty_not_an_error():
    with mock.patch("fastf1.get_event_schedule", return_value=pd.DataFrame()), \
            mock.patch.object(sc, "_from_openf1", return_value=[]):
        assert sc.schedule_with_source(2031) == ("none", None)
        assert len(sc.season_schedule(2031)) == 0


def test_a_session_in_the_future_is_refused_without_downloading():
    future = SimpleNamespace(date=dt.datetime(2099, 1, 2, 15, 0))
    with mock.patch("fastf1.get_session", return_value=future):
        with pytest.raises(core.SessionNotStarted, match="02 January 2099, 15:00 UTC"):
            core.load_session(2099, 1, "R")
    assert not core._loading


def test_a_cached_session_does_not_wait_for_another_one_loading():
    ready = object()
    key = core._cache_key(2098, 1, "Q")
    core._SESSION_CACHE[key] = {"session": ready, "loaded": {"laps": True}, "ts": time.time(),
                                "provisional": False}
    got = []
    try:
        with core._session_lock:            # somebody is downloading a session
            reader = threading.Thread(target=lambda: got.append(core.load_session(2098, 1, "Q")))
            reader.start()
            reader.join(3)
            assert got == [ready]
    finally:
        core._SESSION_CACHE.pop(key, None)


def test_a_session_being_upgraded_is_not_served_half_filled():
    key = core._cache_key(2098, 2, "Q")
    core._SESSION_CACHE[key] = {"session": object(), "loaded": {"laps": True}, "ts": time.time(),
                                "provisional": False}
    core._loading.add(key)
    try:
        assert core._cached_session(key, {"laps": True}) is None
    finally:
        core._loading.discard(key)
        core._SESSION_CACHE.pop(key, None)


def test_seasons_offers_next_year_but_opens_on_the_one_with_data():
    import app as app_module
    client = app_module.app.test_client()
    fake = mock.Mock(wraps=dt.date)
    fake.today.return_value = dt.date(2026, 12, 25)
    with mock.patch.object(app_module._dt, "date", fake), \
            mock.patch.object(sc, "warm"), mock.patch.object(sc, "season_started", return_value=True):
        data = client.get("/api/seasons").get_json()
    assert data["seasons"][:2] == [2027, 2026] and data["default"] == 2026


def test_a_session_the_weekend_does_not_have_is_named(monkeypatch):
    events = json.loads((sc.DATA_DIR / "calendar_2027.json").read_text(encoding="utf-8"))["events"]
    frame = sc.to_event_schedule(2027, events)
    monkeypatch.setattr(sc, "schedule_with_source", lambda year: ("fastf1", frame))
    with pytest.raises(ValueError, match="has no FP2 session. It has: Practice 1, Sprint Qualifying"):
        sc.session_from_calendar(2027, 1, "FP2")
    with pytest.raises(ValueError, match="Round 40 does not exist"):
        sc.session_from_calendar(2027, 40, "R")
