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
    DRIVING_STATE,
    LIFT_AND_COAST,
    corner_braking,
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
            series.append(entry)

        if not series:
            raise ComparisonValidationError(
                "Ninguna de las vueltas pedidas tiene telemetría utilizable.",
                code="insufficient_telemetry", status=422, details={"excluded": excluded})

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
                           "liftAndCoast": dict(LIFT_AND_COAST)},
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
