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

HOW STRAIGHT A PIECE OF TRACK IS — a number, and never a name

A segment between two corner windows is usually a straight. It was tempting to
say so in its name and call the rest something else, and the data says not to:
chord between the ends over metres travelled, measured on EVERY fastest lap of
a session rather than on one, spreads far too wide for one lap to classify
anything.

    Monza, main straight, 692 m      21 laps read 0.821 to 1.000, median 1.000
    Albert Park 5-6, 30 m            20 laps read 0.634 to 1.000, median 0.992
    Spa 15-16, 316 m                 0.940 to 1.000, median 0.998

Which of those lands in the catalogue depends only on who set the quickest lap
that day, so a name built on it would change between two sessions of the same
weekend. The median of the field does not: across the two Spa races a year
apart, every piece moves by at most 0.023 and the real straights by 0.012.

So the name of a piece is its corners and nothing else — "Tramo T3 -> T4",
stable because corner numbers are — and how straight it runs is published as
the measured number beside it. A reader who wants to know whether it is a
straight can read 1.00 and decide; the app does not decide for them on evidence
this thin.
"""

from __future__ import annotations

import math

import numpy as np
import pandas as pd

from comparison import ComparisonValidationError, _sector_bounds
from core import num, secs_to_str, td_to_seconds
from metrics import CORNER_TABLE, corner_windows, lap_segments, section_reading
from track_geometry import corner_source, derived_corners, geometry_status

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
# The segment catalogue — every piece of the circuit this session can rank
# --------------------------------------------------------------------------- #
# The types a segment can have, in the order the selector offers them. Nothing
# outside this module decides what a type is called or which segments exist:
# the catalogue is built here, published whole, and the client filters it.
SEGMENT_TYPES = (
    ("sector", "Sectores"),
    ("corner", "Curvas"),
    ("straight", "Tramos"),
    ("group", "Combinaciones"),
    ("named", "Con nombre"),
    ("range", "Rango de Telemetría"),
)

# What is worth reading in each kind of segment, and what it is called there.
# A straight ENDS where the next corner's window begins, so its last metre is
# the speed carried into the braking zone; calling that "salida" would hide the
# one thing a straight is measured for.
_ENTRY = {"key": "entrySpeed", "label": "Entrada", "unit": "km/h",
          "title": "km/h en el primer metro del tramo"}
_MIN = {"key": "minSpeed", "label": "Mínima", "unit": "km/h",
        "title": "km/h, la más baja dentro del tramo"}
_MAX = {"key": "maxSpeed", "label": "Vmax", "unit": "km/h",
        "title": "km/h, la más alta dentro del tramo"}
_EXIT = {"key": "exitSpeed", "label": "Salida", "unit": "km/h",
         "title": "km/h en el último metro del tramo"}
_BRAKE = {"key": "exitSpeed", "label": "Antes de frenar", "unit": "km/h",
          "title": "km/h en el último metro de la recta, donde empieza la ventana de la curva siguiente"}
_GAIN = {"key": "speedGain", "label": "Ganancia", "unit": "km/h",
         "title": "Vmax menos la velocidad de entrada"}

_MIXED = [_ENTRY, _MIN, _MAX, _EXIT]
METRIC_SETS = {
    "corner": [_ENTRY, _MIN, _EXIT],
    "straight": [_ENTRY, _MAX, _BRAKE, _GAIN],
    "sector": _MIXED, "group": _MIXED, "named": _MIXED, "range": _MIXED,
}
# The one number that says most about this kind of segment, drawn large next to
# the winner. A straight is about how fast it ends; a corner, about how little
# speed was given up in it. A mixed section is about neither, so it gets none.
HIGHLIGHT = {"straight": "maxSpeed", "corner": "minSpeed"}


def _position_track(car: dict):
    """The car's finite (distance, x, y) samples, masked once per lap.

    Every straight in the catalogue is measured against every lap in the field,
    so the mask is built once and kept rather than rebuilt a few hundred times
    over the same forty thousand samples.
    """
    if "_position" not in car:
        x, y, dist = car.get("x"), car.get("y"), car.get("dist")
        if x is None or y is None or dist is None:
            car["_position"] = None
        else:
            ok = np.isfinite(dist) & np.isfinite(x) & np.isfinite(y)
            car["_position"] = (dist[ok], x[ok], y[ok]) if int(ok.sum()) >= 3 else None
    return car["_position"]


def _straightness(car: dict, start: float, end: float):
    """Chord over metres travelled for a piece of ONE lap, or None.

    On its own this is not a measurement of the track — see ``_field_straightness``
    and the module note. It is the per-lap reading that one is the median of.
    """
    track = _position_track(car)
    span = float(end) - float(start)
    if track is None or span <= 0:
        return None
    d, xs, ys = track
    # A published metre is rounded to a tenth, so the last piece of the lap can
    # end a few centimetres past the last sample. That is the rounding, not a
    # piece running off the trace, so the ends are clamped and only a real
    # overrun refuses to measure.
    if float(start) < d[0] - 1.0 or float(end) > d[-1] + 1.0:
        return None
    lo = min(max(float(start), float(d[0])), float(d[-1]))
    hi = min(max(float(end), float(d[0])), float(d[-1]))
    x0, y0 = float(np.interp(lo, d, xs)), float(np.interp(lo, d, ys))
    x1, y1 = float(np.interp(hi, d, xs)), float(np.interp(hi, d, ys))
    # Position arrives in tenths of a metre; distance in metres.
    chord = math.hypot(x1 - x0, y1 - y0) / 10.0
    return min(1.0, chord / span)


def _field_straightness(reference: dict, cars: list | None, start: float, end: float):
    """How straight a piece runs, as ``(median, laps that could say)``.

    Every lap in the field, each read on its own axis through the same anchors
    the ranking uses. One lap is not enough: on Monza's main straight the 21
    fastest laps of the 2026 race read anywhere from 0.821 to 1.000. The median
    of them moves by a hundredth between seasons where a single lap moves by
    six, which is what makes it publishable next to a name.
    """
    values = []
    for car in (cars or [reference]):
        ratio = _straightness(car, to_car_metres(float(start), car, reference),
                              to_car_metres(float(end), car, reference))
        if ratio is not None:
            values.append(ratio)
    return (float(np.median(values)), len(values)) if values else (None, 0)


def _segment(**kw) -> dict:
    """One catalogue entry. Every segment, of every type, is shaped like this.

    Metres AND fraction of lap: the metres are what this session ranks on, the
    fraction is what carries the same piece of track onto another lap.
    """
    lap = float(kw.pop("lap_distance"))
    start, end = float(kw.pop("start")), float(kw.pop("end"))
    entry = {
        "id": kw.pop("id"),
        "type": kw.pop("type"),
        # `name` is what the chart writes; `label` is the short form a dense
        # selector shows once the type has already been chosen.
        "name": kw.pop("name"),
        "label": kw.pop("label"),
        "start": _metre(start), "end": _metre(end), "length": _metre(end - start),
        "startFraction": num(start / lap, 5) if lap > 0 else None,
        "endFraction": num(end / lap, 5) if lap > 0 else None,
        "provenance": kw.pop("provenance"),
        "timeSource": kw.pop("timeSource", "telemetry"),
        # Below the minimum length the boundaries are placed with more error
        # than the reading is worth. It stays in the catalogue — the partition
        # has to cover the lap — but it is not offered as a ranking.
        "rankable": (end - start) >= SECTION_RANKING["min_length_m"],
    }
    entry.update({key: value for key, value in kw.items() if value is not None})
    return entry


def effective_corners(reference: dict, corners: list | None) -> list:
    """The published corner table, or the corners this lap's own path reveals.

    FastF1 has no corner metadata for every circuit it has timing for, and
    without corners there is no partition, no dominance map and — before this —
    a page reporting "0 of 0 segments" as though that were an answer. When the
    table is missing the geometry is read off the reference trace instead, and
    everything downstream is told which of the two it got.
    """
    return list(corners) if corners else derived_corners(reference)


def _corner_name(label: str, derived: bool) -> tuple:
    """``(name, label, id)`` for a corner, official or found in the trace.

    A corner derived from curvature is the Nth bend of THIS lap, not corner N of
    this circuit. It is never given a T-number, because a T-number is a claim
    about the circuit and this is a reading of one lap.
    """
    if derived:
        return f"Curva derivada {label}", f"D{label}", f"corner:d{label}"
    return f"Curva T{label}", f"T{label}", f"corner:{label}"


def segment_catalogue(reference: dict, corners: list, event_key: str | None = None,
                      *, cars: list | None = None) -> dict:
    """Every predefined segment of this circuit, on the reference lap's metres.

    THE canonical catalogue: official sectors, one entry per corner, one per
    piece between corners, and named sections that came with a source. The
    client filters this list; it never builds a segment of its own.

    Corners and straights come out of ONE partition — ``metrics.lap_segments``,
    the same pieces the lap-time breakdown adds up — so they cannot overlap and
    cannot leave a hole between them. A second partition built here would be a
    second chance to disagree with the first.
    """
    lap_distance = float(reference["lapDistance"])
    source = corner_source(corners)
    derived = source == "derived"
    windows = corner_windows(corners or [], lap_distance)
    pieces = lap_segments(windows, lap_distance)
    segments = []

    if reference["knots"]:
        knots = reference["knots"]
        for number in (1, 2, 3):
            segments.append(_segment(
                id=f"sector:{number}", type="sector", name=f"Sector {number}",
                label=f"Sector {number}", number=number,
                start=knots[number - 1], end=knots[number], lap_distance=lap_distance,
                timeSource="timing",
                provenance="líneas oficiales de sector situadas sobre la vuelta de referencia; "
                           "el tiempo publicado es el del timing oficial, no el de la telemetría",
            ))

    # Each piece of the partition paired with the corner window it came from,
    # if any. `lap_segments` emits exactly one corner piece per window, in
    # order, so the pairing is positional and cannot slip. With no corner
    # geometry at all it emits the whole lap as one piece, which is a lap and
    # not a segment, so there is nothing to catalogue.
    paired, cursor = [], 0
    for piece in (pieces if windows else []):
        if piece["kind"] == "corner":
            paired.append((windows[cursor], piece))
            cursor += 1
        else:
            paired.append((None, piece))

    for index, (window, piece) in enumerate(paired):
        start, end = float(piece["start"]), float(piece["end"])
        if window is not None:
            label = str(window["label"])
            name, short, segment_id = _corner_name(label, derived)
            segments.append(_segment(
                id=segment_id, type="corner", name=name, label=short,
                corner=label, number=window["number"], apex=window["distance"],
                derived=derived or None, geometry=source,
                start=start, end=end, lap_distance=lap_distance,
                provenance=("curvatura de la traza de posición de la vuelta de referencia "
                            "(derived_geometry): este circuito no publica tabla de curvas, así que "
                            "la curva es un tramo sostenido de giro encontrado en la propia vuelta, "
                            "no la curva N del trazado"
                            if derived else
                            "ventana de curva de la geometría publicada del circuito: la misma que usan "
                            "la tabla de curvas y el reparto del tiempo por vuelta, cortada a mitad de "
                            "camino con las curvas vecinas para que ninguna cuente metros de otra"),
            ))
            continue
        before = next((str(w["label"]) for w, _ in reversed(paired[:index]) if w is not None), None)
        after = next((str(w["label"]) for w, _ in paired[index + 1:] if w is not None), None)
        mark = "D" if derived else "T"
        head = f"{mark}{before}" if before else "meta"
        tail = f"{mark}{after}" if after else "meta"
        # A piece is named for the corners either side of it and for nothing
        # else, so its name is as stable as their numbers. How straight it runs
        # is a measured number published beside the name, never inside it: see
        # the module note for what happens when one lap is asked to decide.
        ratio, laps = _field_straightness(reference, cars, start, end)
        crosses_line = before is None or after is None
        provenance = (
            f"desde {'la línea de meta' if before is None else 'el final de la ventana de ' + mark + before}"
            f" hasta {'la línea de meta' if after is None else 'el principio de la ventana de ' + mark + after}")
        if ratio is not None:
            provenance += (f"; rectitud (cuerda entre extremos / metros recorridos) {ratio:.3f}, "
                           f"mediana de {laps} vuelta{'s' if laps != 1 else ''}")
        if crosses_line:
            provenance += ("; el tramo de meta se publica en sus dos mitades porque la vuelta empieza "
                           "y acaba en la línea, y ningún tramo puede cruzarla")
        if derived:
            # A tramo between two derived corners inherits their provenance: its
            # ends are only as real as the corners that bound it.
            provenance += ("; sus extremos son curvas deducidas de la traza de la vuelta de "
                           "referencia (derived_geometry), no de la tabla del circuito")
        segments.append(_segment(
            id=f"straight:{before or 'meta'}-{after or 'meta'}", type="straight",
            name=f"Tramo {head} → {tail}", label=f"{head} → {tail}",
            fromCorner=before, toCorner=after, startFinish=crosses_line or None,
            derived=derived or None, geometry=source,
            straightness=num(ratio, 3) if ratio is not None else None,
            straightnessLaps=laps or None,
            start=start, end=end, lap_distance=lap_distance, provenance=provenance,
        ))

    by_label = {str(w["label"]): w for w in windows}
    order = list(by_label)
    for entry in NAMED_SECTIONS.get(str(event_key or "").strip().lower(), []):
        first, last = str(entry.get("from")), str(entry.get("to"))
        if not entry.get("source") or first not in by_label or last not in by_label:
            continue
        i, j = order.index(first), order.index(last)
        if i > j:
            continue
        span = f"T{first}" if i == j else f"T{first}–T{last}"
        segments.append(_segment(
            id=f"named:{entry['id']}", type="named", name=str(entry["name"]),
            label=str(entry["name"]), cornerLabel=span, fromCorner=first, toCorner=last,
            start=float(by_label[first]["start"]), end=float(by_label[last]["end"]),
            lap_distance=lap_distance, nameSource=str(entry["source"]),
            provenance=f"nombre publicado en {entry['source']}, sobre las ventanas de {span}",
        ))

    offered = [s for s in segments if s["rankable"]]
    types = [{"type": key, "label": label,
              "count": sum(1 for s in offered if s["type"] == key)}
             for key, label in SEGMENT_TYPES if any(s["type"] == key for s in offered)]
    if len(windows) > 1:
        types.append({"type": "group", "label": "Combinaciones", "count": None})
    # Sector 1 by default, because it is the one segment every reader already
    # has a number for; failing that a corner, which is a place rather than a
    # piece of tarmac; failing that whatever can be ranked.
    default = next((s["id"] for s in offered if s["type"] == "sector"),
                   next((s["id"] for s in offered if s["type"] == "corner"),
                        next((s["id"] for s in offered), None)))
    return {
        "lapDistance": num(lap_distance, 1),
        # Where the corners came from, so nothing downstream has to guess and
        # nothing can present a derived partition as the published one.
        "geometry": {
            "source": source,
            # What the partition can be trusted for: official, derived at low
            # confidence (ranking and contestedness only), or not at all.
            "status": geometry_status(corners),
            "corners": len(windows),
            "label": {"official": "geometría publicada del circuito",
                      "derived": "curvatura de la vuelta de referencia (derived_geometry)",
                      "none": "sin geometría de curvas"}[source],
        },
        "segments": segments,
        "types": types,
        # The corner windows on their own, because a combination is chosen as a
        # pair of corners rather than picked off the list of segments.
        "corners": [{"label": str(w["label"]), "number": w["number"], "distance": w["distance"],
                     "start": w["start"], "end": w["end"]} for w in windows],
        "default": default,
    }


# Kept under its old name too: `catalogue` is what the payload calls it.
section_catalogue = segment_catalogue


def parse_section_request(args) -> dict | None:
    """What the query string asks for, or None for the default segment."""
    def text(name):
        value = args.get(name)
        return str(value).strip() if value not in (None, "") else None

    if text("segment"):
        return {"type": "segment", "id": text("segment")}
    # A segment can also be addressed by its kind, which is how the older links
    # and the validation scripts write it. Both end up at the same id.
    if text("sector"):
        try:
            number = int(text("sector"))
        except ValueError:
            number = 0
        if number not in (1, 2, 3):
            raise section_error("El sector tiene que ser 1, 2 o 3.", "invalid_section", 400,
                                sector=text("sector"))
        return {"type": "segment", "id": f"sector:{number}"}
    if text("corner"):
        return {"type": "segment", "id": f"corner:{text('corner')}"}
    if text("straight"):
        return {"type": "segment", "id": f"straight:{text('straight')}"}
    if text("named"):
        return {"type": "segment", "id": f"named:{text('named')}"}
    if text("from") or text("to"):
        first = text("from") or text("to")
        return {"type": "group", "from": first, "to": text("to") or first}
    if text("start") is not None or text("end") is not None:
        try:
            start, end = float(text("start")), float(text("end"))
            domain = float(text("domain")) if text("domain") is not None else None
        except (TypeError, ValueError):
            raise section_error("Un rango necesita start y end numéricos.", "invalid_section", 400)
        return {"type": "range", "start": start, "end": end, "domain": domain}
    return None


def _unknown_segment(wanted: str, catalogue: dict, reference: dict) -> ComparisonValidationError:
    """Why a requested id is not in the catalogue, in the reader's language."""
    if wanted.startswith("sector:") and not any(s["type"] == "sector" for s in catalogue["segments"]):
        return section_error(
            f"La vuelta de referencia no permite situar las líneas de sector "
            f"({reference.get('anchorNote') or 'sin tiempos de sector'}).", "section_unavailable")
    if wanted.startswith("corner:"):
        label = wanted.split(":", 1)[1]
        return section_error(f"La curva {label} no existe en la geometría de este circuito.",
                             "unknown_corner", corner=label,
                             valid=[c["label"] for c in catalogue["corners"]])
    return section_error("Ese tramo no existe en este circuito.", "unknown_section",
                         segment=wanted, valid=[s["id"] for s in catalogue["segments"]])


