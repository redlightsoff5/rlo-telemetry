"""Who is demonstrably fastest through each piece of the circuit.

The segment ranking answers one segment at a time. This answers the whole lap
at once, over the canonical partition — every corner and every piece between
corners, no official sectors, because sectors overlap that partition and a map
cannot colour the same metre twice.

WHY A SEGMENT USUALLY HAS NO WINNER — measured before any of this was built

Ranking a segment by one lap per driver looked decisive and is not. Measured on
the cache, per segment, over corners and straights alike:

    gap between the quickest two, one lap each      median 10-32 ms
    the same driver's own scatter across their laps  median 43-57 ms

Between the best two of twenty-two cars the gap is an order statistic: the top
two are nearly tied however wide the field. So a map coloured by "lowest
number" would be colouring noise. Three things were measured to find out what
CAN be claimed:

1. LAP SELECTION. Split-half repeatability — deal a driver's eight quickest
   clean laps into two halves, work out the winner from each half, and count
   how often the halves agree. At Spa, over 25 segments:

       2 drivers   fastest lap 76 %   median of laps 88 %
       3 drivers               72 %                  80 %
       5 drivers               48 %                  60 %
       21 drivers              36 %                  52 %

   A median beats a single lap everywhere, so the figure published here is a
   median. It is still only just repeatable past three drivers, which is the
   same story the gate tells below.

2. TRACK EVOLUTION. In qualifying a driver's scatter is mostly the track
   rubbering in: a straight line in lap number explains 71 % of it and cuts the
   scatter from 57 ms to 27 ms. In a race it explains almost nothing — Spa
   0.95x, Monza 1.08x, i.e. fitting fuel and tyre age to eight points makes the
   estimate worse, not better. So the trend is removed only when it
   demonstrably shrinks the scatter, decided once per session on a
   session-level statistic and published either way.

3. THE GATE. With all of that — qualifying, detrended, every clean lap — the
   share of segments whose winner clears 2 sigma:

       2 drivers   49 %      4 drivers   23 %
       3 drivers   37 %      5 drivers   16 %      whole field   12 %

   Two or three drivers is a real answer with half the lap coloured and half
   honestly grey. Four or five is mostly grey, and the whole field is grey
   almost everywhere — which is why the field view is built as an ambiguity
   report and not as a map of winners.
"""

from __future__ import annotations

import numpy as np

from comparison import ComparisonValidationError
from core import num, secs_to_str
from metrics import section_reading
from section_ranking import (
    DERIVED_GEOMETRY_NOTE,
    SECTION_RANKING, choose_reference, map_outline, section_error, to_car_metres,
)

DOMINANCE = {
    # Measured: two drivers resolve 49 % of the lap, three 37 %, four 23 % and
    # five 16 %. Past three there is no map left to draw, so the endpoint
    # refuses instead of returning a picture that is mostly grey.
    "min_drivers": 2,
    "max_drivers": 3,
    # Clean laps read per driver. Eight is where the split-half test was run;
    # more would be slower to load for a shrinking gain in the standard error.
    "max_laps": 8,
    # And the fewest a driver can take part with. One lap is not a median: it is
    # closer to that driver's best, and ranking it against everybody else's
    # middle lap compares two different statistics. Found on real data — at
    # Monza 2026 one driver had a single clean lap and came out 2.8 s clear
    # through a corner, which is not a corner time, it is an estimator change.
    "min_laps": 2,
    # Below four laps a straight line through them is not a trend, it is an
    # interpolation, so the plain median is used instead.
    "min_laps_for_trend": 4,
    # The trend is kept only when it shrinks the scatter by at least this much.
    # Measured: qualifying 0.72, Spa race 0.95, Monza race 1.08.
    "trend_keeps_below": 0.85,
    # A winner is called at two standard errors of the difference, the same
    # convention the strategy model uses for its verdict.
    "sigmas": 2.0,
}

MODES = ("selected", "field")


