"""Canonical multi-session telemetry comparison.

This module generalises the current v2 telemetry calculations without routing
through the legacy ``?extra=`` endpoints. Session and lap identities are
explicit, the first series is always the reference, and the existing canonical
distance resampling and mini-sector dominance functions remain the source of
the mathematics.
"""

from __future__ import annotations

from collections import OrderedDict
from dataclasses import dataclass, replace
import hashlib
import json
import re
import time
import unicodedata
from typing import Callable

import fastf1
import numpy as np
import pandas as pd

from core import (
    SESSION_ES,
    SESSION_LABELS,
    driver_colors,
    event_meta,
    load_session,
    num,
    secs_to_str,
    session_is_provisional,
    session_kind,
    td_to_seconds,
)
from metrics import (
    DRIVING_STATE,
    clean_laps,
    derived_accelerations,
    lap_context,
    lap_frame,
    race_context,
    adaptive_mini_sector_count as _canonical_mini_sector_count,
    mini_sector_dominance,
    resample_by_distance,
    telemetry_quality,
)


MAX_COMPARISON_SERIES = 22
COMPARISON_GRID_POINTS = 600
LAYOUT_WARNING_DISTANCE_RATIO = 0.005
LAYOUT_REJECT_DISTANCE_RATIO = 0.05
VALID_SELECTION_RULES = {"fastest", "representative", "manual"}
SESSION_ALIASES = {
    "PRACTICE 1": "FP1", "PRACTICE 2": "FP2", "PRACTICE 3": "FP3",
    "QUALIFYING": "Q", "SPRINT QUALIFYING": "SQ", "SPRINT SHOOTOUT": "SQ",
    "SPRINT": "S", "RACE": "R",
}
VALID_SESSION_CODES = {"FP1", "FP2", "FP3", "Q", "SQ", "S", "R"}


class ComparisonValidationError(ValueError):
    """A client-correctable comparison request or compatibility error."""

    def __init__(self, message: str, *, code: str, status: int = 422, details=None):
        super().__init__(message)
        self.message = message
        self.code = code
        self.status = status
        self.details = details or {}

    def payload(self) -> dict:
        return {"error": self.message, "code": self.code, "details": self.details}


def canonical_event_key(value: str) -> str:
    """Stable lowercase event key, normally derived from circuit location."""
    if not isinstance(value, str) or not value.strip():
        raise ComparisonValidationError(
            "Cada sesión necesita un eventKey.", code="missing_event_key", status=400)
    ascii_value = unicodedata.normalize("NFKD", value).encode("ascii", "ignore").decode("ascii")
    return re.sub(r"[^a-z0-9]+", "-", ascii_value.lower()).strip("-")


def canonical_session_code(value: str) -> str:
    code = str(value or "").strip().upper()
    code = SESSION_ALIASES.get(code, code)
    if code not in VALID_SESSION_CODES:
        raise ComparisonValidationError(
            f"Sesión no válida: {value!r}.", code="invalid_session", status=400,
            details={"valid": sorted(VALID_SESSION_CODES)},
        )
    return code


def _positive_int(value, field: str, *, required: bool) -> int | None:
    if value in (None, "") and not required:
        return None
    try:
        parsed = int(value)
    except (TypeError, ValueError):
        raise ComparisonValidationError(
            f"{field} debe ser un entero positivo.", code=f"invalid_{field}", status=400) from None
    try:
        numeric = float(value)
    except (TypeError, ValueError):
        numeric = float("nan")
    if isinstance(value, bool) or not np.isfinite(numeric) or numeric != parsed:
        raise ComparisonValidationError(
            f"{field} debe ser un entero positivo.", code=f"invalid_{field}", status=400)
    if parsed <= 0:
        raise ComparisonValidationError(
            f"{field} debe ser un entero positivo.", code=f"invalid_{field}", status=400)
    return parsed


@dataclass(frozen=True)
class SessionRef:
    year: int
    event_key: str
    round: int | None
    session: str

    @classmethod
    def from_payload(cls, raw: dict) -> "SessionRef":
        if not isinstance(raw, dict):
            raise ComparisonValidationError(
                "La identidad de sesión debe ser un objeto.", code="invalid_session_ref", status=400)
        return cls(
            year=_positive_int(raw.get("year"), "year", required=True),
            event_key=canonical_event_key(raw.get("eventKey")),
            round=_positive_int(raw.get("round"), "round", required=False),
            session=canonical_session_code(raw.get("session")),
        )

    @property
    def load_key(self) -> tuple[int, int, str]:
        if self.round is None:
            raise RuntimeError("SessionRef must be resolved before loading")
        return self.year, self.round, self.session

    def payload(self) -> dict:
        return {
            "year": self.year,
            "eventKey": self.event_key,
            "round": self.round,
            "session": self.session,
        }


