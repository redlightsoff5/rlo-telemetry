"""The race as it actually unfolded, lap by lap.

One session load produces every driver's whole race: where they were, how far
behind, when they pitted, what the flags were doing, and when it ended for them.
Nothing here predicts or explains a strategy — it reports timing.

Two decisions shape the whole module.

**Cumulative time, not summed lap times.** ``Laps.Time`` is the session clock as
each car crosses the line, at the timing feed's own precision. Adding up
displayed lap times instead would accumulate a rounding error that grows with
every lap and would put the gap out by more than the gaps being measured.

**Lap granularity, everywhere.** ``Laps.TrackStatus`` says a lap was run under a
safety car; it does not say for which metres, and neither does anything else
FastF1 publishes. So a safety car is a property of a LAP here, exactly as it is
in the telemetry race context, and never a band drawn at an invented position
inside one.
"""

from __future__ import annotations

import math

import pandas as pd

from core import num, secs_to_str, td_to_seconds
from metrics import race_context


# How the timing feed says a race ENDED, as opposed to stopped. The vocabulary
# differs between sources — "+1 Lap" in one, a bare "Lapped" in another — and
# all of them mean the car was still running at the flag. Anything outside this
# set is a car whose race ended early.
CLASSIFIED_FINISHES = ("finished", "lapped")


def _clean_int(value):
    try:
        if value is None or (isinstance(value, float) and math.isnan(value)):
            return None
        if pd.isna(value):
            return None
        return int(value)
    except Exception:  # noqa: BLE001
        return None


def _results_index(session) -> dict:
    """Finish position, classified status and name, per driver abbreviation."""
    out = {}
    try:
        results = session.results
        if results is None or results.empty:
            return out
        for _, row in results.iterrows():
            abbr = row.get("Abbreviation")
            if not isinstance(abbr, str) or not abbr.strip():
                continue
            name = row.get("FullName")
            if not isinstance(name, str) or not name.strip():
                name = f"{row.get('FirstName', '')} {row.get('LastName', '')}".strip()
            out[abbr] = {
                "position": _clean_int(row.get("Position")),
                "status": row.get("Status") if isinstance(row.get("Status"), str) else None,
                "name": name or abbr,
                "team": row.get("TeamName") if isinstance(row.get("TeamName"), str) else None,
                "gridPosition": _clean_int(row.get("GridPosition")),
            }
    except Exception:  # noqa: BLE001
        return out
    return out


def _classified_as_lapped(status: str | None) -> int | None:
    """Laps down read off the classified status, e.g. "+1 Lap" -> 1.

    The status string is the only place the timing feed states this outright, so
    it is preferred over anything inferred from lap counts.
    """
    if not isinstance(status, str):
        return None
    text = status.strip()
    if not text.startswith("+"):
        return None
    head = text[1:].strip().split(" ")[0]
    try:
        return int(head)
    except ValueError:
        return None


def _retired(status: str | None) -> bool:
    """Did this driver's race end early?

    "Finished", "Lapped" and "+N Lap(s)" are all classified finishes: the car
    was running at the flag. Anything else — Accident, Engine, Collision,
    Withdrew, Disqualified — is not, and the lap it happened on is the driver's
    last recorded lap and nothing finer. The feed carries no within-lap moment
    for a retirement, so none is invented.
    """
    if not isinstance(status, str) or not status.strip():
        return False
    if status.strip().lower() in CLASSIFIED_FINISHES:
        return False
    return _classified_as_lapped(status) is None