# --------------------------------------------------------------------------- #
# One driver, one segment: a figure and how well it is known
# --------------------------------------------------------------------------- #
def _reading(car: dict, reference: dict, start: float, end: float):
    """One lap's time through the segment, on that lap's own axis."""
    a = to_car_metres(float(start), car, reference)
    b = to_car_metres(float(end), car, reference)
    hit = section_reading({"dist": car["dist"], "t": car["t"], "speed": car["speed"]}, a, b)
    return None if hit is None else hit


def segment_times(cars: list, reference: dict, segment: dict) -> tuple[list, list]:
    """``(seconds, lap numbers)`` for every lap of one driver that can be read."""
    seconds, laps = [], []
    for car in cars:
        if car["lapDistance"] < SECTION_RANKING["min_lap_coverage"] * reference["lapDistance"]:
            continue
        hit = _reading(car, reference, segment["start"], segment["end"])
        if hit is None or hit["samples"] < SECTION_RANKING["min_samples"]:
            continue
        error = hit["boundaryErrorS"]
        if error is not None and error > SECTION_RANKING["max_boundary_error_s"]:
            continue
        seconds.append(hit["seconds"])
        laps.append(car["lap"] if car["lap"] is not None else len(laps))
    return seconds, laps


def figure(seconds: list, laps: list, *, detrend: bool) -> dict | None:
    """What this driver's time through the segment is, and how well it is known.

    With a trend removed the figure is the fitted value at the middle of their
    laps, which is what the driver was doing once the track had settled where it
    settled. Without one it is the median. Either way ``se`` is the standard
    error OF THAT FIGURE, which is what a comparison between two drivers needs —
    never the raw scatter, which describes one lap.
    """
    n = len(seconds)
    if n < DOMINANCE["min_laps"]:
        return None
    y = np.asarray(seconds, dtype=float)
    if detrend and n >= DOMINANCE["min_laps_for_trend"]:
        design = np.column_stack([np.ones(n), np.asarray(laps, dtype=float)])
        coef, *_ = np.linalg.lstsq(design, y, rcond=None)
        middle = float(np.median(laps))
        residual = y - design @ coef
        sigma = float(np.sqrt(float(residual @ residual) / (n - 2)))
        return {"seconds": float(coef[0] + coef[1] * middle),
                "se": sigma / float(np.sqrt(n)), "laps": n, "detrended": True}
    median = float(np.median(y))
    if n < 2:
        # One lap says nothing about its own repeatability. It is published,
        # and it can never win a segment, because it has no error bar.
        return {"seconds": median, "se": None, "laps": 1, "detrended": False}
    sigma = float(np.std(y, ddof=1))
    # Standard error of a median, not of a mean: 1.253 sigma / sqrt(n).
    return {"seconds": median, "se": 1.253 * sigma / float(np.sqrt(n)),
            "laps": n, "detrended": False}


def trend_helps(samples: list) -> tuple[bool, float | None]:
    """Whether removing a straight line in lap number shrinks this session.

    Decided once, on the median over every driver-and-segment cell, so that no
    individual cell can pick the model that happens to flatter it. Returns
    ``(apply, median ratio of residual scatter to raw scatter)``.
    """
    ratios = []
    for seconds, laps in samples:
        n = len(seconds)
        if n < DOMINANCE["min_laps_for_trend"]:
            continue
        y = np.asarray(seconds, dtype=float)
        raw = float(np.std(y, ddof=1))
        if raw <= 0:
            continue
        design = np.column_stack([np.ones(n), np.asarray(laps, dtype=float)])
        coef, *_ = np.linalg.lstsq(design, y, rcond=None)
        residual = y - design @ coef
        ratios.append(float(np.sqrt(float(residual @ residual) / (n - 2))) / raw)
    if not ratios:
        return False, None
    median = float(np.median(ratios))
    return median <= DOMINANCE["trend_keeps_below"], median


