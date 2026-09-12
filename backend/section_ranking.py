"""Who is quickest through one piece of the circuit.

One lap per driver, the whole field, one section. The question is narrow on
purpose — "in THIS section, who is quickest and how does the rest line up?" —
and it is answered with a TIME, never a speed: a car can carry more speed
through a corner and still lose time in it.

Nothing in this module reads FastF1. ``car_from_lap`` turns a lap and its
telemetry into plain arrays once; everything after that is arithmetic on those
arrays, so every rule here is testable against a lap whose shape is known.

HOW A SECTION IS CARRIED FROM ONE CAR TO ANOTHER — measured, not chosen

A section is a pair of metres on the REFERENCE lap. Every other car's Distance
channel is integrated from its own speed, so the same piece of tarmac sits at a
slightly different metre on each car. Three ways of carrying a boundary across
were measured on 12 cached sessions (258 fastest laps), against the only thing
that is timing-grade on every lap — where it crossed the official S1 and S2
loops:

    the reference metres, as they are    Sector 2 error: median 66 ms, p95 288 ms
    the same fraction of each lap        median 52 ms, p95 188 ms   (dominance map)
    the same X/Y point on each path      median 68 ms, p95 226 ms

Distance does not drift uniformly, so dividing by lap length only half-corrects
it. Every lap also carries four points whose position is known for every car —
the start line, the two sector lines, the finish — so each axis is re-mapped
piecewise-linearly through them. Validated held out (the S2 line removed from
the knots and predicted): the same median boundary error (3.2 m), but p95 19.6 m
instead of 26.6 m and a worst case of 79 m instead of 142 m. The sector lines
are placed exactly as the telemetry comparison already places them
(``_sector_bounds``); a lap whose sector times do not add up to its lap time is
not used as an anchor and falls back to the fraction, and its row says so.

WHAT THE RANKING MAY CLAIM — also measured

Two drivers whose OFFICIAL sector 2 differs by g, put in order by this method:

    g under 50 ms       43–85 % right (a coin toss at the bottom)
    50–100 ms           87–88 %
    100–200 ms          95–97 %
    over 200 ms         99.6–99.7 %

A difference under a tenth is therefore inside the resolution of public
telemetry, and it is drawn that way rather than printed as a win.
"""

from __future__ import annotations

import math

import numpy as np
import pandas as pd

from comparison import ComparisonValidationError, _sector_bounds
from core import num, secs_to_str, td_to_seconds
from metrics import CORNER_TABLE, corner_windows, section_reading

SECTION_RANKING = {
    # The gap below which two drivers are not told apart. See the module note.
    "resolution_s": 0.10,
    # A boundary whose interpolation alone could eat half of that is not a
    # reading, it is a guess — see ``section_reading``. In the cache this
    # refuses the rare hole across a braking zone and nothing on a straight.
    "max_boundary_error_s": 0.05,
    # The telemetry workspace cannot show less than 40 m, and a range it can
    # show is a range this can rank.
    "min_length_m": 40.0,
    # The corner table's own floor: below this a window supports no reading.
    "min_samples": CORNER_TABLE["min_samples"],
    # Real laps differ in measured length by up to 2.4 % in the cache; a trace
    # far shorter than the reference did not run the lap.
    "min_lap_coverage": 0.95,
    # A timing row whose sectors do not add up to its lap time cannot anchor.
    "timing_row_tolerance_s": 0.05,
    "map_points": 900,
}

RULES = ("fastest", "representative")
RULE_LABELS = {
    "fastest": "la vuelta rápida válida de cada piloto",
    "representative": "la mejor vuelta representativa de cada piloto",
}

# Sections with a NAME. A name ships only with a source that ties it to corner
# numbers of this circuit's FastF1 geometry — never from memory, and never
# because it sounds right. Keyed by canonical event key, e.g.
#     "<event-key>": [{"id": "<id>", "name": "<nombre>", "from": "<curva>",
#                      "to": "<curva>", "source": "<url del plano oficial>"}]
# Until then an unnamed section is labelled by its corners, which is always true.
NAMED_SECTIONS: dict[str, list[dict]] = {}


def section_error(message: str, code: str, status: int = 422, **details) -> ComparisonValidationError:
    return ComparisonValidationError(message, code=code, status=status, details=details or None)


