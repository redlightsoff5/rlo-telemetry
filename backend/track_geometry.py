"""Where the corners are, when nobody will tell us.

The whole segment catalogue is built on one input: the distance around the lap
at which each corner sits. Normally FastF1 publishes it. For a circuit it has
no metadata for, it does not — and the app then had no corners, no partition,
and a dominance map of nothing at all.

The lap itself knows where the corners are. This module reads them off the
reference car's own position trace: resample the path at a fixed step, take the
heading, differentiate it into curvature, smooth it, and call the sustained
bends corners. The output is deliberately the SAME shape FastF1's corner table
has — a distance, a label and a point — so everything downstream (the windows,
the partition, the ranking, the map) is the code that already exists and not a
second version of it.

What it must never do is pretend. A corner found this way is not corner 7 of
this circuit: it is the seventh bend of this lap. It is labelled and published
as derived, and the provenance says so all the way to the CSV.

THRESHOLDS, MEASURED — blind, against the tables we do have

Public position data arrives in tenths of a metre with tens of centimetres of
noise. Over a 5 m step that is ~0.02 rad of heading noise and ~0.004 rad/m of
curvature noise, which is the curvature of a genuine 250 m-radius corner: at
that step the method cannot tell a fast corner from a noisy straight. A 10 m
step with a 30 m smoothing window puts the noise about twenty times below the
0.008 rad/m a corner has to reach, at the cost of placing an apex to a few tens
of metres. The windows this feeds are +-200 m, so that cost does not reach the
partition.

The rest was swept against twelve cached circuits whose published corner table
was hidden and then compared back — 179 official corners in all:

    recovered            154 of 179 apexes matched within 120 m   (86 %)
    false corners        1 of 144 derived
    apex error           median 12 m, p90 57 m
    partition            tiles the lap on 12 of 12

Bahrain and Albert Park come back complete; Silverstone gives 13 of 18 because
Maggotts-Becketts-Chapel reads as one long bend, which is what it is. The
detector is deliberately shy: a missed corner costs resolution, an invented one
would put a corner on the map that the circuit does not have.

The limit worth knowing: on a synthetic lap it tolerates up to about 0.10 m of
per-sample position scatter and returns exactly the bends that are there; at
0.20 m the straights start sprouting corners. Real traces sit inside that, which
is why the blind test found one false corner in 144 — but a session whose
position data is worse than that is a session this cannot read.

WHAT A DERIVED PARTITION CAN BE TRUSTED TO ANSWER — measured on the answers

A plausible map shape is not the same as the same analysis. On 16 sessions
with a published table, the ranking and the dominance map were run twice —
official geometry, then the table hidden and the geometry derived — and the
ANSWERS compared metre by metre along the lap:

    winner, where both geometries call one     96-100 % the same driver
    full-field status (won/tie/unmeasured)      90-100 %
    full-field contestedness                    correlation 0.77 (median)
    who dominates the lap, two drivers          changes in 2 of 16 sessions
    who dominates the lap, three drivers        changes in 4 of 16 sessions
    one driver's share of the lap               swings by up to 34-37 points

The per-segment measurements hold; the headline built from summing them does
not, because merging two published corners into one derived bend moves whole
segments between "won" and "tie". Worse for a gate: nothing measurable without
the table predicts WHICH sessions it happens in — agreement correlates with the
stability of the derivation across the field's laps at |r| < 0.25, and with
corner density and coverage no better. A tier that called some derived sessions
"good" would be a label the evidence cannot award.

So there are three states and no fourth: `official`, `derived_low_confidence`
and `unavailable`. A derived partition is served where the answer survives —
the segment ranking and the full-field contestedness map — and refused for the
driver-dominance map, where it does not.
"""

from __future__ import annotations

import numpy as np

from core import num

GEOMETRY = {
    # Path resampled at this step before the heading is taken. Small enough to
    # follow a hairpin, large enough that position noise does not dominate the
    # heading.
    "step_m": 10.0,
    # Curvature smoothed over this many metres. Three samples at the step above:
    # 50 m smoothed harder and found 8 % fewer corners, 20 m let the noise back
    # in.
    "smooth_m": 30.0,
    # A bend is a corner from here up: 0.008 rad/m is a 125 m radius. Lowering
    # it to 0.007 gained nothing; raising it to 0.010 lost 11 points of recall.
    "min_curvature": 0.008,
    # A bend is still the same corner until the curvature drops below this, so
    # that a double apex is one corner rather than two.
    "release_curvature": 0.006,
    # Bends closer than this are one corner: the gap is a straightening between
    # two apexes, not a piece of track anybody drives down. At 60 m whole
    # complexes collapsed into one corner and recall fell to 71 %.
    "merge_gap_m": 25.0,
    # Below this a bend is a wobble in the position trace.
    "min_corner_m": 20.0,
    # A lap needs at least this many samples with position before any of it
    # can be believed.
    "min_samples": 200,
}


def _resampled_path(dist, x, y, step: float):
    """The lap as a path sampled every ``step`` metres, in metres.

    ``None`` for any channel is the normal way a lap says it has no position
    data, so it is answered rather than crashed on.
    """
    if dist is None or x is None or y is None:
        return None
    ok = np.isfinite(dist) & np.isfinite(x) & np.isfinite(y)
    if int(ok.sum()) < GEOMETRY["min_samples"]:
        return None
    d, xs, ys = np.asarray(dist)[ok], np.asarray(x)[ok], np.asarray(y)[ok]
    order = np.argsort(d)
    d, xs, ys = d[order], xs[order], ys[order]
    # Distance must be strictly increasing for interpolation to mean anything.
    keep = np.concatenate([[True], np.diff(d) > 1e-6])
    d, xs, ys = d[keep], xs[keep], ys[keep]
    if d[-1] - d[0] < 10 * step:
        return None
    grid = np.arange(float(d[0]), float(d[-1]), float(step))
    # Position arrives in tenths of a metre.
    return grid, np.interp(grid, d, xs) / 10.0, np.interp(grid, d, ys) / 10.0