def build_race_trace(session, *, year: int, round_number: int, session_code: str,
                     event_key: str, colors: dict) -> dict:
    """Every driver's race, from one loaded session."""
    laps = session.laps
    if laps is None or laps.empty:
        return {"schemaVersion": "1.0", "drivers": [], "totalLaps": 0,
                "events": _empty_events(), "available": False,
                "reason": "La sesión no publicó vueltas cronometradas."}

    results = _results_index(session)
    series_id = lambda abbr: f"{year}:{event_key}:r{round_number}:{session_code}:{abbr}"

    # Elapsed session time at the line, per driver per lap. This is the spine of
    # everything below: positions, gaps and laps-down are all read off it.
    elapsed: dict[str, dict[int, float]] = {}
    rows: dict[str, dict[int, dict]] = {}
    for abbr, group in laps.groupby("Driver"):
        if not isinstance(abbr, str):
            continue
        per_lap = {}
        times = {}
        for _, lap in group.sort_values("LapNumber").iterrows():
            number = _clean_int(lap.get("LapNumber"))
            if number is None:
                continue
            at = td_to_seconds(lap.get("Time"))
            if at is not None:
                times[number] = float(at)
            context = race_context(lap, session_code) or {}
            per_lap[number] = {
                "lap": number,
                "position": _clean_int(lap.get("Position")),
                "elapsed": num(at, 3),
                "lapSeconds": td_to_seconds(lap.get("LapTime")),
                "lapTime": secs_to_str(td_to_seconds(lap.get("LapTime"))),
                "compound": (lap.get("Compound")
                             if isinstance(lap.get("Compound"), str) else None),
                "stint": _clean_int(lap.get("Stint")),
                "tyreLife": _clean_int(lap.get("TyreLife")),
                "pitIn": bool(context.get("pitIn")),
                "pitOut": bool(context.get("pitOut")),
                "sc": bool(context.get("sc")),
                "vsc": bool(context.get("vsc")),
                "red": bool(context.get("red")),
                "yellow": bool(context.get("yellow")),
                "trackStatus": context.get("trackStatus"),
            }
        if per_lap:
            rows[abbr] = per_lap
        if times:
            elapsed[abbr] = times

    if not rows:
        return {"schemaVersion": "1.0", "drivers": [], "totalLaps": 0,
                "events": _empty_events(), "available": False,
                "reason": "Sin tiempos acumulados utilizables en esta sesión."}

    all_laps = sorted({number for per_lap in rows.values() for number in per_lap})
    total_laps = max(all_laps) if all_laps else 0

    # The leader at each lap is whoever crossed the line for that lap first, and
    # the leader's own cumulative time is the reference the gaps are measured
    # against. Both come from the same clock.
    leader_time = {}
    leader_abbr = {}
    for number in all_laps:
        best = None
        for abbr, times in elapsed.items():
            at = times.get(number)
            if at is None:
                continue
            if best is None or at < best[1]:
                best = (abbr, at)
        if best is not None:
            leader_time[number] = best[1]
            leader_abbr[number] = best[0]

    # Laps the leader had completed by any given moment, for laps-down.
    leader_progress = sorted((at, number) for number, at in leader_time.items())

    def leader_laps_at(moment: float) -> int | None:
        done = None
        for at, number in leader_progress:
            if at <= moment + 1e-9:
                done = number
            else:
                break
        return done

    drivers = []
    for abbr, per_lap in rows.items():
        info = results.get(abbr, {})
        colour = colors.get(abbr, {})
        status = info.get("status")
        classified_down = _classified_as_lapped(status)
        retired = _retired(status)
        ordered = [per_lap[number] for number in sorted(per_lap)]
        last_lap = ordered[-1]["lap"] if ordered else None

        for row in ordered:
            at = elapsed.get(abbr, {}).get(row["lap"])
            reference = leader_time.get(row["lap"])
            row["gapToLeader"] = (num(at - reference, 3)
                                 if at is not None and reference is not None else None)
            # How many laps the leader was ahead AT THE MOMENT this car crossed
            # the line. A lapped car's time gap is real but is not comparable
            # with a lead-lap car's without this number beside it.
            row["lapsDown"] = None
            if at is not None:
                ahead = leader_laps_at(at)
                if ahead is not None:
                    row["lapsDown"] = max(0, ahead - row["lap"])
            row["isLeader"] = leader_abbr.get(row["lap"]) == abbr

        drivers.append({
            "id": series_id(abbr),
            "driver": abbr,
            "name": info.get("name") or abbr,
            "team": info.get("team"),
            "color": colour.get("color"),
            "styleIndex": colour.get("styleIndex", 0),
            "finishPosition": info.get("position"),
            "gridPosition": info.get("gridPosition"),
            "status": status,
            # Both are stated: the classified "+1 Lap" when the feed says so,
            # and the retirement lap when the race simply stopped producing laps.
            "classifiedLapsDown": classified_down,
            # What the LAP TIMES say at the end, beside what the feed classified.
            # The two can disagree — a car classified "Lapped" that still
            # completed the leader's lap count, for instance — and neither is
            # rewritten to agree with the other.
            "lapsDownAtFinish": (ordered[-1].get("lapsDown") if ordered else None),
            "retired": retired,
            "retiredOnLap": last_lap if retired else None,
            "lapsCompleted": last_lap,
            "laps": ordered,
        })

    drivers.sort(key=lambda item: (item["finishPosition"] is None,
                                   item["finishPosition"] or 999, item["driver"]))
    return {
        "schemaVersion": "1.0",
        "available": True,
        "year": year,
        "round": round_number,
        "session": session_code,
        "eventKey": event_key,
        "totalLaps": total_laps,
        "drivers": drivers,
        "events": _events(rows, drivers, all_laps),
        "methodology": _methodology(),
    }