def _round_metre(value) -> int:
    """Half UP, like the client's Math.round.

    Python rounds .5 to even, so a boundary at 2636.5 m came out "2636 m" in
    the title the server writes and "2637 m" in the caption the client writes
    — the same section, printed two ways on the same card.
    """
    return int(math.floor(float(value) + 0.5))


def _metre(value):
    """A published metre. Adding zero folds -0.0 into 0.0: a trace whose first
    sample sits a hair before the line would otherwise print "-0.0 m"."""
    rounded = num(value, 1)
    return None if rounded is None else rounded + 0.0


# --------------------------------------------------------------------------- #
# One lap, as arrays
# --------------------------------------------------------------------------- #
def _timing_knots(lap, telemetry, dist) -> tuple[list | None, str | None]:
    """Start line, S1 line, S2 line and finish on this car's own axis.

    Placed by ``_sector_bounds`` — the telemetry comparison's own definition of
    where a sector line is on a trace — and used only when the lap's timing row
    agrees with itself.
    """
    lap_seconds = td_to_seconds(lap.get("LapTime"))
    sectors = [td_to_seconds(lap.get(f"Sector{i}Time")) for i in (1, 2, 3)]
    if lap_seconds is None or any(s is None for s in sectors):
        return None, "la vuelta no publica los tres tiempos de sector"
    if abs(sum(sectors) - lap_seconds) > SECTION_RANKING["timing_row_tolerance_s"]:
        return None, "sus tiempos de sector no suman su tiempo de vuelta"
    marks = _sector_bounds(lap, telemetry, float(dist[-1]))
    if len(marks) < 2 or marks[0].get("distance") is None or marks[1].get("distance") is None:
        return None, "no se pudieron situar las líneas de sector en la traza"
    d1, d2 = float(marks[0]["distance"]), float(marks[1]["distance"])
    # The trace starts AT the line, which is not always 0 m: the first sample
    # sits 0.1-0.8 m into the lap. The knot is where the trace starts.
    if not float(dist[0]) < d1 < d2 < float(dist[-1]):
        return None, "las líneas de sector caen fuera de orden en la traza"
    return [float(dist[0]), d1, d2, float(dist[-1])], None


def car_from_lap(driver: str, lap, telemetry, *, info: dict | None = None) -> dict | None:
    """One lap as the arrays the ranking reads, or None when it cannot be read."""
    if telemetry is None or getattr(telemetry, "empty", True):
        return None
    if "Distance" not in telemetry or "Time" not in telemetry:
        return None
    try:
        dist = pd.to_numeric(telemetry["Distance"], errors="coerce").to_numpy(dtype=float)
        elapsed = telemetry["Time"].dt.total_seconds().to_numpy(dtype=float)
    except (AttributeError, TypeError, ValueError):
        return None
    keep = np.isfinite(dist) & np.isfinite(elapsed)
    if int(keep.sum()) < 20:
        return None
    dist, elapsed = dist[keep], elapsed[keep]
    if not dist[-1] > 0:
        return None

    def channel(name):
        if name not in telemetry:
            return None
        values = pd.to_numeric(telemetry[name], errors="coerce").to_numpy(dtype=float)[keep]
        return values if np.isfinite(values).any() else None

    knots, anchor_note = _timing_knots(lap, telemetry, dist)
    info = info or {}
    number = lap.get("LapNumber")
    compound = lap.get("Compound")
    return {
        "driver": driver,
        "name": info.get("name") or driver,
        "team": info.get("team"),
        "color": info.get("color"),
        "styleIndex": info.get("styleIndex", 0),
        "lap": int(number) if number is not None and pd.notna(number) else None,
        "lapSeconds": td_to_seconds(lap.get("LapTime")),
        "compound": compound if isinstance(compound, str) else None,
        "dist": dist,
        "t": elapsed,
        "speed": channel("Speed"),
        # Position arrives in tenths of a metre. Only its shape is ever drawn.
        "x": channel("X"),
        "y": channel("Y"),
        "lapDistance": float(dist[-1]),
        "knots": knots,
        "anchorNote": anchor_note,
        "sectors": [td_to_seconds(lap.get(f"Sector{i}Time")) for i in (1, 2, 3)],
    }


# --------------------------------------------------------------------------- #
# Reference and alignment
# --------------------------------------------------------------------------- #
def choose_reference(cars: list) -> dict:
    """The quickest lap among the usable ones. Its metres are the section's."""
    return min(cars, key=lambda car: (
        car["lapSeconds"] if car["lapSeconds"] is not None else float("inf"), car["driver"]))