# --------------------------------------------------------------------------- #
# The alignment floor: what the anchoring itself could be wrong by
# --------------------------------------------------------------------------- #
def alignment_floor(cars: list, reference: dict, segment: dict) -> float:
    """How much two cars' times through this segment could differ from nothing.

    Measured hold-out, the way the anchoring was: drop the S2 line from the
    anchors so every boundary past S1 is placed by interpolation instead of
    known, read the segment again, and take the median difference two cars pick
    up. Circuit- and segment-specific — 1 to 8 ms in the cache, against a
    driver's own scatter of 27 to 57 ms, so it is the small term. It is measured
    rather than assumed because it is the only part of the uncertainty that no
    number of extra laps can reduce.
    """
    anchored = [car for car in cars if car["knots"]]
    if not reference["knots"] or len(anchored) < 4:
        return 0.0
    # Before the S1 line the S2 anchor changes nothing, so there is nothing to
    # measure and nothing to charge for.
    if float(segment["start"]) < reference["knots"][1]:
        return 0.0
    saved = {id(car): list(car["knots"]) for car in anchored}
    keep = list(reference["knots"])
    base = {}
    for car in anchored:
        hit = _reading(car, reference, segment["start"], segment["end"])
        base[id(car)] = None if hit is None else hit["seconds"]
    try:
        for car in anchored:
            full = saved[id(car)]
            car["knots"] = [full[0], full[1], full[3]]
        reference["knots"] = [keep[0], keep[1], keep[3]]
        held = {}
        for car in anchored:
            hit = _reading(car, reference, segment["start"], segment["end"])
            held[id(car)] = None if hit is None else hit["seconds"]
    finally:
        for car in anchored:
            car["knots"] = saved[id(car)]
        reference["knots"] = keep
    deltas = [held[key] - base[key] for key in base
              if base.get(key) is not None and held.get(key) is not None]
    if len(deltas) < 4:
        return 0.0
    pairs = [abs(a - b) for i, a in enumerate(deltas) for b in deltas[i + 1:]]
    return float(np.median(pairs))


# --------------------------------------------------------------------------- #
# The verdict for one segment
# --------------------------------------------------------------------------- #
def uncertainty(first: dict, second: dict, floor: float) -> float | None:
    """The band the margin has to clear, and what goes into it.

    Two independent standard errors and the alignment floor, added in
    quadrature. A driver with a single lap has no standard error, so no
    comparison involving them can resolve — that is the honest outcome, not a
    reason to invent one.
    """
    if first.get("se") is None or second.get("se") is None:
        return None
    return float(np.sqrt(first["se"] ** 2 + second["se"] ** 2 + float(floor) ** 2))


def verdict(cells: list, floor: float) -> dict:
    """Who owns a segment, or why nobody does.

    ``cells`` are ``(driver, figure)`` pairs. The result always names the
    nominal fastest — the lowest number, which is a fact — and separately
    whether that lead is larger than the uncertainty, which is a claim.
    """
    usable = [(driver, item) for driver, item in cells if item is not None]
    if not usable:
        return {"status": "unavailable", "winner": None, "nominal": None,
                "reason": "Ningún piloto tiene una lectura utilizable de este tramo"}
    usable.sort(key=lambda pair: pair[1]["seconds"])
    (best_driver, best) = usable[0]
    if len(usable) < 2:
        return {"status": "unavailable", "winner": None, "nominal": best_driver,
                "seconds": num(best["seconds"], 3), "laps": best["laps"],
                "reason": "Sólo un piloto tiene una lectura utilizable de este tramo"}
    (second_driver, second) = usable[1]
    margin = second["seconds"] - best["seconds"]
    band = uncertainty(best, second, floor)
    limit = None if band is None else DOMINANCE["sigmas"] * band
    resolved = limit is not None and margin >= limit
    # Everyone the leader cannot be TOLD APART from — which is not the same as
    # everyone the leader cannot be COMPARED to. A comparison with no defined
    # uncertainty is missing evidence, and counting it as a tie would report a
    # crowded segment on the strength of not having measured it.
    close, incomparable = [], []
    for driver, item in usable:
        if driver == best_driver:
            continue
        band_to = uncertainty(best, item, floor)
        if band_to is None:
            incomparable.append(driver)
        elif item["seconds"] - best["seconds"] < DOMINANCE["sigmas"] * band_to:
            close.append(driver)
    comparable = 1 + len(usable) - 1 - len(incomparable)
    return {
        "status": "resolved" if resolved else "tie",
        "winner": best_driver if resolved else None,
        "nominal": best_driver,
        "seconds": num(best["seconds"], 3),
        "laps": best["laps"],
        "runnerUp": second_driver,
        "runnerUpSeconds": num(second["seconds"], 3),
        "runnerUpLaps": second["laps"],
        "margin": num(margin, 3),
        "uncertainty": num(band, 4) if band is not None else None,
        "threshold": num(limit, 4) if limit is not None else None,
        "alignmentFloor": num(floor, 4),
        "indistinguishable": len(close),
        "incomparable": len(incomparable),
        # How compressed the field is here, on a scale the whole grid can be
        # drawn with: 0 means the leader stands alone, and it rises towards 1 as
        # more of the field crowds inside the uncertainty. Both the count and
        # the fraction are published — the count is what a reader quotes, the
        # fraction is what a colour scale can use across circuits. Measured
        # against the drivers who could actually be compared, and absent rather
        # than zero when there are none.
        "contested": num(len(close) / comparable, 3) if comparable >= 2 else None,
        "drivers": len(usable),
        "comparable": comparable,
        "reason": None if resolved else (
            "Ningún piloto tiene margen suficiente sobre el segundo"
            if band is not None else
            "Sin margen de error en alguna de las dos lecturas: no se puede decidir"),
    }


