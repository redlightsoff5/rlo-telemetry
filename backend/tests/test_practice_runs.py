"""Which practice laps count as race pace."""

import pandas as pd

from metrics import detect_stints, practice_run, stint_catalogue


def stint(times, driver="AAA", **flags):
    """A stint whose first and last laps are the out and in laps."""
    n = len(times)
    return pd.DataFrame({
        "Driver": driver, "Team": "T", "Stint": 1.0, "Compound": "MEDIUM", "FreshTyre": True,
        "LapNumber": [float(i + 1) for i in range(n)], "secs": times,
        "isPit": [i in (0, n - 1) for i in range(n)],
        "isDeleted": [i in flags.get("deleted", ()) for i in range(n)],
        "hasYellow": [i in flags.get("yellow", ()) for i in range(n)],
        "isNeutral": [i in flags.get("neutral", ()) for i in range(n)],
        "tyreAge": [float(i + 1) for i in range(n)], "stintLap": range(1, n + 1),
    })


def chosen(df):
    return sorted(int(df.at[i, "LapNumber"]) for i in practice_run(df))


def test_deleted_and_yellow_laps_at_race_pace_do_not_split_the_run():
    df = stint([400, 90.0, 89.7, 89.7, 89.9, 90.6, 90.4, 90.5, 94], deleted=(2, 3, 6), yellow=(1,))
    assert chosen(df) == [2, 3, 4, 5, 6, 7, 8]
    assert detect_stints(df, "practice")[0]["laps"] == 7


def test_traffic_is_left_out_without_ending_the_run():
    df = stint([400, 93.3, 96.2, 92.7, 93.3, 92.6, 98.1, 93.3, 92.6, 100])
    assert chosen(df) == [2, 4, 5, 6, 8, 9]
    reasons = {l["lap"]: l["reason"] for l in stint_catalogue(df)[0]["laps"]}
    assert reasons[3] == "slow: traffic or a mistake" and reasons[1] == "in or out lap"
    assert reasons[2] is None


def test_push_and_cool_down_laps_are_not_a_race_run():
    df = stint([400, 96.6, 137.4, 95.3, 131.9, 94.8, 133.7, 94.9, 131.0, 94.7, 109])
    assert chosen(df) == []
    assert detect_stints(df, "practice") == []
    entry = stint_catalogue(df)[0]          # still offered, so it can be picked by hand
    assert not any(l["auto"] for l in entry["laps"])


def test_a_push_lap_before_the_run_is_not_part_of_it():
    df = stint([400, 86.0, 120.0, 90.0, 90.1, 90.2, 90.1, 90.4, 95])
    assert chosen(df) == [4, 5, 6, 7, 8]
    reasons = {l["lap"]: l["reason"] for l in stint_catalogue(df)[0]["laps"]}
    assert reasons[2] == "push lap" and reasons[3] == "cool-down lap"


def test_a_neutralised_lap_ends_the_run():
    df = stint([400, 90, 90, 90, 90, 90, 90, 90, 90, 95], neutral=(6,))
    assert chosen(df) == [2, 3, 4, 5, 6]