def alignment(car: dict, reference: dict) -> str:
    if car is reference:
        return "reference"
    return "anchored" if car["knots"] and reference["knots"] else "fraction"


def _axis_knots(car: dict) -> list:
    """The line-to-line span of a trace: where it starts and where it ends."""
    return [float(car["dist"][0]), float(car["lapDistance"])]


def to_car_metres(metre: float, car: dict, reference: dict) -> float:
    """A metre on the reference lap, carried onto this car's own axis.

    Through the four timing knots when both laps have them, otherwise through
    the start and the finish alone — the same fraction of the lap. Either way
    the result lies inside the car's trace: a section that begins on the start
    line begins where each car's trace begins, not a few decimetres before it.
    """
    if car is reference:
        low, high = _axis_knots(car)
        return min(max(float(metre), low), high)
    if car["knots"] and reference["knots"]:
        return float(np.interp(float(metre), reference["knots"], car["knots"]))
    return float(np.interp(float(metre), _axis_knots(reference), _axis_knots(car)))


# --------------------------------------------------------------------------- #
# Sections
# --------------------------------------------------------------------------- #
def section_catalogue(reference: dict, corners: list, event_key: str | None = None) -> dict:
    """Every predefined section this session can offer, on the reference axis.

    Official sectors, when the reference lap can place its sector lines; one
    window per corner, from the corner table's own non-overlapping geometry;
    and a named section only when it has been given a source.
    """
    windows = corner_windows(corners or [], reference["lapDistance"])
    sectors = []
    if reference["knots"]:
        k = reference["knots"]
        sectors = [{"id": f"s{i}", "number": i, "label": f"Sector {i}",
                    "start": _metre(k[i - 1]), "end": _metre(k[i])} for i in (1, 2, 3)]
    labels = [str(w["label"]) for w in windows]
    named = []
    for entry in NAMED_SECTIONS.get(str(event_key or "").strip().lower(), []):
        if (entry.get("source") and str(entry.get("from")) in labels
                and str(entry.get("to")) in labels):
            named.append({"id": str(entry["id"]), "name": str(entry["name"]),
                          "from": str(entry["from"]), "to": str(entry["to"]),
                          "source": str(entry["source"])})
    return {
        "sectors": sectors,
        "corners": [{"label": str(w["label"]), "number": w["number"], "distance": w["distance"],
                     "start": w["start"], "end": w["end"]} for w in windows],
        "named": named,
    }


def parse_section_request(args) -> dict | None:
    """What the query string asks for, or None for the default section."""
    def text(name):
        value = args.get(name)
        return str(value).strip() if value not in (None, "") else None

    if text("sector"):
        try:
            number = int(text("sector"))
        except ValueError:
            number = 0
        if number not in (1, 2, 3):
            raise section_error("El sector tiene que ser 1, 2 o 3.", "invalid_section", 400,
                                sector=text("sector"))
        return {"kind": "sector", "number": number}
    if text("named"):
        return {"kind": "named", "id": text("named")}
    if text("from") or text("to"):
        first = text("from") or text("to")
        return {"kind": "corners", "from": first, "to": text("to") or first}
    if text("start") is not None or text("end") is not None:
        try:
            start, end = float(text("start")), float(text("end"))
            domain = float(text("domain")) if text("domain") is not None else None
        except (TypeError, ValueError):
            raise section_error("Un rango necesita start y end numéricos.", "invalid_section", 400)
        return {"kind": "range", "start": start, "end": end, "domain": domain}
    return None