# --------------------------------------------------------------------------- #
# The whole lap at once
# --------------------------------------------------------------------------- #
def _partition(catalogue: dict) -> list:
    """The pieces a dominance map may colour: corners and the tramos between
    them, in order. Official sectors are deliberately left out — they overlap
    this partition, and a map cannot colour the same metre twice."""
    pieces = [s for s in catalogue["segments"] if s["type"] in ("corner", "straight")]
    return sorted(pieces, key=lambda s: s["start"])


def _driver_row(info: dict, driver: str) -> dict:
    return {"driver": driver, "name": info.get("name") or driver, "team": info.get("team"),
            "color": info.get("color"), "styleIndex": info.get("styleIndex", 0)}


def dominance_payload(fleet: dict, catalogue: dict, corners: list, *,
                      mode: str = "selected", rule: str = "clean",
                      excluded: list | None = None, lap_distance: float | None = None) -> dict:
    """Every piece of the lap, judged in one pass.

    ``fleet`` is ``{driver: {"info": {...}, "cars": [car, ...]}}`` — the laps are
    loaded once by the caller and read here for every segment, so twenty
    segments cost one telemetry load rather than twenty.
    """
    every = [car for entry in fleet.values() for car in entry["cars"]]
    if len(fleet) < 2:
        raise section_error(
            "Hacen falta al menos dos pilotos con telemetría utilizable para comparar.",
            "insufficient_drivers", 404, excluded=excluded or [])
    reference = choose_reference(every)
    pieces = _partition(catalogue)
    # Twenty-two drivers and nothing to compare them on is not a result. Before
    # this the endpoint answered 200 with an empty list and the page read
    # "0 de 0 tramos con ganador", which looks like a measurement and is the
    # absence of one.
    geometry = catalogue.get("geometry") or {}
    # A derived partition is refused for the driver map, and only for it. Run
    # blind on 16 sessions with a published table, the winner of each segment
    # survived derivation (96-100 %) but the headline did not: who dominates
    # the lap changed in 2 of 16 sessions with two drivers and 4 of 16 with
    # three, and a driver's share swung by up to 34 points — with no signal
    # available at request time that says which sessions those are. The full
    # field is kept: it claims no dominator, and its contestedness survives.
    if mode == "selected" and geometry.get("source") == "derived":
        raise section_error(
            "Este circuito no publica tabla de curvas y la segmentación deducida de la vuelta no "
            "basta para adjudicar el circuito a un piloto: en pruebas a ciegas, quién domina "
            "cambia en 2 a 4 de cada 16 sesiones y no hay forma de saber de antemano en cuáles. "
            "El ranking por tramo y la vista de parrilla completa sí están disponibles.",
            "derived_geometry_low_confidence", 422, geometry=geometry)
    if not pieces:
        raise section_error(
            "No se puede construir la segmentación de curvas y tramos para esta sesión: "
            "ni hay geometría de curvas publicada ni se puede deducir de la traza de posición.",
            "no_segment_geometry", 422, geometry=geometry)
    total_m = float(lap_distance or reference["lapDistance"])

    # Every reading, once. The trend decision needs all of them before any
    # figure can be published, so the readings are taken first and kept.
    samples: dict[tuple, tuple] = {}
    for segment in pieces:
        if not segment["rankable"]:
            continue
        for driver, entry in fleet.items():
            seconds, laps = segment_times(entry["cars"], reference, segment)
            if len(seconds) >= DOMINANCE["min_laps"]:
                samples[(segment["id"], driver)] = (seconds, laps)
    detrend, ratio = trend_helps(list(samples.values()))

    rows, summary = [], {}
    for driver in fleet:
        summary[driver] = {**_driver_row(fleet[driver]["info"], driver),
                           "segments": 0, "corners": 0, "straights": 0,
                           "metres": 0.0, "seconds": 0.0, "gain": 0.0}
    tie_m = out_m = 0.0
    for segment in pieces:
        base = {"id": segment["id"], "type": segment["type"], "name": segment["name"],
                "label": segment["label"], "start": segment["start"], "end": segment["end"],
                "length": segment["length"]}
        if not segment["rankable"]:
            out_m += float(segment["length"])
            rows.append({**base, "status": "unavailable", "winner": None, "nominal": None,
                         "reason": f"Mide {segment['length']:.0f} m: por debajo del mínimo "
                                   f"de {SECTION_RANKING['min_length_m']:.0f} m que se puede medir"})
            continue
        floor = alignment_floor(every, reference, segment)
        cells = [(driver, figure(*samples[(segment["id"], driver)], detrend=detrend)
                  if (segment["id"], driver) in samples else None)
                 for driver in fleet]
        answer = verdict(cells, floor)
        rows.append({**base, **answer})
        if answer["status"] == "resolved":
            hit = summary[answer["winner"]]
            hit["segments"] += 1
            hit["corners" if segment["type"] == "corner" else "straights"] += 1
            hit["metres"] += float(segment["length"])
            hit["seconds"] += float(answer["seconds"])
            hit["gain"] += float(answer["margin"])
        elif answer["status"] == "tie":
            tie_m += float(segment["length"])
        else:
            out_m += float(segment["length"])

    won_m = sum(item["metres"] for item in summary.values())
    for item in summary.values():
        item["metres"] = num(item["metres"], 1)
        item["share"] = num(100.0 * (item["metres"] or 0) / total_m, 1) if total_m else None
        item["seconds"] = num(item["seconds"], 3)
        item["gain"] = num(item["gain"], 3)
    ordered = sorted(summary.values(),
                     key=lambda item: (-(item["metres"] or 0), -item["segments"], item["driver"]))
    # Twenty-one rows of zeroes are not a summary. With the whole field only the
    # drivers who actually took a segment are listed, and the rest are counted:
    # "nobody else won anything" is one fact, not twenty-one.
    empty = sum(1 for item in ordered if not item["segments"])
    if mode == "field":
        ordered = [item for item in ordered if item["segments"]]
    resolved = sum(1 for row in rows if row["status"] == "resolved")
    ties = sum(1 for row in rows if row["status"] == "tie")
    unavailable = sum(1 for row in rows if row["status"] == "unavailable")
    return {
        "mode": mode,
        "rule": rule,
        "segmentGeometry": catalogue.get("geometry"),
        "segments": rows,
        "summary": ordered,
        "counts": {"segments": len(rows), "resolved": resolved, "tie": ties,
                   "unavailable": unavailable, "drivers": len(fleet),
                   "withoutSegments": empty},
        "metres": {"lap": num(total_m, 1), "won": num(won_m, 1), "tie": num(tie_m, 1),
                   "unavailable": num(out_m, 1),
                   "resolvedShare": num(100.0 * won_m / total_m, 1) if total_m else None},
        "reference": {
            "driver": reference["driver"], "lap": reference["lap"],
            "lapTime": secs_to_str(reference["lapSeconds"]),
            "lapDistance": num(reference["lapDistance"], 1),
            "anchored": bool(reference["knots"]),
        },
        "laps": {driver: len(entry["cars"]) for driver, entry in fleet.items()},
        "trend": {"applied": detrend, "ratio": num(ratio, 3) if ratio is not None else None,
                  "term": "número de vuelta"},
        "sigmas": DOMINANCE["sigmas"],
        "excluded": sorted(excluded or [], key=lambda item: item["driver"]),
        "corners": [{"label": c.get("label"), "number": c.get("number"),
                     "distance": c.get("distance"), "x": c.get("x"), "y": c.get("y")}
                    for c in (corners or [])],
        "map": map_outline(reference),
        "thresholds": dict(DOMINANCE),
        "methodology": methodology(mode, detrend, ratio, len(fleet), catalogue.get("geometry")),
    }


