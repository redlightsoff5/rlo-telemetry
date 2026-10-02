"""Cross-check the API against FastF1 directly.

Every number the UI shows is re-derived here straight from the FastF1
DataFrames, independently of the code that produces the API payloads, and the
two are compared. A chart that renders is not a chart that is correct.

Run:  python backend/validate.py [year round session ...]
Default targets are the sessions in the local cache.
"""

from __future__ import annotations

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

# Windows consoles still default to cp1252, which cannot encode the marks this
# script prints — and the one place it printed a non-ASCII character was the
# failure list, so a real mismatch crashed the reporter instead of being read.
for stream in (sys.stdout, sys.stderr):
    try:
        stream.reconfigure(encoding="utf-8", errors="replace")
    except (AttributeError, ValueError):  # not a reconfigurable text stream
        pass

import numpy as np
import pandas as pd

from app import app
from core import load_session

import api_v2
import section_ranking
import track_geometry

FAILURES: list[str] = []
CHECKS = 0


def check(label: str, got, expected, tol: float | None = None):
    """Compare one value, allowing a numeric tolerance."""
    global CHECKS
    CHECKS += 1
    ok = False
    if tol is not None and isinstance(got, (int, float)) and isinstance(expected, (int, float)):
        ok = abs(got - expected) <= tol
    else:
        ok = got == expected
    if not ok:
        FAILURES.append(f"{label}: API={got!r} FastF1={expected!r}")
    return ok


