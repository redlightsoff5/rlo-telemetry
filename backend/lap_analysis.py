"""Driving, braking and corner metrics over an explicit set of LapRefs.

One service, not four. Every analytical tab in the telemetry workspace needs the
same thing first — these exact laps, resolved once, from sessions loaded once —
and only then diverges into per-metric arithmetic. Splitting that into
``/driving/compare``, ``/braking/compare`` and so on would have loaded the same
three sessions three times over and given three separate chances to resolve a
lap differently.

Lap resolution happens exactly once, inside ``ComparisonService.resolve_and_load``
plus a single ``_resolve_lap`` per series. Nothing below that ever asks a session
for a lap again, which is what makes it structurally impossible for one metric to
quietly analyse the fastest lap while its neighbour analyses the requested one.
"""

from __future__ import annotations

from dataclasses import replace
import time

import numpy as np
import pandas as pd

from comparison import (
    ComparisonRequest,
    ComparisonResult,
    ComparisonService,
    ComparisonValidationError,
    _availability,
    _channel_summary,
    _fundamental_telemetry_error,
    _layout_compatibility,
    _resolve_lap,
)
from core import num, secs_to_str, td_to_seconds
from metrics import (
    CORNER_TABLE,
    DRIVING_STATE,
    LIFT_AND_COAST,
    corner_braking,
    corner_window_metrics,
    corner_windows,
    lap_segments,
    segment_transit_times,
    time_gain_regions,
    derived_accelerations,
    driving_state_bases,
    estimate_lift_and_coast,
    lap_context,
    telemetry_quality,
)