def resolve_section(request: dict | None, catalogue: dict, reference: dict, corners: list) -> dict:
    """The section, on the reference axis, with its true name — or a refusal.

    Nothing is repaired: a range backwards, a corner that does not exist or a
    section shorter than its own boundary error comes back as an error with the
    reason, never as a different section that happens to be valid.
    """
    lap_distance = reference["lapDistance"]
    default = request is None
    if default:
        if catalogue["sectors"]:
            request = {"kind": "sector", "number": 1}
        elif catalogue["corners"]:
            first = catalogue["corners"][0]["label"]
            request = {"kind": "corners", "from": first, "to": first}
        else:
            raise section_error("Esta sesión no publica ni sectores situables ni geometría de "
                                "curvas: no hay secciones predefinidas.", "no_sections")

    kind = request["kind"]
    if kind == "sector":
        match = next((s for s in catalogue["sectors"] if s["number"] == request["number"]), None)
        if match is None:
            raise section_error(
                f"La vuelta de referencia no permite situar las líneas de sector "
                f"({reference.get('anchorNote') or 'sin tiempos de sector'}).", "section_unavailable")
        section = {
            "id": match["id"], "kind": "sector", "number": match["number"],
            "label": match["label"], "title": match["label"],
            "start": float(match["start"]), "end": float(match["end"]),
            "timeSource": "timing",
            "source": "líneas oficiales de sector situadas sobre la vuelta de referencia",
        }
    elif kind in ("corners", "named"):
        entry = None
        if kind == "named":
            entry = next((n for n in catalogue["named"] if n["id"] == request["id"]), None)
            if entry is None:
                raise section_error("Esa sección con nombre no existe en este circuito.",
                                    "unknown_section", section=request["id"])
            first, last = entry["from"], entry["to"]
        else:
            first, last = str(request["from"]), str(request["to"])
        labels = [c["label"] for c in catalogue["corners"]]
        for label in (first, last):
            if label not in labels:
                raise section_error(f"La curva {label} no existe en la geometría de este circuito.",
                                    "unknown_corner", corner=label, valid=labels)
        i, j = labels.index(first), labels.index(last)
        if i > j:
            raise section_error(f"La curva inicial (T{first}) va después de la final (T{last}).",
                                "invalid_section", 400)
        # Written the way the telemetry range bar already writes it: T6–T9.
        span = f"T{first}" if i == j else f"T{first}–T{last}"
        section = {
            "id": f"c:{first}-{last}", "kind": "corners", "from": first, "to": last,
            "label": span, "title": f"Sección {span}",
            "start": float(catalogue["corners"][i]["start"]),
            "end": float(catalogue["corners"][j]["end"]),
            "timeSource": "telemetry",
            "source": "ventanas de curva de la geometría publicada, las mismas de la tabla de curvas",
        }
        if entry is not None:
            section.update({
                "id": f"n:{entry['id']}", "kind": "named", "label": entry["name"],
                "title": f"Sección {entry['name']}", "cornerLabel": span,
                "nameSource": entry["source"],
            })
    elif kind == "range":
        domain = request.get("domain") or lap_distance
        start, end = float(request["start"]), float(request["end"])
        if not domain > 0 or not 0 <= start < end or end > domain * 1.0001:
            raise section_error("El rango tiene que ir hacia delante y caer dentro de la vuelta.",
                                "invalid_section", 400,
                                start=start, end=end, domain=domain)
        # Carried as a fraction of the lap it was drawn on, the dominance map's
        # own rule, because the lap it was drawn on is not necessarily this one.
        scale = lap_distance / domain
        # Rounded to the published tenth FIRST, so the title the server writes
        # and the caption the client writes round the same number.
        a = _metre(start * scale)
        b = _metre(min(end * scale, lap_distance))
        low, high = _round_metre(a), _round_metre(b)
        label = f"{low}–{high} m"
        section = {
            "id": f"r:{low}-{high}", "kind": "range", "label": label,
            "title": f"Sección {low} m – {high} m",
            "start": a, "end": b, "timeSource": "telemetry",
            "source": "rango elegido en Telemetría, llevado a la vuelta de referencia "
                      "como fracción de vuelta",
            "requested": {"start": num(start, 1), "end": num(end, 1), "domain": num(domain, 1)},
        }
    else:
        raise section_error("Tipo de sección desconocido.", "invalid_section", 400)

    length = section["end"] - section["start"]
    if length < SECTION_RANKING["min_length_m"]:
        raise section_error(
            f"Una sección de {length:.0f} m es más corta que el mínimo de "
            f"{SECTION_RANKING['min_length_m']:.0f} m: sus bordes se sitúan con más error que eso.",
            "section_too_short", length=num(length, 1))
    inside = [str(c.get("label")) for c in (corners or [])
              if c.get("distance") is not None
              and section["start"] <= float(c["distance"]) <= section["end"]]
    section.update({
        "start": _metre(section["start"]), "end": _metre(section["end"]),
        "length": _metre(length), "cornersInside": inside, "default": default,
    })
    return section


# --------------------------------------------------------------------------- #
# The ranking
# --------------------------------------------------------------------------- #
def _identity(car: dict) -> dict:
    return {"driver": car["driver"], "name": car["name"], "team": car["team"],
            "color": car["color"], "styleIndex": car["styleIndex"], "lap": car["lap"]}