def validate(client, year: int, rnd: int, code: str):
    print(f"\n=== {year} round {rnd} {code} " + "=" * 30)
    base = f"year={year}&round={rnd}&session={code}"

    session = load_session(year, rnd, code)
    laps = session.laps
    if laps is None or laps.empty:
        print("  no lap data, skipping")
        return

    # ---------------- fastest lap ---------------- #
    overview = client.get(f"/api/v2/overview?{base}").get_json()
    if "error" in overview:
        print("  overview error:", overview["error"])
        return
    timed = laps.dropna(subset=["LapTime"])
    ff1_fastest = timed.loc[timed["LapTime"].idxmin()]
    kpi = next((k for k in overview["kpis"] if k["id"] == "fastestLap"), None)
    check("fastest lap driver", kpi["driver"], ff1_fastest["Driver"])
    ff1_time = ff1_fastest["LapTime"].total_seconds()
    api_secs = _parse_time(kpi["value"])
    check("fastest lap time", api_secs, round(ff1_time, 3), tol=0.0011)
    print(f"  fastest lap        {kpi['driver']} {kpi['value']}  (FastF1 {ff1_time:.3f}s)")

    # ---------------- speed trap ---------------- #
    kpi_st = next((k for k in overview["kpis"] if k["id"] == "topSpeed"), None)
    if "SpeedST" in laps and laps["SpeedST"].notna().any():
        ff1_st = float(laps["SpeedST"].max())
        check("speed trap value", kpi_st["value"], ff1_st, tol=0.5)
        ff1_driver = laps.loc[laps["SpeedST"].idxmax(), "Driver"]
        check("speed trap driver", kpi_st["driver"], ff1_driver)
        print(f"  speed trap         {kpi_st['driver']} {kpi_st['value']} km/h  (FastF1 {ff1_st:.0f})")
    else:
        check("speed trap absent -> null", kpi_st["value"], None)
        print("  speed trap         no data -> null (correct)")

    # ---------------- lap counts ---------------- #
    check("driver count", overview["counts"]["drivers"], int(laps["Driver"].nunique()))
    check("lap count", overview["counts"]["laps"], int(len(laps)))

    # ---------------- sectors & ideal lap ---------------- #
    sectors = client.get(f"/api/v2/sectors?{base}").get_json()
    if "error" not in sectors:
        for row in sectors["rows"][:6]:
            abbr = row["driver"]
            d = laps[laps["Driver"] == abbr]
            for i, col in ((1, "Sector1Time"), (2, "Sector2Time"), (3, "Sector3Time")):
                vals = d[col].dropna()
                if vals.empty or row[f"s{i}"] is None:
                    continue
                # The API only counts sectors from representative laps, so its
                # best can never be faster than FastF1's best over all laps.
                if row[f"s{i}"] < round(vals.min().total_seconds(), 3) - 0.0011:
                    FAILURES.append(
                        f"{abbr} S{i}: API {row[f's{i}']} faster than any FastF1 sector "
                        f"({vals.min().total_seconds():.3f})")
                global CHECKS
                CHECKS += 1
            # ideal lap must equal the sum of its own three sectors
            if None not in (row["s1"], row["s2"], row["s3"]):
                check(f"{abbr} ideal = S1+S2+S3", row["ideal"],
                      round(row["s1"] + row["s2"] + row["s3"], 3), tol=0.0011)
            # the theoretical lap can never be slower than the real one
            if row["ideal"] is not None and row["fastest"] is not None:
                CHECKS += 1
                if row["ideal"] > row["fastest"] + 0.0011:
                    FAILURES.append(f"{abbr}: ideal lap {row['ideal']} slower than real {row['fastest']}")
        print(f"  sector matrix      {len(sectors['rows'])} drivers, ideal-lap identity checked")

        # ---------------- timing table coherence ---------------- #
        # Every value in a "fastest lap" row must come from that same lap.
        for row in sectors["timing"]["fastestLap"][:6]:
            lap_rows = laps[(laps["Driver"] == row["driver"]) & (laps["LapNumber"] == row["lap"])]
            if lap_rows.empty:
                FAILURES.append(f"{row['driver']}: lap {row['lap']} not found in FastF1")
                continue
            lap = lap_rows.iloc[0]
            CHECKS += 1
            for key, col in (("s1", "Sector1Time"), ("s2", "Sector2Time"), ("s3", "Sector3Time")):
                if row[key] is not None and pd.notna(lap[col]):
                    check(f"{row['driver']} snapshot {key}", row[key],
                          round(lap[col].total_seconds(), 3), tol=0.0011)
            for key, col in (("speedI1", "SpeedI1"), ("speedST", "SpeedST")):
                if row[key] is not None and pd.notna(lap[col]):
                    check(f"{row['driver']} snapshot {key}", row[key], float(lap[col]), tol=0.5)
        print("  timing snapshot    every column verified against its own lap")

        # SpeedST and telemetry max must not be conflated.
        bests = {r["driver"]: r for r in sectors["timing"]["sessionBest"]}
        for abbr, row in list(bests.items())[:5]:
            d = laps[laps["Driver"] == abbr]
            if "SpeedST" in d and d["SpeedST"].notna().any():
                check(f"{abbr} session-best SpeedST", row["speedST"], float(d["SpeedST"].max()), tol=0.5)

    # ---------------- pace distribution ---------------- #
    pace = client.get(f"/api/v2/pace?{base}").get_json()
    if "error" not in pace:
        for row in pace["drivers"][:5]:
            values = sorted(l["seconds"] for l in row["laps"])
            check(f"{row['driver']} n", row["stats"]["n"], len(values))
            check(f"{row['driver']} min", row["stats"]["min"], round(values[0], 3), tol=0.0011)
            check(f"{row['driver']} median", row["stats"]["median"],
                  round(float(np.percentile(values, 50)), 3), tol=0.0011)
            check(f"{row['driver']} q1", row["stats"]["q1"],
                  round(float(np.percentile(values, 25)), 3), tol=0.0011)
            check(f"{row['driver']} q3", row["stats"]["q3"],
                  round(float(np.percentile(values, 75)), 3), tol=0.0011)
            # every lap the API reports must exist in FastF1 with that time
            d = laps[laps["Driver"] == row["driver"]]
            for lap in row["laps"][:5]:
                match = d[d["LapNumber"] == lap["lap"]]
                CHECKS += 1
                if match.empty:
                    FAILURES.append(f"{row['driver']} lap {lap['lap']} missing in FastF1")
                elif abs(match.iloc[0]["LapTime"].total_seconds() - lap["seconds"]) > 0.0011:
                    FAILURES.append(f"{row['driver']} lap {lap['lap']} time mismatch")
                elif match.iloc[0].get("Compound") != lap["compound"]:
                    FAILURES.append(f"{row['driver']} lap {lap['lap']} compound mismatch")
        print(f"  pace distribution  {len(pace['drivers'])} drivers, quartiles + per-lap identity verified")

        # Team view must pool laps, not average medians.
        if pace["teams"]:
            team = pace["teams"][0]
            members = [d for d in pace["drivers"] if d["team"] == team["team"]]
            pooled = sorted(l["seconds"] for d in members for l in d["laps"])
            check(f"{team['team']} pooled n", team["stats"]["n"], len(pooled))
            check(f"{team['team']} pooled median", team["stats"]["median"],
                  round(float(np.percentile(pooled, 50)), 3), tol=0.0011)
            print(f"  team aggregation   {team['team']} pools {len(pooled)} laps (not a mean of medians)")

    # ---------------- long runs ---------------- #
    lr = client.get(f"/api/v2/longruns?{base}").get_json()
    if "stints" in lr and lr["stints"]:
        for stint in lr["stints"][:4]:
            d = laps[laps["Driver"] == stint["driver"]]
            for point in stint["points"]:
                match = d[d["LapNumber"] == point["lap"]]
                CHECKS += 1
                if match.empty or abs(match.iloc[0]["LapTime"].total_seconds() - point["seconds"]) > 0.0011:
                    FAILURES.append(f"long run {stint['driver']} lap {point['lap']} mismatch")
            laps_in = [p["lap"] for p in stint["points"]]
            check(f"long run {stint['driver']} length", stint["laps"], len(laps_in))
            # tyre age must be consistent with the source data
            for point in stint["points"][:3]:
                match = d[d["LapNumber"] == point["lap"]]
                if not match.empty and pd.notna(match.iloc[0].get("TyreLife")):
                    check(f"long run {stint['driver']} L{point['lap']} tyre age",
                          point["age"], float(match.iloc[0]["TyreLife"]), tol=0.5)
        print(f"  long runs          {len(lr['stints'])} stints, lap-by-lap identity verified")

    # ---------------- lap compare: delta must close the lap-time gap -------- #
    picks = [d["driver"] for d in (pace.get("drivers") or [])[:2]]
    if len(picks) == 2:
        cmp_ = client.get(f"/api/v2/lapcompare?{base}&drivers={picks[0]},{picks[1]}").get_json()
        if "error" not in cmp_ and len(cmp_["drivers"]) == 2:
            a, b = cmp_["drivers"]
            expected = round(b["lapSeconds"] - a["lapSeconds"], 3)
            check("lap compare final delta", b["delta"][-1], expected, tol=0.02)
            print(f"  lap compare        final Δ {b['delta'][-1]:+.3f}s vs real gap {expected:+.3f}s")

    # ---------------- section ranking --------------------------------------- #
    # The sector sections are the one place where a telemetry section time can
    # be checked against something timing-grade: they ARE the timing feed's own
    # sectors, and the anchored telemetry reading of the same metres has to land
    # on the same number. Everything else here is an identity the payload must
    # satisfy on its own: sorted, gaps that are gaps, and nobody both ranked and
    # excluded.
    sr2 = client.get(f"/api/v2/sectionranking?{base}&sector=2").get_json()
    if "error" not in sr2 and sr2.get("rows"):
        for row in sr2["rows"][:8]:
            try:
                lap = laps.pick_drivers(row["driver"]).pick_fastest()
            except Exception:  # noqa: BLE001
                lap = None
            if lap is None or pd.isna(lap.get("Sector2Time")):
                continue
            official = round(lap["Sector2Time"].total_seconds(), 3)
            check(f"{row['driver']} section lap", row["lap"], int(lap["LapNumber"]))
            check(f"{row['driver']} S2 published", row["seconds"], official, tol=0.0011)
            if row["alignment"] != "fraction":
                # The knots ARE the sector lines, so reading the metres between
                # them off the trace has to reproduce the sector time.
                check(f"{row['driver']} S2 from telemetry", row["telemetrySeconds"], official, tol=0.005)
        seconds = [r["seconds"] for r in sr2["rows"]]
        check("section ranking sorted", seconds == sorted(seconds), True)
        best = seconds[0]
        for row in sr2["rows"][:8]:
            check(f"{row['driver']} section delta", row["delta"], round(row["seconds"] - best, 3), tol=0.0011)
            check(f"{row['driver']} within resolution flag", row["withinResolution"],
                  row["rank"] > 1 and row["delta"] < sr2["resolution"])
        ranked = {r["driver"] for r in sr2["rows"]}
        for item in sr2["excluded"]:
            check(f"{item['driver']} excluded once", item["driver"] not in ranked, True)
            check(f"{item['driver']} exclusion has a reason", bool(item.get("reason")), True)

        # One lap, three sections: they add up to that lap and to nothing else.
        sr1 = client.get(f"/api/v2/sectionranking?{base}&sector=1").get_json()
        sr3 = client.get(f"/api/v2/sectionranking?{base}&sector=3").get_json()
        rows_by = lambda payload: {r["driver"]: r for r in payload.get("rows", [])}  # noqa: E731
        one, two, three = rows_by(sr1), rows_by(sr2), rows_by(sr3)
        for abbr in sorted(set(one) & set(two) & set(three))[:8]:
            try:
                lap = laps.pick_drivers(abbr).pick_fastest()
            except Exception:  # noqa: BLE001
                continue
            if lap is None or pd.isna(lap.get("LapTime")):
                continue
            check(f"{abbr} S1+S2+S3 = lap", round(one[abbr]["seconds"] + two[abbr]["seconds"]
                                                  + three[abbr]["seconds"], 3),
                  round(lap["LapTime"].total_seconds(), 3), tol=0.0021)

        # ---- the segment catalogue, on this circuit's real geometry -------- #
        # Corners and straights are ONE partition of the lap. On real geometry
        # that has to hold to the metre: no hole between two pieces, no metre
        # counted twice, and the whole lap covered. A future "who dominates the
        # circuit" map adds these up, and a map that adds up to most of a lap
        # is a map that is wrong somewhere.
        catalogue = sr2["catalogue"]
        lap_metres = sr2["reference"]["lapDistance"]
        pieces = sorted([s for s in catalogue["segments"] if s["type"] in ("corner", "straight")],
                        key=lambda s: s["start"])
        if pieces:
            check("partition starts at the line", pieces[0]["start"], 0.0, tol=0.05)
            check("partition ends at the line", pieces[-1]["end"], lap_metres, tol=0.15)
            worst = max((abs(b["start"] - a["end"]) for a, b in zip(pieces, pieces[1:])), default=0.0)
            check("partition has no gaps or overlaps", worst < 0.05, True)
            check("partition covers the lap once",
                  round(sum(p["length"] for p in pieces), 1), round(lap_metres, 1), tol=0.3)
        for segment in catalogue["segments"]:
            check(f"{segment['id']} says where it came from", bool(segment.get("provenance")), True)
            check(f"{segment['id']} length agrees with its metres",
                  segment["length"], round(segment["end"] - segment["start"], 1), tol=0.11)
            check(f"{segment['id']} fraction agrees with its metres",
                  segment["startFraction"], segment["start"] / lap_metres, tol=0.001)

        def ask(segment_id):
            body = client.get(f"/api/v2/sectionranking?{base}&segment={segment_id}").get_json()
            return None if "error" in body else body

        # A corner: named after its corner, read for entry / minimum / exit, on
        # the same metres the catalogue publishes, and drawn on the map.
        corner_entry = next((s for s in catalogue["segments"]
                             if s["type"] == "corner" and s["rankable"]), None)
        if corner_entry:
            cs = ask(corner_entry["id"])
            if cs:
                section = cs["section"]
                check("corner title", section["title"], f"Turn T{corner_entry['corner']}")
                check("corner metres are the catalogue's",
                      (section["start"], section["end"]), (corner_entry["start"], corner_entry["end"]))
                check("corner metrics", [m["key"] for m in section["metrics"]],
                      ["entrySpeed", "minSpeed", "exitSpeed"])
                check("corner inside the lap",
                      0 <= section["start"] < section["end"] <= lap_metres + 1, True)
                on_map = [d for d in (cs.get("map") or {}).get("distance", [])
                          if section["start"] <= d <= section["end"]]
                check("corner is on the map", len(on_map) > 0, True)
                for row in cs["rows"][:5]:
                    check(f"{row['driver']} corner minimum is its lowest reading",
                          row["minSpeed"] <= min(row["entrySpeed"], row["exitSpeed"]) + 0.05, True)

        # A straight: it runs from one corner window's end to the next one's
        # start, and its Vmax is a reading of ITS metres — never of the corner
        # either side of it.
        straight_entry = next((s for s in catalogue["segments"]
                               if s["type"] == "straight" and s["rankable"]
                               and s.get("fromCorner") and s.get("toCorner")), None)
        if straight_entry:
            ss = ask(straight_entry["id"])
            before = next((s for s in catalogue["segments"]
                           if s["id"] == f"corner:{straight_entry['fromCorner']}"), None)
            after = next((s for s in catalogue["segments"]
                          if s["id"] == f"corner:{straight_entry['toCorner']}"), None)
            if ss and before and after:
                section = ss["section"]
                check("straight starts where the corner window ends",
                      section["start"], before["end"], tol=0.001)
                check("straight ends where the next window starts",
                      section["end"], after["start"], tol=0.001)
                check("straight is named for both corners",
                      section["title"].endswith(
                          f"T{straight_entry['fromCorner']} \u2192 T{straight_entry['toCorner']}"), True)
                check("straight metrics", [m["key"] for m in section["metrics"]],
                      ["entrySpeed", "maxSpeed", "exitSpeed", "speedGain"])
                check("straight headline is its Vmax", section["highlight"], "maxSpeed")
                for row in ss["rows"][:5]:
                    check(f"{row['driver']} Vmax is inside the straight",
                          row["maxSpeed"] >= max(row["entrySpeed"], row["exitSpeed"]) - 0.05, True)
                    check(f"{row['driver']} gain is Vmax minus entry",
                          row["speedGain"], round(row["maxSpeed"] - row["entrySpeed"], 1), tol=0.11)

        # The start/finish straight: two halves cut by the line, because a lap
        # begins and ends on it and a segment cannot cross it.
        # How straight a piece runs is a number, and one lap cannot supply it:
        # it is the median of every lap in the ranking, and it never reaches
        # the name.
        for segment in catalogue["segments"]:
            if segment["type"] != "straight":
                continue
            check(f"{segment['id']} is named for its corners",
                  segment["name"].startswith("Section "), True)
            if segment.get("straightness") is None:
                continue
            check(f"{segment['id']} straightness is a ratio",
                  0.0 < segment["straightness"] <= 1.0, True)
            check(f"{segment['id']} straightness is the median of the field",
                  segment["straightnessLaps"] >= len(sr2["rows"]) - 1, True)

        halves = [s for s in catalogue["segments"] if s.get("startFinish")]
        for half in halves:
            check(f"{half['id']} is named for the line", "meta" in half["name"], True)
            check(f"{half['id']} does not cross the line",
                  half["start"] >= -0.05 and half["end"] <= lap_metres + 0.05, True)
        if len(halves) == 2:
            check("the start/finish straight is published in two halves",
                  round(min(h["start"] for h in halves), 1), 0.0, tol=0.05)

        # A combination of two corners: the one segment built on demand.
        corner_list = [s for s in catalogue["segments"] if s["type"] == "corner"]
        if len(corner_list) >= 2:
            first, last = corner_list[0]["corner"], corner_list[1]["corner"]
            gs = client.get(f"/api/v2/sectionranking?{base}&from={first}&to={last}").get_json()
            if "error" not in gs:
                check("combination title", gs["section"]["title"],
                      f"Secci\u00f3n T{first}\u2013T{last}")
                check("combination spans both windows",
                      (gs["section"]["start"], gs["section"]["end"]),
                      (corner_list[0]["start"], corner_list[1]["end"]))

        # ---- dominance: who owns the lap, and how much of it nobody does --- #
        # The map is drawn on the SAME partition, so the three states have to
        # tile it exactly: won + tied + unmeasured is the lap, to the metre. And
        # a winner may only be called where the margin cleared the band — the
        # one thing a coloured map can still get wrong after the maths is right.
        pair = [s["driver"] for s in sr2["rows"][:2]]
        dom = client.get(f"/api/v2/segmentdominance?{base}&drivers={','.join(pair)}").get_json()
        if "error" not in dom:
            rows = dom["segments"]
            m = dom["metres"]
            check("dominance covers the partition",
                  round(m["won"] + m["tie"] + m["unavailable"], 1), round(m["lap"], 1), tol=0.3)
            check("dominance uses the canonical partition",
                  sorted(r["id"] for r in rows),
                  sorted(s["id"] for s in catalogue["segments"]
                         if s["type"] in ("corner", "straight")))
            won_m = 0.0
            for row in rows:
                check(f"{row['id']} has one state",
                      row["status"] in ("resolved", "tie", "unavailable"), True)
                if row["status"] == "resolved":
                    won_m += row["length"]
                    check(f"{row['id']} winner cleared its own band",
                          row["margin"] >= row["threshold"], True)
                    check(f"{row['id']} winner is the nominal fastest",
                          row["winner"], row["nominal"])
                elif row["status"] == "tie":
                    # The whole point: a nominal fastest exists and is NOT a winner.
                    check(f"{row['id']} tie names nobody", row["winner"], None)
                    check(f"{row['id']} tie is inside its band",
                          row["threshold"] is None or row["margin"] < row["threshold"], True)
                if row.get("contested") is not None:
                    check(f"{row['id']} contestedness is a fraction",
                          0.0 <= row["contested"] < 1.0, True)
                    check(f"{row['id']} contestedness matches its count",
                          row["contested"],
                          round(row["indistinguishable"] / row["comparable"], 3), tol=0.0011)
            check("dominance won metres agree with the segments",
                  round(won_m, 1), round(m["won"], 1), tol=0.3)
            check("per-driver metres add up to the won metres",
                  round(sum(item["metres"] for item in dom["summary"]), 1),
                  round(m["won"], 1), tol=0.3)
            for item in dom["summary"]:
                check(f"{item['driver']} corners+sections = segments",
                      item["corners"] + item["straights"], item["segments"])
            # Two and three are offered; one and four are not.
            check("one driver is refused",
                  client.get(f"/api/v2/segmentdominance?{base}&drivers={pair[0]}").status_code, 400)
            four = [s["driver"] for s in sr2["rows"][:4]]
            if len(four) == 4:
                check("four drivers are refused",
                      client.get(f"/api/v2/segmentdominance?{base}"
                                 f"&drivers={','.join(four)}").status_code, 400)
            resolved = sum(1 for r in rows if r["status"] == "resolved")
            print(f"  dominance {'/'.join(pair):<11}{resolved} of {len(rows)} segments with a winner; "
                  f"{m['won']:.0f} + {m['tie']:.0f} + {m['unavailable']:.0f} = {m['lap']:.0f} m")

        # ---- the geometry behind the partition ----------------------------- #
        # A circuit FastF1 publishes no corner table for used to produce no
        # partition at all, and a dominance map that answered 200 with zero
        # segments. The fallback reads the corners off the reference lap. It is
        # checked BLIND here — the published table is hidden and the derived one
        # compared back against it — because a fallback nobody measures is a
        # fallback that quietly puts corners where the circuit has none.
        geometry = catalogue.get("geometry") or {}
        check("catalogue says where its geometry came from", geometry.get("source"), "official")
        blind_corners, derived_rows, matched = [], [], 0
        try:
            best = laps.pick_fastest()
            ref_lap, ref_tel = api_v2._lap_telemetry(session, str(best["Driver"]),
                                                     int(best["LapNumber"]), (year, rnd, code))
            reference_car = section_ranking.car_from_lap(str(best["Driver"]), ref_lap, ref_tel)
        except Exception:  # noqa: BLE001
            reference_car = None
        if reference_car is not None:
            blind_corners = track_geometry.derived_corners(reference_car)
            blind = section_ranking.segment_catalogue(reference_car, blind_corners, None,
                                                      cars=[reference_car])
            derived_rows = [s for s in blind["segments"] if s["type"] == "corner"]
            check("geometry can be derived without the corner table", len(derived_rows) > 0, True)
            check("derived geometry is labelled as derived", blind["geometry"]["source"], "derived")
            official_d = sorted(float(c["distance"]) for c in catalogue["corners"]
                                if c.get("distance") is not None)
            derived_d = [float(c["distance"]) for c in blind_corners]
            for distance in official_d:
                if derived_d and min(abs(distance - d) for d in derived_d) <= 120.0:
                    matched += 1
            check("derived geometry recovers most published corners",
                  matched >= 0.6 * max(1, len(official_d)), True)
            for row in derived_rows:
                check(f"{row['id']} claims no official corner number",
                      row["name"].startswith("Derived corner ") and row["label"].startswith("D"),
                      True)
                check(f"{row['id']} says derived_geometry",
                      "derived_geometry" in row["provenance"], True)
            blind_pieces = sorted([s for s in blind["segments"]
                                   if s["type"] in ("corner", "straight")],
                                  key=lambda s: s["start"])
            blind_worst = max((abs(b["start"] - a["end"])
                               for a, b in zip(blind_pieces, blind_pieces[1:])), default=0.0)
            check("derived partition has no gaps or overlaps", blind_worst < 0.05, True)
            check("derived partition covers the lap",
                  round(sum(p["length"] for p in blind_pieces), 1),
                  round(lap_metres, 1), tol=0.4)

        offered = [s for s in catalogue["segments"] if s["rankable"]]
        print(f"  section ranking    {len(sr2['rows'])} drivers; sector sections match the timing feed")
        if derived_rows:
            print(f"  derived geometry  {len(blind_corners)} corners deduced from the trace against "
                  f"a {len(catalogue['corners'])} publicadas; {matched} recuperadas en 120 m")
        print(f"  segment catalogue  {len(catalogue['segments'])} segments "
              f"({len(offered)} rankable) in {len(catalogue['types'])} types; "
              f"corners + sections cover {sum(p['length'] for p in pieces):.0f} "
              f"of {lap_metres:.0f} m")


def _parse_time(text):
    if not text:
        return None
    if ":" in text:
        m, s = text.split(":")
        return round(int(m) * 60 + float(s), 3)
    return round(float(text), 3)


def main():
    targets = []
    args = sys.argv[1:]
    while len(args) >= 3:
        targets.append((int(args[0]), int(args[1]), args[2]))
        args = args[3:]
    if not targets:
        targets = [
            (2026, 12, "FP1"),   # practice, mixed conditions
            (2026, 9, "Q"),      # qualifying
            (2026, 9, "R"),      # race
            (2025, 12, "R"),     # wet race
        ]

    client = app.test_client()
    for year, rnd, code in targets:
        try:
            validate(client, year, rnd, code)
        except Exception as exc:  # noqa: BLE001
            FAILURES.append(f"{year} {rnd} {code}: crashed — {exc}")

    print("\n" + "=" * 60)
    print(f"{CHECKS} checks run")
    if FAILURES:
        print(f"{len(FAILURES)} MISMATCHES:")
        for f in FAILURES[:40]:
            print("  ✗", f)
        sys.exit(1)
    print("All values match FastF1.")


if __name__ == "__main__":
    main()