class LapAnalysisService(ComparisonService):
    """The analytical half of a comparison: what the driver did, per series."""

    def analyse(self, request_doc: dict | ComparisonRequest) -> ComparisonResult:
        started = time.perf_counter()
        schedule_hits_before = self.event_resolver.cache_hits
        request_model = (request_doc if isinstance(request_doc, ComparisonRequest)
                         else ComparisonRequest.from_payload(request_doc))

        loaded = self.resolve_and_load(request_model)
        reference_corners = None
        series = []
        excluded = []
        channels = {}

        for position, requested_ref in enumerate(loaded.resolved_laps):
            key = requested_ref.session_ref.load_key
            session = loaded.sessions[key]
            meta = loaded.session_meta[key]
            canonical_ref = replace(
                requested_ref,
                session_ref=replace(requested_ref.session_ref, event_key=meta["eventKey"]),
            )
            # Resolved ONCE, here. Every metric below reads this lap object.
            lap = _resolve_lap(session, canonical_ref)
            lap_number = int(lap.get("LapNumber")) if pd.notna(lap.get("LapNumber")) else None
            if lap_number is None:
                raise ComparisonValidationError(
                    f"La vuelta resuelta de {canonical_ref.driver} no tiene número.",
                    code="lap_number_unavailable", status=422,
                    details=canonical_ref.payload())

            corners = loaded.session_corners.get(key, [])
            if position == 0:
                # Phase 1 semantics: the reference session supplies the geometry
                # every series is read against.
                reference_corners = corners

            colors = loaded.session_colors[key].get(canonical_ref.driver, {})
            entry = {
                "id": (f"{canonical_ref.session_ref.year}:{canonical_ref.session_ref.event_key}:"
                       f"r{canonical_ref.session_ref.round}:{canonical_ref.session_ref.session}:"
                       f"{canonical_ref.driver}:{lap_number}"),
                "driver": canonical_ref.driver,
                "team": lap.get("Team") if isinstance(lap.get("Team"), str) else None,
                "color": colors.get("color"),
                "styleIndex": colors.get("styleIndex", 0),
                "year": canonical_ref.session_ref.year,
                "eventKey": canonical_ref.session_ref.event_key,
                "event": meta.get("event"),
                "round": canonical_ref.session_ref.round,
                "session": canonical_ref.session_ref.session,
                "lap": lap_number,
                "selectionRule": canonical_ref.selection_rule,
                "requestedLapNumber": canonical_ref.lap_number,
                "lapTime": secs_to_str(td_to_seconds(lap.get("LapTime"))),
                "lapSeconds": td_to_seconds(lap.get("LapTime")),
                "lapContext": lap_context(lap),
            }

            try:
                telemetry = self.telemetry_loader(session, lap)
            except Exception as exc:  # noqa: BLE001
                telemetry = None
                reason = f"Telemetry load failed: {exc}"
            else:
                reason = _fundamental_telemetry_error(telemetry)
            if reason:
                if position == 0:
                    raise ComparisonValidationError(
                        "La vuelta de referencia no tiene telemetría fundamental utilizable.",
                        code="reference_telemetry_unavailable", status=422,
                        details={**entry, "reason": reason})
                excluded.append({**entry, "reason": reason})
                continue

            entry["availability"] = _availability(telemetry)
            bases = _driving_state_for(telemetry)
            # Time stays the top-level reading, which is what every existing
            # consumer means by "drivingState"; distance travels beside it.
            entry["drivingState"] = bases["time"] if bases else None
            entry["drivingStateBases"] = bases
            entry["liftCoast"] = _lift_coast_for(telemetry, reference_corners, entry["lapContext"])
            entry["braking"] = _braking_for(telemetry, reference_corners)
            distance = pd.to_numeric(telemetry["Distance"], errors="coerce").to_numpy(dtype=float)
            entry["lapDistance"] = num(float(distance[-1]), 1)
            # One channel bundle per series, reused by the corner table and the
            # segment times below. Built here because the telemetry frame is in
            # hand exactly once, and re-deriving it later would be a second
            # chance to derive it differently.
            try:
                channels[entry["id"]] = _braking_channels(telemetry)
            except Exception:  # noqa: BLE001
                channels[entry["id"]] = None
            series.append(entry)

        if not series:
            raise ComparisonValidationError(
                "Ninguna de las vueltas pedidas tiene telemetría utilizable.",
                code="insufficient_telemetry", status=422, details={"excluded": excluded})

        # The corner table and "where the lap was won" share one geometry.
        # Windows come from the REFERENCE series' corner list and its measured
        # lap distance, so every series is read over the same metres — which is
        # what makes the per-corner deltas subtractable at all.
        reference_distance = float(series[0]["lapDistance"] or 0.0)
        windows = corner_windows(reference_corners or [], reference_distance)
        segments = lap_segments(windows, reference_distance)
        transit_by_series = []
        for item in series:
            bundle = channels.get(item["id"])
            if bundle is None:
                item["corners"] = None
                transit_by_series.append([None] * len(segments))
                continue
            item["corners"] = corner_window_metrics(bundle, windows)
            transit_by_series.append(segment_transit_times(bundle, segments))

        # Delta is measured against the reference series' own window time, and
        # only where BOTH series covered the window. A missing window is left
        # missing rather than counted as no difference.
        reference_rows = series[0].get("corners") or []
        for item in series:
            rows = item.get("corners") or []
            for index, row in enumerate(rows):
                if row is None:
                    continue
                reference_row = reference_rows[index] if index < len(reference_rows) else None
                mine = row.get("windowSeconds")
                theirs = reference_row.get("windowSeconds") if reference_row else None
                row["deltaSeconds"] = (num(float(mine) - float(theirs), 3)
                                       if mine is not None and theirs is not None else None)
        gains = time_gain_regions(segments, transit_by_series,
                                  [item["id"] for item in series])

        compatibility = _layout_compatibility(
            [{"id": item["id"], "eventKey": item["eventKey"], "lapDistance": item["lapDistance"],
              "sessionKey": item["id"],
              "source": {"sessionRef": {
                  "year": item["year"], "eventKey": item["eventKey"],
                  "round": item["round"], "session": item["session"]}}}
             for item in series],
            {item["id"]: reference_corners for item in series})

        duration_ms = (time.perf_counter() - started) * 1000.0
        cache_hits = sum(bool(info.get("cacheHit")) for info in loaded.load_info.values())
        payload = {
            "schemaVersion": "1.0",
            "referenceSeriesId": series[0]["id"],
            "series": series,
            "excluded": excluded,
            "corners": reference_corners or [],
            # Stated, because a corner number means the reference session's
            # corner and nothing else once seasons are mixed.
            "cornerGeometrySource": series[0]["id"],
            # The non-overlapping windows every corner row is measured over, and
            # the gap-free partition the time-gain regions add up. Published so
            # a reader can check which metres a number came from.
            "cornerWindows": windows,
            "segments": segments,
            "timeGain": gains,
            "summary": _technical_summary(series, reference_corners),
            "compatibility": compatibility,
            "comparative": {
                "available": len(series) > 1,
                "seriesCount": len(series),
                "reason": (None if len(series) > 1 else
                           "Una sola vuelta seleccionada: las diferencias necesitan una segunda"),
            },
            "channelAvailability": _channel_summary(
                [{"id": item["id"], "channelAvailability": item["availability"]}
                 for item in series]),
            "thresholds": {"drivingState": dict(DRIVING_STATE),
                           "liftAndCoast": dict(LIFT_AND_COAST),
                           "cornerTable": dict(CORNER_TABLE)},
            "performance": {
                "lapReferencesRequested": len(loaded.resolved_laps),
                "sessionsRequested": len(loaded.unique_session_refs),
                "sessionLoadCalls": len(loaded.unique_session_refs),
                "sessionCacheHits": cache_hits,
                "scheduleCacheHits": self.event_resolver.cache_hits - schedule_hits_before,
                "roundResolution": loaded.resolution_sources,
                "processingMs": num(duration_ms, 1),
            },
            "methodology": {
                "source": "Telemetría FastF1 de cada vuelta exactamente identificada.",
                "cornerTable": (
                    "Cada curva se mide sobre una ventana que no se solapa con la de "
                    "ninguna otra: centrada en la referencia de curva publicada, cortada "
                    "en el punto medio hasta la curva vecina y limitada a 200 m por lado. "
                    "Velocidad de entrada y de salida son la velocidad en el primer y el "
                    "último metro de esa ventana; la mínima es la más baja dentro de ella. "
                    "El inicio de frenada usa la misma detección validada que el análisis "
                    "de frenada. La recuperación de gas es el primer cruce del 20 % que se "
                    "mantiene 15 m; el gas a fondo, el del 99 %. El delta es el tiempo de "
                    "ventana menos el de la misma ventana en la serie de referencia."),
                "timeGain": (
                    "La vuelta se parte en curvas y enlaces que cubren todos los metros "
                    "sin solaparse. En cada tramo gana la serie con menos tiempo, y el "
                    "margen es la diferencia con la segunda. Los tramos consecutivos con "
                    "el mismo ganador se agrupan en una región y sus márgenes se suman, "
                    "para no contar dos veces una misma ganancia."),
                "filtering": ("La vuelta la fija el LapRef: rápida, representativa canónica o "
                              "manual exacta. Ninguna métrica vuelve a elegir vuelta."),
                "calculation": ("Frenada, lift & coast y estados de conducción con los mismos "
                                "umbrales validados del análisis de sesión actual."),
                "assumptions": "La geometría de curvas de la serie de referencia describe todas.",
                "limitations": ("Deceleración y G lateral se derivan de velocidad y trazada: son "
                                "estimaciones comparables entre series, no telemetría del equipo."),
            },
        }
        return ComparisonResult(payload=payload, sessions=list(loaded.sessions.values()))