def _empty_events():
    return {"safetyCar": [], "virtualSafetyCar": [], "redFlag": [],
            "pit": [], "retirements": [], "segments": []}


def _events(rows: dict, drivers: list, all_laps: list) -> dict:
    """Race-wide events, all at lap granularity.

    A lap counts as a safety-car lap when ANY car ran it under that status: the
    flag is a property of the race, and a car already in the pits may not carry
    the status on its own lap row.
    """
    def any_flag(number, field):
        return any(per_lap.get(number, {}).get(field) for per_lap in rows.values())

    safety = [n for n in all_laps if any_flag(n, "sc")]
    virtual = [n for n in all_laps if any_flag(n, "vsc")]
    red = [n for n in all_laps if any_flag(n, "red")]

    pit = []
    for item in drivers:
        for row in item["laps"]:
            if row["pitIn"] or row["pitOut"]:
                pit.append({
                    "seriesId": item["id"], "driver": item["driver"], "lap": row["lap"],
                    "pitIn": row["pitIn"], "pitOut": row["pitOut"],
                    "compound": row["compound"], "stint": row["stint"],
                    "tyreLife": row["tyreLife"],
                })

    retirements = [{"seriesId": item["id"], "driver": item["driver"],
                    "lap": item["retiredOnLap"], "status": item["status"]}
                   for item in drivers if item["retired"] and item["retiredOnLap"]]

    return {
        "safetyCar": safety,
        "virtualSafetyCar": virtual,
        "redFlag": red,
        "pit": pit,
        "retirements": retirements,
        # Where a stoppage cuts the race in two. Cumulative time is NOT re-based
        # across one: the session clock runs while the field is stationary, so a
        # lap that spans the stoppage carries the stopped time. The gap between
        # two cars largely survives that, because both were stopped — but the
        # lap either side is flagged rather than quietly corrected.
        "segments": _segments(red, all_laps),
    }


def _segments(red_laps: list, all_laps: list) -> list:
    """The race split at red-flag laps, so a consumer can see the discontinuity."""
    if not red_laps or not all_laps:
        return []
    out = []
    start = all_laps[0]
    for number in red_laps:
        if number > start:
            out.append({"from": start, "to": number, "endsWith": "red"})
        start = number
    if start <= all_laps[-1]:
        out.append({"from": start, "to": all_laps[-1], "endsWith": None})
    return out


def _methodology() -> dict:
    return {
        "source": "Timing oficial vía FastF1: Laps.Time, Laps.Position, Laps.TrackStatus, "
                  "Laps.PitInTime/PitOutTime, Laps.Compound/Stint/TyreLife y la tabla de "
                  "resultados de la sesión.",
        "filtering": "Ninguno. Se publican todas las vueltas cronometradas de todos los "
                     "pilotos; la selección de cuáles se dibujan es del cliente.",
        "calculation": "El tiempo acumulado es el reloj de sesión al cruzar la línea, no la "
                       "suma de tiempos de vuelta redondeados. La diferencia al líder es ese "
                       "acumulado menos el del líder EN LA MISMA VUELTA. Las vueltas de "
                       "retraso son las que el líder llevaba completadas en el instante en "
                       "que ese coche cruzó la línea.",
        "assumptions": "El líder de una vuelta es quien la completó antes. La posición es la "
                       "que publica el timing, no una reconstrucción.",
        "limitations": "Todo es de granularidad de VUELTA. El estado de pista dice que una "
                       "vuelta se corrió bajo coche de seguridad, no en qué metros, así que "
                       "no se dibuja ninguna banda dentro de una vuelta. Un abandono se marca "
                       "en la última vuelta registrada y no en un momento dentro de ella. El "
                       "tiempo acumulado no se re-basa tras una bandera roja: el reloj corre "
                       "con los coches parados, y las vueltas afectadas se señalan en vez de "
                       "corregirse en silencio.",
    }


__all__ = ["build_race_trace"]