@dataclass(frozen=True)
class LapRef:
    session_ref: SessionRef
    driver: str
    lap_number: int | None
    selection_rule: str

    @classmethod
    def from_payload(cls, raw: dict) -> "LapRef":
        if not isinstance(raw, dict):
            raise ComparisonValidationError(
                "Cada vuelta debe ser un objeto.", code="invalid_lap_ref", status=400)
        nested = raw.get("sessionRef")
        session_raw = nested if isinstance(nested, dict) else raw
        driver = str(raw.get("driver") or "").strip().upper()
        if not driver:
            raise ComparisonValidationError(
                "Cada vuelta necesita un piloto.", code="missing_driver", status=400)
        rule = str(raw.get("selectionRule") or "fastest").strip().lower()
        if rule not in VALID_SELECTION_RULES:
            raise ComparisonValidationError(
                f"Regla de vuelta no válida: {rule!r}.", code="invalid_selection_rule", status=400,
                details={"valid": sorted(VALID_SELECTION_RULES)},
            )
        lap_number = _positive_int(raw.get("lapNumber"), "lapNumber", required=rule == "manual")
        if rule != "manual" and lap_number is not None:
            raise ComparisonValidationError(
                "lapNumber solo se admite con selectionRule=manual.",
                code="unexpected_lap_number", status=400,
            )
        return cls(SessionRef.from_payload(session_raw), driver, lap_number, rule)

    def payload(self) -> dict:
        return {
            **self.session_ref.payload(),
            "driver": self.driver,
            "lapNumber": self.lap_number,
            "selectionRule": self.selection_rule,
        }


@dataclass(frozen=True)
class ComparisonRequest:
    reference: LapRef
    comparisons: tuple[LapRef, ...]

    @classmethod
    def from_payload(cls, raw: dict) -> "ComparisonRequest":
        if not isinstance(raw, dict):
            raise ComparisonValidationError(
                "El cuerpo debe ser un objeto JSON.", code="invalid_request", status=400)
        if "reference" not in raw:
            raise ComparisonValidationError(
                "Falta la vuelta de referencia.", code="missing_reference", status=400)
        # A single lap is a complete analysis: speed, channels, map, playback and
        # corners all mean something on their own. Only the comparative
        # quantities need a second lap, and those are omitted rather than faked.
        comparisons = raw.get("comparisons", [])
        if comparisons is None:
            comparisons = []
        if not isinstance(comparisons, list):
            raise ComparisonValidationError(
                "comparisons debe ser una lista.",
                code="invalid_comparisons", status=400,
            )
        parsed = cls(
            reference=LapRef.from_payload(raw["reference"]),
            comparisons=tuple(LapRef.from_payload(item) for item in comparisons),
        )
        if 1 + len(parsed.comparisons) > MAX_COMPARISON_SERIES:
            raise ComparisonValidationError(
                f"Se admiten hasta {MAX_COMPARISON_SERIES} vueltas por comparación.",
                code="too_many_series", status=400,
            )
        return parsed

    @property
    def laps(self) -> tuple[LapRef, ...]:
        return (self.reference, *self.comparisons)

    def payload(self) -> dict:
        return {
            "reference": self.reference.payload(),
            "comparisons": [item.payload() for item in self.comparisons],
        }


def comparison_cache_key(request_doc: dict | ComparisonRequest) -> str:
    """Collision-safe payload-cache identity including season and session."""
    parsed = request_doc if isinstance(request_doc, ComparisonRequest) else ComparisonRequest.from_payload(request_doc)
    canonical = json.dumps(parsed.payload(), sort_keys=True, separators=(",", ":"))
    digest = hashlib.sha256(canonical.encode("utf-8")).hexdigest()
    return f"telemetry-compare:v1:{digest}"


def _record_value(record, key):
    try:
        return record.get(key)
    except Exception:  # noqa: BLE001
        return None


def _event_aliases(record) -> set[str]:
    aliases = set()
    for field in ("Location", "EventName", "OfficialEventName"):
        value = _record_value(record, field)
        if isinstance(value, str) and value.strip():
            aliases.add(canonical_event_key(value))
    return aliases


def _canonical_key_from_event(record) -> str:
    location = _record_value(record, "Location")
    if isinstance(location, str) and location.strip():
        return canonical_event_key(location)
    event_name = _record_value(record, "EventName")
    if isinstance(event_name, str) and event_name.strip():
        return canonical_event_key(event_name)
    raise ComparisonValidationError(
        "FastF1 no devolvió información suficiente para identificar el circuito.",
        code="missing_circuit_identity", status=422,
    )


class EventResolver:
    """Resolve a stable location key to the actual round in each season."""

    def __init__(self, schedule_loader: Callable | None = None):
        self.schedule_loader = schedule_loader or (
            lambda year: fastf1.get_event_schedule(year, include_testing=False))
        self._schedules: dict[int, pd.DataFrame] = {}
        self.cache_hits = 0

    def _schedule(self, year: int) -> pd.DataFrame:
        if year in self._schedules:
            self.cache_hits += 1
            return self._schedules[year]
        schedule = self.schedule_loader(year)
        self._schedules[year] = schedule
        return schedule

    def resolve_round(self, ref: SessionRef) -> tuple[SessionRef, str]:
        if ref.round is not None:
            return ref, "provided"
        schedule = self._schedule(ref.year)
        matches = []
        for _, event in schedule.iterrows():
            if ref.event_key in _event_aliases(event):
                round_number = _record_value(event, "RoundNumber")
                if pd.notna(round_number) and int(round_number) > 0:
                    matches.append(int(round_number))
        if not matches:
            raise ComparisonValidationError(
                f"No se encontró el evento {ref.event_key!r} en {ref.year}.",
                code="event_not_found", status=422,
                details={"year": ref.year, "eventKey": ref.event_key},
            )
        if len(set(matches)) != 1:
            raise ComparisonValidationError(
                f"El eventKey {ref.event_key!r} no identifica un único evento en {ref.year}.",
                code="ambiguous_event_key", status=422,
                details={"year": ref.year, "eventKey": ref.event_key, "rounds": sorted(set(matches))},
            )
        return replace(ref, round=matches[0]), "eventKey"