def rank_section(cars: list, reference: dict, section: dict) -> tuple[list, list]:
    """Every car through the section, quickest first, and the ones left out.

    A car is left out — with the reason — rather than ranked on a reading it
    cannot support: a trace that did not run the lap, a section its telemetry
    does not reach, too few samples inside it, or a sampling hole at a boundary
    large enough to move the time by half the resolution.
    """
    rows, excluded = [], []
    limits = SECTION_RANKING
    for car in cars:
        base = _identity(car)
        if car["lapDistance"] < limits["min_lap_coverage"] * reference["lapDistance"]:
            share = 100.0 * car["lapDistance"] / reference["lapDistance"]
            excluded.append({**base, "code": "partial_trace",
                             "reason": f"La traza sólo cubre el {share:.0f} % de la vuelta de referencia"})
            continue
        start = to_car_metres(float(section["start"]), car, reference)
        end = to_car_metres(float(section["end"]), car, reference)
        reading = section_reading({"dist": car["dist"], "t": car["t"], "speed": car["speed"]},
                                  start, end)
        if reading is None:
            excluded.append({**base, "code": "not_covered",
                             "reason": "Su telemetría no cubre la sección"})
            continue
        if reading["samples"] < limits["min_samples"]:
            excluded.append({**base, "code": "sparse",
                             "reason": f"Sólo {reading['samples']} muestras de telemetría dentro de la sección"})
            continue
        error = reading["boundaryErrorS"]
        if error is not None and error > limits["max_boundary_error_s"]:
            excluded.append({**base, "code": "gap_at_boundary",
                             "reason": (f"Hueco de {reading['boundaryGapM']:.0f} m sin muestras en un borde de la "
                                        f"sección: la interpolación podría mover su tiempo {error:.2f} s")})
            continue
        seconds, source = reading["seconds"], "telemetry"
        if section["kind"] == "sector":
            official = car["sectors"][section["number"] - 1]
            if official is None:
                excluded.append({**base, "code": "no_official_sector",
                                 "reason": f"Su vuelta no tiene tiempo oficial de sector {section['number']}"})
                continue
            seconds, source = official, "timing"
        rows.append({
            **base,
            "lapTime": secs_to_str(car["lapSeconds"]),
            "lapSeconds": car["lapSeconds"],
            "compound": car["compound"],
            "seconds": seconds,
            "telemetrySeconds": num(reading["seconds"], 3),
            "timeSource": source,
            "entrySpeed": num(reading["entrySpeed"], 1),
            "minSpeed": num(reading["minSpeed"], 1),
            "exitSpeed": num(reading["exitSpeed"], 1),
            "alignment": alignment(car, reference),
            "onLap": [num(start, 1), num(end, 1)],
        })

    # Sorted at full precision, rounded only for publication.
    rows.sort(key=lambda row: (row["seconds"], row["driver"]))
    best = rows[0]["seconds"] if rows else None
    for index, row in enumerate(rows):
        gap = row["seconds"] - best
        row["rank"] = index + 1
        row["delta"] = num(gap, 3)
        # Indistinguishable from the fastest car with public telemetry.
        row["withinResolution"] = index > 0 and gap < limits["resolution_s"]
        row["seconds"] = num(row["seconds"], 3)
    excluded.sort(key=lambda item: item["driver"])
    return rows, excluded


def map_outline(reference: dict) -> dict | None:
    """The reference lap's shape, thinned for drawing, on the section's axis."""
    x, y, dist = reference["x"], reference["y"], reference["dist"]
    if x is None or y is None:
        return None
    usable = np.flatnonzero(np.isfinite(x) & np.isfinite(y))
    if usable.size < 3:
        return None
    step = max(1, int(np.ceil(usable.size / SECTION_RANKING["map_points"])))
    picked = list(usable[::step])
    if picked[-1] != usable[-1]:
        picked.append(int(usable[-1]))
    return {
        "x": [num(x[i], 1) for i in picked],
        "y": [num(y[i], 1) for i in picked],
        "distance": [num(dist[i], 1) for i in picked],
    }