def _technical_summary(series: list, corners: list) -> dict | None:
    """Three measured comparisons against the reference, or None with one lap.

    Deliberately descriptive. "Frena más tarde en 6 de 10 zonas" is a count of
    measured brake-start positions; it is not a claim that braking later is why
    anybody was quicker, and nothing here is phrased as a cause.
    """
    if len(series) < 2:
        return None
    reference = series[0]
    reference_rows = reference.get("corners") or []

    def top_speed(item):
        bundle = item.get("corners")
        speeds = [row.get("entrySpeed") for row in (bundle or []) if row]
        speeds += [row.get("exitSpeed") for row in (bundle or []) if row]
        clean = [float(v) for v in speeds if v is not None]
        return max(clean) if clean else None

    def mean_min_speed(item):
        clean = [float(row["minSpeed"]) for row in (item.get("corners") or [])
                 if row and row.get("minSpeed") is not None]
        return sum(clean) / len(clean) if clean else None

    entries = []
    reference_top = top_speed(reference)
    reference_min = mean_min_speed(reference)
    for item in series[1:]:
        rows = item.get("corners") or []
        # Only zones where BOTH laps have a detected braking event can be
        # compared at all; the denominator says how many those were.
        comparable = later = 0
        for index, row in enumerate(rows):
            mine = row.get("brakeStart") if row else None
            theirs = (reference_rows[index].get("brakeStart")
                      if index < len(reference_rows) and reference_rows[index] else None)
            if mine is None or theirs is None:
                continue
            comparable += 1
            # brakeStart is metres BEFORE the corner, so smaller is later.
            if float(mine) < float(theirs):
                later += 1
        mine_top, mine_min = top_speed(item), mean_min_speed(item)
        entries.append({
            "seriesId": item["id"],
            "topSpeedDelta": (num(mine_top - reference_top, 1)
                              if mine_top is not None and reference_top is not None else None),
            "meanMinSpeedDelta": (num(mine_min - reference_min, 1)
                                  if mine_min is not None and reference_min is not None else None),
            "brakesLaterIn": later,
            "brakingZonesComparable": comparable,
        })
    return {"referenceSeriesId": reference["id"], "series": entries,
            "cornerCount": len(corners or [])}