@dataclass
class LoadedSeries:
    """Resolved laps plus the sessions they came from, loaded once each."""
    resolved_laps: list
    resolution_sources: list
    unique_session_refs: object
    sessions: dict
    load_info: dict
    session_meta: dict
    session_corners: dict
    session_colors: dict


@dataclass
class ComparisonResult:
    payload: dict
    sessions: list[object]

    @property
    def provisional(self) -> bool:
        return any(session_is_provisional(session) for session in self.sessions)


def _default_session_loader(year: int, round_number: int, session_code: str):
    return load_session(
        year, round_number, session_code,
        laps=True, telemetry=True, return_info=True,
    )


def _default_telemetry_loader(_session, lap):
    return lap.get_telemetry()


def _corners(session) -> list[dict]:
    try:
        circuit = session.get_circuit_info()
        frame = circuit.corners
    except Exception:  # noqa: BLE001
        return []
    out = []
    try:
        for _, corner in frame.iterrows():
            number = int(corner["Number"])
            letter = corner.get("Letter") or ""
            out.append({
                "number": number,
                "label": f"{number}{letter}",
                "distance": num(corner.get("Distance"), 1),
                "x": num(corner.get("X"), 1),
                "y": num(corner.get("Y"), 1),
            })
    except Exception:  # noqa: BLE001
        return []
    return out


def _sector_bounds(lap, telemetry: pd.DataFrame, lap_distance: float) -> list[dict]:
    """Sector positions from the explicit reference lap, on its own trace."""
    try:
        s1 = lap.get("Sector1Time")
        s2 = lap.get("Sector2Time")
        if pd.isna(s1) or pd.isna(s2):
            return []
        elapsed = telemetry["Time"].dt.total_seconds().to_numpy(dtype=float)
        distance = telemetry["Distance"].to_numpy(dtype=float)
        start = elapsed[0]
        return [
            {"label": "S1", "distance": num(np.interp(start + s1.total_seconds(), elapsed, distance), 1)},
            {"label": "S2", "distance": num(np.interp(start + (s1 + s2).total_seconds(), elapsed, distance), 1)},
            {"label": "S3", "distance": num(lap_distance, 1)},
        ]
    except Exception:  # noqa: BLE001
        return []


def adaptive_mini_sector_count(lap_distance: float) -> int:
    """Current v2 rule: approximately 150–200 metres per mini-sector."""
    return _canonical_mini_sector_count(lap_distance)


def _driver_details(session, driver: str, lap) -> dict:
    name = None
    team = lap.get("Team") if isinstance(lap.get("Team"), str) else None
    try:
        results = session.results
        match = results[results["Abbreviation"].astype(str).str.upper() == driver]
        if not match.empty:
            row = match.iloc[0]
            name = row.get("FullName")
            if not isinstance(name, str) or not name.strip():
                name = f"{row.get('FirstName', '')} {row.get('LastName', '')}".strip()
            if not team:
                team = row.get("TeamName")
    except Exception:  # noqa: BLE001
        pass
    return {"abbreviation": driver, "name": name or driver, "team": team}


def _source_laps(session, driver: str):
    laps = session.laps
    try:
        return laps.pick_drivers(driver)
    except Exception:  # noqa: BLE001
        if laps is None or laps.empty or "Driver" not in laps:
            return pd.DataFrame()
        return laps[laps["Driver"].astype(str).str.upper() == driver]


def _fastest_lap(driver_laps):
    try:
        return driver_laps.pick_fastest()
    except Exception:  # noqa: BLE001
        if driver_laps is None or driver_laps.empty or "LapTime" not in driver_laps:
            return None
        timed = driver_laps[driver_laps["LapTime"].notna()]
        return timed.loc[timed["LapTime"].idxmin()] if not timed.empty else None


def _lap_by_number(driver_laps, lap_number: int):
    if driver_laps is None or driver_laps.empty or "LapNumber" not in driver_laps:
        return None
    match = driver_laps[driver_laps["LapNumber"] == lap_number]
    return match.iloc[0] if not match.empty else None