def curvature(dist, x, y, *, step: float | None = None, smooth: float | None = None):
    """``(distance, |curvature|)`` along the lap, in metres and rad/m.

    Curvature is the rate the heading turns with distance, which is 1/radius.
    It is taken on the resampled path and then smoothed, because the quantity
    is a second difference of a noisy signal and the raw version is unusable.
    """
    step = float(step or GEOMETRY["step_m"])
    smooth = float(smooth or GEOMETRY["smooth_m"])
    resampled = _resampled_path(dist, x, y, step)
    if resampled is None:
        return None, None
    grid, xs, ys = resampled
    heading = np.unwrap(np.arctan2(np.diff(ys), np.diff(xs)))
    kappa = np.abs(np.diff(heading)) / step
    centres = grid[1:-1]
    window = max(1, int(round(smooth / step)))
    if window > 1 and kappa.size > window:
        # Wrapped, because a corner can sit across the start line.
        padded = np.concatenate([kappa[-window:], kappa, kappa[:window]])
        kernel = np.ones(window) / window
        smoothed = np.convolve(padded, kernel, mode="same")[window:window + kappa.size]
    else:
        smoothed = kappa
    return centres, smoothed


def _runs(centres, kappa, enter: float, release: float):
    """Contiguous stretches above ``enter``, held open down to ``release``."""
    runs, start, inside = [], None, False
    for i, value in enumerate(kappa):
        if not inside and value >= enter:
            inside, start = True, i
        elif inside and value < release:
            runs.append((start, i - 1))
            inside = False
    if inside:
        runs.append((start, len(kappa) - 1))
    return [(float(centres[a]), float(centres[b]), a, b) for a, b in runs if b >= a]


def derived_corners(reference: dict, *, settings: dict | None = None) -> list:
    """Corner-like regions of the reference lap, as a FastF1-shaped corner list.

    Returns ``[]`` when the lap has no usable position trace. Each entry carries
    ``derived: True`` so nothing downstream can mistake it for the published
    corner table, and its label is an index into THIS lap rather than a corner
    number of this circuit.
    """
    cfg = {**GEOMETRY, **(settings or {})}
    centres, kappa = curvature(reference.get("dist"), reference.get("x"), reference.get("y"),
                               step=cfg["step_m"], smooth=cfg["smooth_m"])
    if centres is None or not len(centres):
        return []
    runs = _runs(centres, kappa, cfg["min_curvature"], cfg["release_curvature"])
    if not runs:
        return []

    # Two apexes with a short straightening between them are one corner, the
    # same way the published tables treat a double apex.
    merged = [list(runs[0])]
    for run in runs[1:]:
        if run[0] - merged[-1][1] <= cfg["merge_gap_m"]:
            merged[-1][1] = run[1]
            merged[-1][3] = run[3]
        else:
            merged.append(list(run))
    lap = float(reference.get("lapDistance") or centres[-1])
    # A bend across the start line is one corner seen twice; the lap has to
    # start somewhere, and the pieces at both ends stay separate because a
    # segment cannot cross the line either.
    out = []
    for start, end, a, b in merged:
        if end - start < cfg["min_corner_m"]:
            continue
        span = kappa[a:b + 1]
        apex_index = a + int(np.argmax(span)) if span.size else a
        apex = float(centres[apex_index])
        if not 0.0 <= apex <= lap:
            continue
        out.append({"distance": num(apex, 1), "start": num(start, 1), "end": num(end, 1),
                    "peak": num(float(kappa[apex_index]), 5)})
    out.sort(key=lambda item: item["distance"])
    corners = []
    for index, item in enumerate(out, start=1):
        x, y = _point_at(reference, item["distance"])
        corners.append({
            "number": index,
            "label": str(index),
            "distance": item["distance"],
            "x": x, "y": y,
            "derived": True,
            "curvature": item["peak"],
            "radius": num(1.0 / item["peak"], 0) if item["peak"] else None,
        })
    return corners


def _point_at(reference: dict, metre: float):
    """Where a metre of the lap is on the map, for drawing the corner."""
    dist, x, y = reference.get("dist"), reference.get("x"), reference.get("y")
    if dist is None or x is None or y is None:
        return None, None
    ok = np.isfinite(dist) & np.isfinite(x) & np.isfinite(y)
    if not ok.any():
        return None, None
    d, xs, ys = np.asarray(dist)[ok], np.asarray(x)[ok], np.asarray(y)[ok]
    return num(float(np.interp(metre, d, xs)), 1), num(float(np.interp(metre, d, ys)), 1)


def corner_source(corners: list) -> str:
    """``official``, ``derived`` or ``none`` for a corner list."""
    if not corners:
        return "none"
    return "derived" if any(c.get("derived") for c in corners) else "official"


# What each source can be used for. Measured, see the module note.
GEOMETRY_STATUS = {
    "official": "official",
    "derived": "derived_low_confidence",
    "none": "unavailable",
}


def geometry_status(corners: list) -> str:
    """``official``, ``derived_low_confidence`` or ``unavailable``.

    There is no ``derived_good``: nothing that can be measured without the
    published table predicts whether a derived partition will reach the same
    dominance conclusion, so no derived partition can be told it is good.
    """
    return GEOMETRY_STATUS[corner_source(corners)]


__all__ = ["GEOMETRY", "GEOMETRY_STATUS", "curvature", "derived_corners",
           "corner_source", "geometry_status"]