def section_ranking_payload(cars: list, excluded: list, corners: list, request: dict | None,
                            *, rule: str = "fastest", event_key: str | None = None) -> dict:
    """The whole answer for one section, from cars already read off their laps."""
    if not cars:
        raise section_error("Ningún piloto tiene una vuelta con telemetría utilizable en esta sesión.",
                            "insufficient_telemetry", 404, excluded=excluded)
    reference = choose_reference(cars)
    catalogue = section_catalogue(reference, corners, event_key)
    section = resolve_section(request, catalogue, reference, corners)
    rows, dropped = rank_section(cars, reference, section)
    everyone_out = sorted(list(excluded) + dropped, key=lambda item: item["driver"])
    return {
        "rule": rule,
        "ruleLabel": RULE_LABELS.get(rule, rule),
        "section": section,
        "reference": {
            "driver": reference["driver"], "lap": reference["lap"],
            "lapTime": secs_to_str(reference["lapSeconds"]),
            "lapDistance": num(reference["lapDistance"], 1),
            "anchored": bool(reference["knots"]),
            "anchorNote": reference["anchorNote"],
        },
        "resolution": SECTION_RANKING["resolution_s"],
        "rows": rows,
        "excluded": everyone_out,
        "counts": {"ranked": len(rows), "excluded": len(everyone_out),
                   "drivers": len(rows) + len(everyone_out)},
        "alignment": {
            "anchored": sum(1 for r in rows if r["alignment"] == "anchored"),
            "fraction": sum(1 for r in rows if r["alignment"] == "fraction"),
        },
        "map": map_outline(reference),
        "corners": [{"label": c.get("label"), "number": c.get("number"),
                     "distance": c.get("distance"), "x": c.get("x"), "y": c.get("y")}
                    for c in (corners or [])],
        "catalogue": catalogue,
        "thresholds": dict(SECTION_RANKING),
        "methodology": methodology(section, rule),
    }


def methodology(section: dict, rule: str) -> dict:
    res = SECTION_RANKING["resolution_s"]
    timing = section.get("timeSource") == "timing"
    return {
        "source": ("Telemetría FastF1 de la vuelta de cada piloto: distancia, tiempo, velocidad y "
                   "posición. Para los sectores oficiales, el tiempo de sector del timing oficial."),
        "filtering": (f"Una vuelta por piloto: {RULE_LABELS.get(rule, rule)}. La vuelta rápida es la de "
                      "FastF1 (sólo vueltas marcadas como mejor personal, lo que excluye las borradas); "
                      "la representativa pasa además el filtro canónico de vueltas limpias. Se excluye, "
                      "con el motivo, a quien no tenga vuelta, cuya telemetría no cubra la sección o tenga "
                      "un hueco de muestras en un borde capaz de mover su tiempo."),
        "calculation": (
            "Tiempo de sección = reloj de la vuelta en el borde final menos el reloj en el borde "
            "inicial, interpolado en cada traza igual que el análisis «dónde se gana el tiempo». "
            + ("En un sector oficial se publica directamente el tiempo de sector del timing. "
               if timing else "")
            + "La sección se define en metros de la vuelta de referencia (la más rápida del ranking) y "
            "se lleva a la traza de cada piloto anclándola en la línea de salida, las dos líneas de "
            "sector y la meta; si una vuelta no permite anclar, como fracción de vuelta. Entrada y "
            "salida son la velocidad en cada borde; la mínima, la más baja entre ambos."),
        "assumptions": ("La geometría de curvas es la publicada para el circuito, sobre la vuelta de "
                        "referencia. Todas las vueltas son de esta sesión: no se mezclan sesiones."),
        "limitations": (
            f"Resolución ≈ {res:.1f} s. Validado contra el sector 2 oficial en 12 sesiones: dos pilotos "
            "separados por menos de 0,05 s salen en el orden correcto sólo entre el 43 y el 85 % de las "
            "veces; entre 0,05 y 0,1 s, el 87 %; por encima de 0,1 s, del 95 al 99,7 %. Por eso las "
            "diferencias menores que la resolución se marcan como indistinguibles y no como victorias. "
            "La distancia de la telemetría pública se integra a partir de la velocidad y deriva unos "
            "metros por vuelta; el anclaje en las líneas de sector lo corrige en parte, no del todo."),
    }


__all__ = [
    "SECTION_RANKING", "RULES", "RULE_LABELS", "NAMED_SECTIONS",
    "car_from_lap", "choose_reference", "alignment", "to_car_metres",
    "section_catalogue", "parse_section_request", "resolve_section",
    "rank_section", "map_outline", "section_ranking_payload", "methodology",
]