def _resolve_lap(session, ref: LapRef):
    driver_laps = _source_laps(session, ref.driver)
    if driver_laps is None or driver_laps.empty:
        raise ComparisonValidationError(
            f"No hay vueltas de {ref.driver} en la sesión solicitada.",
            code="driver_not_found", status=422, details=ref.payload(),
        )
    if ref.selection_rule == "manual":
        lap = _lap_by_number(driver_laps, ref.lap_number)
        if lap is None:
            raise ComparisonValidationError(
                f"La vuelta manual {ref.lap_number} de {ref.driver} no existe.",
                code="manual_lap_not_found", status=422, details=ref.payload(),
            )
        return lap
    if ref.selection_rule == "fastest":
        lap = _fastest_lap(driver_laps)
        if lap is None:
            raise ComparisonValidationError(
                f"No hay una vuelta rápida utilizable para {ref.driver}.",
                code="fastest_lap_not_found", status=422, details=ref.payload(),
            )
        return lap

    # This is exactly the current frontend's "best representative" rule: use
    # the canonical clean-lap filter, then choose the quickest retained lap.
    frame = lap_frame(session)
    cleaned, report = clean_laps(frame, session_kind(ref.session_ref.session))
    candidates = cleaned[cleaned["Driver"].astype(str).str.upper() == ref.driver]
    candidates = candidates[candidates["secs"].notna()]
    if candidates.empty:
        raise ComparisonValidationError(
            f"No hay una vuelta representativa para {ref.driver}.",
            code="representative_lap_not_found", status=422,
            details={**ref.payload(), "exclusions": report},
        )
    row = candidates.loc[candidates["secs"].idxmin()]
    lap = _lap_by_number(driver_laps, int(row["LapNumber"]))
    if lap is None:
        raise ComparisonValidationError(
            f"No se pudo resolver la vuelta representativa de {ref.driver}.",
            code="representative_lap_not_found", status=422, details=ref.payload(),
        )
    return lap


def _fundamental_telemetry_error(telemetry: pd.DataFrame) -> str | None:
    if telemetry is None or telemetry.empty:
        return "No telemetry was returned for the source lap"
    for channel in ("Distance", "Time"):
        if channel not in telemetry:
            return f"Fundamental channel {channel} is unavailable"
    try:
        distance = pd.to_numeric(telemetry["Distance"], errors="coerce").to_numpy(dtype=float)
        elapsed = telemetry["Time"].dt.total_seconds().to_numpy(dtype=float)
    except Exception:  # noqa: BLE001
        return "Distance or Time could not be interpreted"
    valid = np.isfinite(distance) & np.isfinite(elapsed)
    if not np.all(valid):
        return "Fundamental Distance or Time contains missing samples"
    if np.count_nonzero(valid) < 20:
        return "Fewer than 20 valid Distance/Time samples"
    distance = distance[valid]
    elapsed = elapsed[valid]
    if distance[-1] <= 0 or elapsed[-1] <= elapsed[0]:
        return "Telemetry does not cover a complete positive distance/time domain"
    if np.any(np.diff(distance) < -1e-6):
        return "Distance is not monotonic"
    if distance[0] > max(50.0, distance[-1] * 0.01):
        return "Telemetry starts too far after the lap origin to normalize without extension"
    return None


def _finite_channel(telemetry: pd.DataFrame, raw_name: str, minimum: int = 10) -> bool:
    if raw_name not in telemetry:
        return False
    values = pd.to_numeric(telemetry[raw_name], errors="coerce").to_numpy(dtype=float)
    return int(np.count_nonzero(np.isfinite(values))) >= minimum


def _availability(telemetry: pd.DataFrame) -> dict:
    quality = telemetry_quality(telemetry)
    available = {
        "speed": bool(quality.get("speed")),
        "throttle": bool(quality.get("throttle")),
        "brake": bool(quality.get("brake")),
        "gear": bool(quality.get("gear")),
        "rpm": _finite_channel(telemetry, "RPM"),
        # Constant zero is valid DRS data, so availability must not require variation.
        "drs": _finite_channel(telemetry, "DRS"),
        "position": bool(quality.get("position") and _finite_channel(telemetry, "X")
                         and _finite_channel(telemetry, "Y")),
    }
    return {
        key: ({"available": True} if value else {
            "available": False,
            "reason": "Channel unavailable or unusable for source lap",
        })
        for key, value in available.items()
    }


def _json_array(values, digits: int, transform=None) -> list:
    out = []
    for value in values:
        converted = transform(value) if transform else num(value, digits)
        out.append(converted)
    return out