def _driving_state_for(telemetry):
    """Both weightings, so the tab can offer the choice without another lap."""
    try:
        return driving_state_bases(telemetry)
    except Exception:  # noqa: BLE001
        return None


def _lift_coast_for(telemetry, corners, context):
    try:
        return estimate_lift_and_coast(telemetry, corners or None, context=context)
    except Exception:  # noqa: BLE001
        return None


def _braking_for(telemetry, corners):
    """Per-corner braking, or an explicit unavailable rather than empty rows."""
    if not corners:
        return {"available": False, "corners": [],
                "reason": "El circuito no publicó geometría de curvas"}
    if not telemetry_quality(telemetry).get("brake"):
        return {"available": False, "corners": [],
                "reason": "El canal de freno no es utilizable en esta vuelta"}
    try:
        rows = corner_braking(_braking_channels(telemetry), corners)
    except Exception as exc:  # noqa: BLE001
        return {"available": False, "corners": [],
                "reason": f"No se pudo calcular la frenada ({type(exc).__name__})"}
    return {"available": True, "reason": None, "corners": rows}


def _braking_channels(telemetry):
    """The channel bundle corner_braking expects, from a merged telemetry frame."""
    dist = pd.to_numeric(telemetry["Distance"], errors="coerce").to_numpy(dtype=float)
    elapsed = telemetry["Time"].dt.total_seconds().to_numpy(dtype=float)
    speed = pd.to_numeric(telemetry["Speed"], errors="coerce").to_numpy(dtype=float)
    brake = pd.to_numeric(telemetry["Brake"], errors="coerce").to_numpy(dtype=float)
    throttle = pd.to_numeric(telemetry["Throttle"], errors="coerce").to_numpy(dtype=float)
    accel = derived_accelerations(telemetry) or {}
    lateral = accel.get("aLat")
    return {
        "dist": dist, "t": elapsed, "speed": speed, "brake": brake, "throttle": throttle,
        "aLat": (np.zeros_like(dist) if lateral is None
                 else np.asarray(lateral, dtype=float)),
    }


__all__ = ["LapAnalysisService"]