def methodology(mode: str, detrend: bool, ratio: float | None, drivers: int,
                geometry: dict | None = None) -> dict:
    resolvable = {2: "49 %", 3: "37 %", 4: "23 %", 5: "16 %"}.get(drivers, "12 %")
    derived = (geometry or {}).get("source") == "derived"
    return {
        "source": ((DERIVED_GEOMETRY_NOTE if derived else "")
                   + "Telemetría FastF1 de varias vueltas limpias por piloto: distancia, tiempo, "
                   "velocidad y posición. Los tramos son el catálogo canónico del circuito, los "
                   "mismos metros que usa el ranking por tramo."),
        "filtering": (f"Hasta {DOMINANCE['max_laps']} vueltas limpias por piloto, las más rápidas, "
                      "pasadas por el filtro canónico de vueltas limpias (fuera vueltas de box, "
                      "borradas, neutralizadas y las más lentas que el umbral de ritmo). Se comparan "
                      "curvas y tramos: los sectores oficiales se dejan fuera porque se solapan con "
                      "esa partición y el mapa no puede pintar el mismo metro dos veces."),
        "calculation": (
            "El tiempo de un piloto en un tramo es la MEDIANA de sus vueltas, no su mejor vuelta: "
            "partiendo las vueltas de cada piloto en dos mitades, la mediana coincide consigo misma "
            "en el 88 % de los tramos con dos pilotos y la vuelta rápida sólo en el 76 %. "
            + ("Se le ha quitado además la evolución de la pista (una recta en el número de vuelta), "
               f"que aquí reduce la dispersión a {ratio:.2f} de la original. " if detrend and ratio
               else "No se le quita ninguna tendencia: aquí ajustar una no reduce la dispersión, "
                    "así que restarla sólo añadiría ruido. ")
            + "Gana el tramo quien saque al segundo más de dos veces la incertidumbre de la "
            "comparación, que es el error estándar de cada uno de los dos sumado en cuadratura con "
            "el suelo de alineación de ese tramo. Si no lo saca, el tramo es un empate técnico y no "
            "se adjudica a nadie."),
        "assumptions": ("Todas las vueltas son de esta sesión. El tramo se define en metros de la "
                        "vuelta de referencia y se lleva a cada traza por las líneas de sector, "
                        "igual que en el ranking por tramo."),
        "limitations": (
            "Medido sobre la caché: con este método se resuelve alrededor del "
            f"{resolvable} de los tramos con {drivers} piloto{'s' if drivers != 1 else ''}. "
            "Cuantos más pilotos se comparan, menos tramos tienen ganador — entre los dos más "
            "rápidos de veintidós coches la diferencia es casi siempre menor que el error, y por eso "
            "la parrilla completa se publica como informe de ambigüedad y no como mapa de ganadores. "
            "Un empate técnico no dice que los pilotos vayan igual de rápido: dice que esta medida "
            "no puede distinguirlos."
            + (" En carrera la dispersión de un piloto entre vueltas no es combustible ni neumático "
               "—explican menos del 5 %— sino el propio piloto, así que promediar más vueltas la "
               "reduce despacio." if not detrend else "")),
    }


__all__ = [
    "DOMINANCE", "MODES", "segment_times", "figure", "trend_helps",
    "alignment_floor", "uncertainty", "verdict", "dominance_payload", "methodology",
]