def _resampled_channels(telemetry: pd.DataFrame, fraction: np.ndarray) -> tuple[dict, dict, dict | None]:
    """Channels, availability and the shared resampling, computed exactly once.

    The caller needs the raw resampled frame for elapsed time and lap distance,
    so returning it here keeps one interpolation per series instead of two.
    """
    sampled = resample_by_distance(telemetry, fraction)
    if sampled is None:
        return {}, {}, None
    availability = _availability(telemetry)
    channels = {}
    specs = {
        "speed": (1, None),
        "throttle": (0, None),
        "brake": (0, lambda value: int(value > 0.5) if np.isfinite(value) else None),
        "gear": (0, lambda value: int(round(value)) if np.isfinite(value) else None),
        "rpm": (0, lambda value: int(value) if np.isfinite(value) else None),
        "drs": (0, lambda value: int(value >= 10) if np.isfinite(value) else None),
    }
    for name, (digits, transform) in specs.items():
        if availability[name]["available"] and name in sampled:
            channels[name] = _json_array(sampled[name], digits, transform)
    if availability["position"]["available"] and "x" in sampled and "y" in sampled:
        channels["x"] = _json_array(sampled["x"], 1)
        channels["y"] = _json_array(sampled["y"], 1)

    accel = None
    if availability["speed"]["available"]:
        try:
            accel = derived_accelerations(telemetry)
        except Exception:  # noqa: BLE001
            accel = None
    distance = telemetry["Distance"].to_numpy(dtype=float)
    source_fraction = distance / distance[-1]
    if accel and accel.get("aLong") is not None:
        channels["aLong"] = _json_array(np.interp(fraction, source_fraction, accel["aLong"]), 2)
        availability["aLong"] = {"available": True, "derived": True}
    else:
        availability["aLong"] = {
            "available": False, "derived": True,
            "reason": "Speed/time data is insufficient for derived acceleration",
        }
    if accel and accel.get("aLat") is not None:
        channels["aLat"] = _json_array(np.interp(fraction, source_fraction, accel["aLat"]), 2)
        availability["aLat"] = {"available": True, "derived": True}
    else:
        availability["aLat"] = {
            "available": False, "derived": True,
            "reason": "Position geometry is insufficient for derived lateral acceleration",
        }

    if availability["throttle"]["available"] and availability["brake"]["available"]:
        throttle = sampled.get("throttle")
        brake = sampled.get("brake")
        if throttle is not None and brake is not None:
            phase = []
            for thr, brk in zip(throttle, brake):
                if not (np.isfinite(thr) and np.isfinite(brk)):
                    phase.append(None)
                elif brk > DRIVING_STATE["brake_active"]:
                    phase.append("braking")
                elif thr >= DRIVING_STATE["full_throttle_pct"]:
                    phase.append("full_throttle")
                elif thr <= DRIVING_STATE["coast_throttle_pct"]:
                    phase.append("coasting")
                else:
                    phase.append("partial_throttle")
            channels["phase"] = phase
            availability["phase"] = {"available": True, "derived": True}
    if "phase" not in availability:
        availability["phase"] = {
            "available": False, "derived": True,
            "reason": "Reliable throttle and brake channels are both required",
        }
    return channels, availability, sampled


def _channel_summary(series: list[dict]) -> dict:
    names = sorted({name for item in series for name in item["channelAvailability"]})
    return {
        name: {
            "availableFor": [item["id"] for item in series
                             if item["channelAvailability"].get(name, {}).get("available")],
            "unavailableFor": [item["id"] for item in series
                               if not item["channelAvailability"].get(name, {}).get("available")],
        }
        for name in names
    }


def _layout_compatibility(series: list[dict], session_corners: dict) -> dict:
    event_keys = {item["eventKey"] for item in series}
    if len(event_keys) != 1:
        raise ComparisonValidationError(
            "Las vueltas pertenecen a eventos distintos.", code="different_events", status=422,
            details={"eventKeys": sorted(event_keys)},
        )
    reference_distance = float(series[0]["lapDistance"])
    warnings = []
    layouts = []
    for item in series:
        distance = float(item["lapDistance"])
        ratio = abs(distance - reference_distance) / reference_distance if reference_distance else 1.0
        corners = session_corners.get(item["sessionKey"], [])
        layouts.append({
            "sessionRef": item["source"]["sessionRef"],
            "lapDistance": num(distance, 1),
            "distanceDifferenceRatio": num(ratio, 4),
            "cornerCount": len(corners) if corners else None,
        })
        if ratio > LAYOUT_REJECT_DISTANCE_RATIO:
            raise ComparisonValidationError(
                "La longitud registrada indica trazados incompatibles.",
                code="incompatible_layout", status=422,
                details={"referenceDistance": reference_distance, "source": item["source"],
                         "sourceDistance": distance, "differenceRatio": ratio},
            )
        if ratio > LAYOUT_WARNING_DISTANCE_RATIO:
            warnings.append({
                "code": "lap_distance_difference",
                "seriesId": item["id"],
                "message": "La longitud registrada difiere; la comparación usa fracción de vuelta normalizada.",
                "differenceRatio": num(ratio, 4),
            })
        if not corners:
            warnings.append({
                "code": "missing_circuit_geometry",
                "seriesId": item["id"],
                "message": "FastF1 no publicó geometría de curvas para esta sesión.",
            })
    corner_counts = {layout["cornerCount"] for layout in layouts if layout["cornerCount"] is not None}
    if len(corner_counts) > 1:
        warnings.append({
            "code": "corner_metadata_changed",
            "message": "El número de curvas publicado cambia entre sesiones; se usa la geometría de referencia.",
            "cornerCounts": sorted(corner_counts),
        })
    return {
        "status": "warning" if warnings else "compatible",
        "eventKey": series[0]["eventKey"],
        "rule": {
            "event": "Canonical location eventKey must match",
            "warningDistanceRatio": LAYOUT_WARNING_DISTANCE_RATIO,
            "rejectDistanceRatio": LAYOUT_REJECT_DISTANCE_RATIO,
            "geometry": "Reference-session corner geometry is used; missing or changed corner metadata is warned",
        },
        "warnings": warnings,
        "layouts": layouts,
    }