def resolve_section(request: dict | None, catalogue: dict, reference: dict, corners: list) -> dict:
    """The requested segment, with its true name — or a refusal.

    Nothing is repaired: a range backwards, a corner that does not exist or a
    segment shorter than its own boundary error comes back as an error with the
    reason, never as a different segment that happens to be valid.
    """
    lap_distance = reference["lapDistance"]
    default = request is None
    if default:
        if not catalogue["default"]:
            raise section_error("Esta sesión no publica ni sectores situables ni geometría de curvas: "
                                "no hay tramos predefinidos.", "no_sections")
        request = {"type": "segment", "id": catalogue["default"]}

    # One corner is a corner, not a combination of itself: it already has a name
    # and an id, and answering with a second one would make the same tarmac two
    # different segments depending on how it was asked for.
    if request["type"] == "group" and str(request["from"]) == str(request["to"]):
        request = {"type": "segment", "id": f"corner:{request['from']}"}

    kind = request["type"]
    if kind == "segment":
        wanted = str(request["id"])
        entry = next((s for s in catalogue["segments"] if s["id"] == wanted), None)
        if entry is None:
            raise _unknown_segment(wanted, catalogue, reference)
        section = {key: value for key, value in entry.items() if key != "rankable"}
        section["title"] = entry["name"]
    elif kind == "group":
        labels = [c["label"] for c in catalogue["corners"]]
        first, last = str(request["from"]), str(request["to"])
        for label in (first, last):
            if label not in labels:
                raise section_error(f"La curva {label} no existe en la geometría de este circuito.",
                                    "unknown_corner", corner=label, valid=labels)
        i, j = labels.index(first), labels.index(last)
        if i > j:
            raise section_error(f"La curva inicial (T{first}) va después de la final (T{last}).",
                                "invalid_section", 400)
        # Written the way the telemetry range bar already writes it: T6–T9.
        span = f"T{first}–T{last}"
        section = {
            "id": f"group:{first}-{last}", "type": "group", "from": first, "to": last,
            "label": span, "name": f"Sección {span}", "title": f"Sección {span}",
            "start": float(catalogue["corners"][i]["start"]),
            "end": float(catalogue["corners"][j]["end"]),
            "timeSource": "telemetry",
            "provenance": "desde el principio de la ventana de la primera curva hasta el final de la "
                          "de la última, sobre la misma geometría de curvas que el resto del catálogo",
        }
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
        section = {
            "id": f"range:{low}-{high}", "type": "range", "label": f"{low}–{high} m",
            "name": f"Sección {low} m – {high} m", "title": f"Sección {low} m – {high} m",
            "start": a, "end": b, "timeSource": "telemetry",
            "provenance": "rango elegido en Telemetría, llevado a la vuelta de referencia "
                          "como fracción de vuelta",
            "requested": {"start": num(start, 1), "end": num(end, 1), "domain": num(domain, 1)},
        }
    else:
        raise section_error("Tipo de tramo desconocido.", "invalid_section", 400)

    length = float(section["end"]) - float(section["start"])
    if length < SECTION_RANKING["min_length_m"]:
        raise section_error(
            f"Un tramo de {length:.0f} m es más corto que el mínimo de "
            f"{SECTION_RANKING['min_length_m']:.0f} m: sus bordes se sitúan con más error que eso.",
            "section_too_short", length=num(length, 1))
    inside = [str(c.get("label")) for c in (corners or [])
              if c.get("distance") is not None
              and section["start"] <= float(c["distance"]) <= section["end"]]
    section.update({
        "start": _metre(section["start"]), "end": _metre(section["end"]),
        "length": _metre(length), "cornersInside": inside, "default": default,
        # Which speeds this kind of segment is read for, decided here so the
        # chart, the table and the CSV cannot each decide something else.
        "metrics": METRIC_SETS.get(section["type"], _MIXED),
        "highlight": HIGHLIGHT.get(section["type"]),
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
        if section.get("type") == "sector":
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
            "maxSpeed": num(reading["maxSpeed"], 1),
            # What a straight is really about: how much speed was gained across
            # it, and — since a straight ends where the next corner's window
            # begins — the speed carried into the braking zone is its exit.
            "speedGain": (num(reading["maxSpeed"] - reading["entrySpeed"], 1)
                          if reading["maxSpeed"] is not None and reading["entrySpeed"] is not None
                          else None),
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
    corners = effective_corners(reference, corners)
    catalogue = segment_catalogue(reference, corners, event_key, cars=cars)
    section = resolve_section(request, catalogue, reference, corners)
    if section["type"] == "range":
        # A hand-drawn range is not in the catalogue — it is drawn in Telemetría
        # — so the selector only learns about that type when one is on screen.
        catalogue = {**catalogue, "types": [*catalogue["types"],
                                            {"type": "range", "label": "Rango de Telemetría",
                                             "count": 1}]}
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
        # Said out loud at the top level too: a caller that only reads the
        # summary still has to know whether these corners are the circuit's or
        # this lap's.
        "segmentGeometry": catalogue["geometry"],
        "thresholds": dict(SECTION_RANKING),
        "methodology": methodology(section, rule, catalogue["geometry"]),
    }


DERIVED_GEOMETRY_NOTE = 'GEOMETRÍA DERIVADA (derived_geometry): FastF1 no publica tabla de curvas para este circuito, así que curvas y tramos se han deducido de la curvatura de la vuelta de referencia. «Curva derivada N» es el N-ésimo giro de esa vuelta, no la curva N del trazado, y sus límites no coinciden con los de una tabla oficial. '


def methodology(section: dict, rule: str, geometry: dict | None = None) -> dict:
    res = SECTION_RANKING["resolution_s"]
    derived = (geometry or {}).get("source") == "derived"
    timing = section.get("timeSource") == "timing"
    kind = section.get("type")
    reads = {
        "corner": "Se publican la velocidad de entrada, la mínima dentro de la curva y la de salida.",
        "straight": ("Se publican la velocidad de entrada, la máxima del tramo, la del último metro "
                     "—que es la que se lleva a la zona de frenada de la curva siguiente, porque el "
                     "tramo acaba donde empieza su ventana— y la ganancia (máxima menos entrada). "
                     "No se publica una aceleración media: repartir la ganancia sobre el tramo daría "
                     "un número más preciso de lo que la señal permite."),
    }.get(kind, "Se publican la velocidad de entrada, la mínima, la máxima y la de salida.")
    return {
        "source": ("Telemetría FastF1 de la vuelta de cada piloto: distancia, tiempo, velocidad y "
                   "posición. Para los sectores oficiales, el tiempo de sector del timing oficial."),
        "filtering": (f"Una vuelta por piloto: {RULE_LABELS.get(rule, rule)}. La vuelta rápida es la de "
                      "FastF1 (sólo vueltas marcadas como mejor personal, lo que excluye las borradas); "
                      "la representativa pasa además el filtro canónico de vueltas limpias. Se excluye, "
                      "con el motivo, a quien no tenga vuelta, cuya telemetría no cubra el tramo o tenga "
                      "un hueco de muestras en un borde capaz de mover su tiempo."),
        "calculation": (
            "Tiempo del tramo = reloj de la vuelta en el borde final menos el reloj en el borde "
            "inicial, interpolado en cada traza igual que el análisis «dónde se gana el tiempo». "
            + ("En un sector oficial se publica directamente el tiempo de sector del timing. "
               if timing else "")
            + "El tramo se define en metros de la vuelta de referencia (la más rápida del ranking) y "
            "se lleva a la traza de cada piloto anclándolo en la línea de salida, las dos líneas de "
            "sector y la meta; si una vuelta no permite anclar, como fracción de vuelta. " + reads),
        "assumptions": (
            (DERIVED_GEOMETRY_NOTE if derived else "")
            + "El catálogo de tramos es uno solo y sale de la geometría del circuito: cada "
            "curva es su ventana de análisis (centrada en la curva y cortada a mitad de camino con "
            "las vecinas, sin solaparse), y cada tramo es lo que queda entre dos ventanas, de modo "
            "que curvas y tramos cubren la vuelta entera sin huecos ni repeticiones. Un tramo se "
            "nombra por las curvas que tiene a cada lado y por nada más; lo recto que sea se "
            "publica como número (rectitud = cuerda entre sus extremos dividida por los metros "
            "recorridos, mediana de todas las vueltas del ranking) y no como parte del nombre: en "
            "una sola vuelta esa medida varía tanto que la recta principal de Monza da entre 0,82 "
            "y 1,00 según de quién sea la vuelta. El tramo de meta se publica en sus dos mitades, "
            "cortadas por la línea, porque una vuelta empieza y acaba en ella. Los sectores "
            "oficiales se superponen a esa partición a propósito: son otra forma de mirar la misma "
            "vuelta. Todas las vueltas son de esta sesión: no se mezclan sesiones."),
        "limitations": (
            f"Resolución ≈ {res:.1f} s. Validado contra el sector 2 oficial en 12 sesiones: dos pilotos "
            "separados por menos de 0,05 s salen en el orden correcto sólo entre el 43 y el 85 % de las "
            "veces; entre 0,05 y 0,1 s, el 87 %; por encima de 0,1 s, del 95 al 99,7 %. Por eso las "
            "diferencias menores que la resolución se marcan como indistinguibles y no como victorias. "
            "Un tramo corto se decide por diferencias más pequeñas que uno largo, así que en curvas "
            "sueltas es normal que media parrilla quede dentro de la resolución. La distancia de la "
            "telemetría pública se integra a partir de la velocidad y deriva unos metros por vuelta; "
            "el anclaje en las líneas de sector lo corrige en parte, no del todo."),
    }



__all__ = [
    "SECTION_RANKING", "RULES", "RULE_LABELS", "NAMED_SECTIONS",
    "SEGMENT_TYPES", "METRIC_SETS", "HIGHLIGHT",
    "car_from_lap", "choose_reference", "alignment", "to_car_metres",
    "segment_catalogue", "section_catalogue", "effective_corners", "parse_section_request",
    "resolve_section", "rank_section", "map_outline", "section_ranking_payload",
    "methodology",
]