class ComparisonService:
    """Resolve, load and compare an explicit ordered set of LapRefs."""

    def __init__(
        self,
        *,
        session_loader: Callable | None = None,
        schedule_loader: Callable | None = None,
        telemetry_loader: Callable | None = None,
        corners_loader: Callable | None = None,
    ):
        self.session_loader = session_loader or _default_session_loader
        self.event_resolver = EventResolver(schedule_loader)
        self.telemetry_loader = telemetry_loader or _default_telemetry_loader
        self.corners_loader = corners_loader or _corners

    def resolve_and_load(self, request_model: ComparisonRequest):
        """Resolve every LapRef and load each unique session exactly once.

        This is the half of a comparison that has nothing to do with telemetry
        channels: rounds are resolved from event keys, sessions are loaded and
        deduplicated, colours and corner geometry are read once per session.
        Any analysis over the same laps needs exactly this and should not solve
        it again — which is why it is a method rather than the first half of
        ``compare``.

        Returns a ``LoadedSeries`` holding the resolved laps and everything
        keyed by ``SessionRef.load_key``.
        """
        resolved_laps = []
        resolution_sources = []
        for lap_ref in request_model.laps:
            session_ref, source = self.event_resolver.resolve_round(lap_ref.session_ref)
            resolved_laps.append(replace(lap_ref, session_ref=session_ref))
            resolution_sources.append(source)

        unique_session_refs = OrderedDict(
            (lap.session_ref.load_key, lap.session_ref) for lap in resolved_laps)
        sessions = {}
        load_info = {}
        session_meta = {}
        session_corners = {}
        session_colors = {}
        requested_drivers = {}
        for lap in resolved_laps:
            requested_drivers.setdefault(lap.session_ref.load_key, set()).add(lap.driver)

        for key, session_ref in unique_session_refs.items():
            try:
                loaded = self.session_loader(*key)
            except ComparisonValidationError:
                raise
            except Exception as exc:  # noqa: BLE001
                raise ComparisonValidationError(
                    f"No se pudo cargar {session_ref.year} R{session_ref.round} {session_ref.session}: {exc}",
                    code="session_load_failed", status=502,
                    details=session_ref.payload(),
                ) from exc
            if isinstance(loaded, tuple) and len(loaded) == 2 and isinstance(loaded[1], dict):
                session, info = loaded
            else:
                session, info = loaded, {"cacheHit": False, "cacheUpgrade": False}
            event = getattr(session, "event", None)
            aliases = _event_aliases(event)
            if session_ref.event_key not in aliases:
                raise ComparisonValidationError(
                    "El round solicitado no corresponde al eventKey indicado.",
                    code="event_round_mismatch", status=422,
                    details={"requested": session_ref.payload(), "loadedAliases": sorted(aliases)},
                )
            canonical_key = _canonical_key_from_event(event)
            sessions[key] = session
            load_info[key] = info
            session_meta[key] = {
                **event_meta(session, session_ref.year, session_ref.round, session_ref.session),
                "eventKey": canonical_key,
            }
            session_corners[key] = self.corners_loader(session)
            session_colors[key] = driver_colors(sorted(requested_drivers[key]), session)

        return LoadedSeries(
            resolved_laps=resolved_laps, resolution_sources=resolution_sources,
            unique_session_refs=unique_session_refs, sessions=sessions,
            load_info=load_info, session_meta=session_meta,
            session_corners=session_corners, session_colors=session_colors,
        )

    def compare(self, request_doc: dict | ComparisonRequest) -> ComparisonResult:
        started = time.perf_counter()
        schedule_cache_hits_before = self.event_resolver.cache_hits
        request_model = request_doc if isinstance(request_doc, ComparisonRequest) \
            else ComparisonRequest.from_payload(request_doc)

        loaded = self.resolve_and_load(request_model)
        resolved_laps = loaded.resolved_laps
        resolution_sources = loaded.resolution_sources
        unique_session_refs = loaded.unique_session_refs
        sessions = loaded.sessions
        load_info = loaded.load_info
        session_meta = loaded.session_meta
        session_corners = loaded.session_corners
        session_colors = loaded.session_colors

        entries = []
        excluded = []
        fraction = np.linspace(0.0, 1.0, COMPARISON_GRID_POINTS)
        for position, requested_ref in enumerate(resolved_laps):
            key = requested_ref.session_ref.load_key
            session = sessions[key]
            canonical_ref = replace(
                requested_ref,
                session_ref=replace(requested_ref.session_ref, event_key=session_meta[key]["eventKey"]),
            )
            lap = _resolve_lap(session, canonical_ref)
            lap_number = int(lap.get("LapNumber")) if pd.notna(lap.get("LapNumber")) else None
            if lap_number is None:
                raise ComparisonValidationError(
                    f"La vuelta resuelta de {canonical_ref.driver} no tiene número.",
                    code="lap_number_unavailable", status=422, details=canonical_ref.payload(),
                )
            try:
                telemetry = self.telemetry_loader(session, lap)
            except Exception as exc:  # noqa: BLE001
                telemetry = None
                telemetry_error = f"Telemetry load failed: {exc}"
            else:
                telemetry_error = _fundamental_telemetry_error(telemetry)

            source_session = {
                **canonical_ref.session_ref.payload(),
                "event": session_meta[key].get("event"),
                "location": session_meta[key].get("location"),
                "country": session_meta[key].get("country"),
                "sessionName": SESSION_LABELS.get(canonical_ref.session_ref.session),
                "sessionLabel": SESSION_ES.get(canonical_ref.session_ref.session),
            }
            driver = _driver_details(session, canonical_ref.driver, lap)
            source = {
                "sessionRef": source_session,
                "driver": driver,
                "lap": {
                    "number": lap_number,
                    "selectionRule": canonical_ref.selection_rule,
                    "requestedLapNumber": canonical_ref.lap_number,
                    "time": secs_to_str(td_to_seconds(lap.get("LapTime"))),
                    "sectorTimes": {
                        "s1": td_to_seconds(lap.get("Sector1Time")),
                        "s2": td_to_seconds(lap.get("Sector2Time")),
                        "s3": td_to_seconds(lap.get("Sector3Time")),
                    },
                },
            }
            series_id = (
                f"{canonical_ref.session_ref.year}:{canonical_ref.session_ref.event_key}:"
                f"r{canonical_ref.session_ref.round}:{canonical_ref.session_ref.session}:{canonical_ref.driver}:{lap_number}"
            )
            if telemetry_error:
                item = {"id": series_id, "source": source, "reason": telemetry_error}
                if position == 0:
                    raise ComparisonValidationError(
                        "La vuelta de referencia no tiene telemetría fundamental utilizable.",
                        code="reference_telemetry_unavailable", status=422, details=item,
                    )
                excluded.append(item)
                continue

            channels, availability, sampled = _resampled_channels(telemetry, fraction)
            if sampled is None:
                raise ComparisonValidationError(
                    "La telemetría resuelta no se pudo re-muestrear por distancia.",
                    code="resampling_failed", status=422, details={"seriesId": series_id},
                )
            elapsed = np.asarray(sampled["time"], dtype=float)
            elapsed = elapsed - elapsed[0]
            lap_distance = float(sampled["lapDistance"])
            colors = session_colors[key]
            color = colors.get(canonical_ref.driver, {})
            entry = {
                "id": series_id,
                "source": source,
                "driver": canonical_ref.driver,
                "driverName": driver["name"],
                "team": driver["team"],
                "color": color.get("color"),
                "styleIndex": color.get("styleIndex", 0),
                "year": canonical_ref.session_ref.year,
                "eventKey": canonical_ref.session_ref.event_key,
                "event": session_meta[key].get("event"),
                "round": canonical_ref.session_ref.round,
                "session": canonical_ref.session_ref.session,
                "lap": lap_number,
                "selectionRule": canonical_ref.selection_rule,
                "lapSeconds": td_to_seconds(lap.get("LapTime")),
                "lapTime": secs_to_str(td_to_seconds(lap.get("LapTime"))),
                "compound": lap.get("Compound") if isinstance(lap.get("Compound"), str) else None,
                "tyreAge": num(lap.get("TyreLife"), 0),
                "lapDistance": num(lap_distance, 1),
                "lapContext": lap_context(lap),
                # Each series keeps its OWN session's race control: a 2026 VSC
                # is not a fact about the 2024 lap sitting next to it.
                "raceContext": race_context(lap, canonical_ref.session_ref.session),
                "channelAvailability": availability,
                "time": _json_array(elapsed, 3),
                "_elapsed": elapsed,
                "_telemetry": telemetry,
                "_lap": lap,
                "sessionKey": key,
                **channels,
            }
            entries.append(entry)

        if not entries:
            raise ComparisonValidationError(
                "Se necesita al menos una vuelta con Distance y Time utilizables.",
                code="insufficient_telemetry", status=422,
                details={"excluded": excluded},
            )
        single = len(entries) == 1
        ids = [entry["id"] for entry in entries]
        if len(set(ids)) != len(ids):
            raise ComparisonValidationError(
                "La misma vuelta aparece más de una vez en la comparación.",
                code="duplicate_series", status=422, details={"seriesIds": ids},
            )

        compatibility = _layout_compatibility(entries, session_corners)
        reference = entries[0]
        reference_elapsed = reference["_elapsed"]
        for entry in entries:
            if single:
                # A lap compared with itself is zero everywhere. Publishing that
                # as a "delta" channel would dress a tautology up as a result.
                entry["channelAvailability"]["delta"] = {
                    "available": False,
                    "reason": "El delta necesita una segunda vuelta con la que comparar",
                }
            else:
                entry["delta"] = _json_array(entry["_elapsed"] - reference_elapsed, 3)
                # Declared either way, so a client never has to infer a
                # channel's existence from whether a key happens to be present.
                entry["channelAvailability"]["delta"] = {"available": True, "derived": True}

        lap_distance = float(reference["lapDistance"])
        mini_sector_count = adaptive_mini_sector_count(lap_distance)
        dominance = None
        if not single:
            dominance = mini_sector_dominance(
                [entry["_telemetry"] for entry in entries], mini_sector_count)
            if dominance is None:
                raise ComparisonValidationError(
                    "No se pudo calcular la dominancia con las vueltas resueltas.",
                    code="dominance_unavailable", status=422,
                )

        ref_telemetry = reference["_telemetry"]
        ref_distance = ref_telemetry["Distance"].to_numpy(dtype=float)
        ref_fraction = ref_distance / ref_distance[-1]
        step = max(1, len(ref_distance) // 900)
        indices = np.arange(len(ref_distance))[::step]
        track = {
            "sourceSeriesId": reference["id"],
            "distance": _json_array(ref_distance[indices], 1),
            "segment": [
                int(value) for value in np.clip(
                    (ref_fraction[indices] * mini_sector_count).astype(int),
                    0, mini_sector_count - 1,
                )
            ],
        }
        if "X" in ref_telemetry and "Y" in ref_telemetry:
            track["x"] = _json_array(ref_telemetry["X"].to_numpy(dtype=float)[indices], 1)
            track["y"] = _json_array(ref_telemetry["Y"].to_numpy(dtype=float)[indices], 1)

        corners = session_corners.get(reference["sessionKey"], [])
        reference_lap = reference["_lap"]
        sector_bounds = _sector_bounds(reference_lap, ref_telemetry, lap_distance)

        for entry in entries:
            for private in ("_elapsed", "_telemetry", "_lap", "sessionKey"):
                entry.pop(private, None)

        duration_ms = (time.perf_counter() - started) * 1000.0
        session_cache_hits = sum(bool(info.get("cacheHit")) for info in load_info.values())
        payload = {
            "schemaVersion": "2.0",
            "reference": {
                "seriesId": reference["id"],
                "source": reference["source"],
            },
            "referenceSeriesId": reference["id"],
            "series": entries,
            "excluded": excluded,
            "distance": _json_array(fraction * lap_distance, 1),
            "lapDistance": num(lap_distance, 1),
            "referenceTime": list(reference["time"]),
            "corners": corners,
            "sectorBounds": sector_bounds,
            "channelAvailability": _channel_summary(entries),
            "dominance": None if dominance is None else {
                "seriesIds": [entry["id"] for entry in entries],
                "miniSectorCount": mini_sector_count,
                "miniSectors": dominance,
                "track": track,
            },
            # What this response can and cannot answer, stated rather than
            # inferred by the client from array lengths.
            "comparative": {
                "available": not single,
                "seriesCount": len(entries),
                "reason": None if not single
                          else "Una sola vuelta seleccionada: delta y dominancia necesitan una segunda vuelta",
            },
            "compatibility": compatibility,
            "deltaConvention": {
                "referenceSeriesId": reference["id"],
                "calculation": "series elapsed time minus explicit reference elapsed time",
                "positive": "the compared series has taken more time than the reference",
                "negative": "the compared series has taken less time than the reference",
            },
            "phaseDefinition": {
                "priority": ["braking", "full_throttle", "coasting", "partial_throttle"],
                "brakeActive": DRIVING_STATE["brake_active"],
                "fullThrottlePct": DRIVING_STATE["full_throttle_pct"],
                "coastThrottlePct": DRIVING_STATE["coast_throttle_pct"],
                "derived": True,
            },
            "performance": {
                "lapReferencesRequested": len(resolved_laps),
                "sessionsRequested": len(unique_session_refs),
                "sessionLoadCalls": len(unique_session_refs),
                "sessionsLoaded": len(unique_session_refs) - session_cache_hits,
                "sessionCacheHits": session_cache_hits,
                "sessionCacheUpgrades": sum(bool(info.get("cacheUpgrade")) for info in load_info.values()),
                "scheduleCacheHits": self.event_resolver.cache_hits - schedule_cache_hits_before,
                "roundResolution": resolution_sources,
                "processingMs": num(duration_ms, 1),
                "resultCacheHit": False,
            },
            "methodology": {
                "source": "FastF1 car and position telemetry for every explicitly identified source lap.",
                "filtering": "Lap selection preserves fastest, canonical best-representative, and exact manual rules. A missing manual lap is an error; unusable non-reference telemetry is reported in excluded.",
                "calculation": "Current v2 fraction-of-lap resampling (600 points), explicit-reference elapsed-time delta, and adaptive time-based mini-sector dominance are applied across sessions.",
                "assumptions": "All accepted laps represent the same event/layout. The reference session supplies displayed distance and corner geometry.",
                "limitations": "FastF1 has no stable public layout identifier. Event location, measured lap length, and published corner metadata provide compatibility evidence; small changes are warnings rather than false claims of exact identity.",
            },
        }
        return ComparisonResult(payload=payload, sessions=list(sessions.values()))


__all__ = [
    "COMPARISON_GRID_POINTS", "MAX_COMPARISON_SERIES",
    "ComparisonRequest", "ComparisonResult", "ComparisonService",
    "ComparisonValidationError", "LapRef", "SessionRef",
    "adaptive_mini_sector_count", "canonical_event_key",
    "canonical_session_code", "comparison_cache_key",
]
