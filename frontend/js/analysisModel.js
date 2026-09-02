/* One normalized view model for the analytical tabs.
 *
 * The driving and dynamics tabs used to derive their own series list from
 * `currentSpec()` — an "ABBR:LAP" string filtered to the current session, which
 * silently dropped every historical lap the user had selected. That string is
 * no longer the source of truth. The canonical selection is a list of LapRefs,
 * and both request paths (the cross-session POST and the legacy same-session
 * GETs) normalize into the shape below before anything renders.
 *
 * Rendering code therefore never asks "is this historical?".
 */

import { canonicalLapRef } from "./telemetryState.js";
import { sessionKey, formatSeriesLabel, seasonDashIndex } from "./telemetryModel.js";

/** Does this selection reach outside the session on screen? */
export function selectionIsCrossSession(lapRefs, currentSession) {
  const current = sessionKey(currentSession);
  return (lapRefs || []).some((ref) => sessionKey(
    (ref && ref.sessionRef) ? ref.sessionRef : ref) !== current);
}

/** The canonical request body, identical in shape to the telemetry one. */
export function analysisRequest(reference, comparisons) {
  return {
    reference: canonicalLapRef(reference),
    comparisons: (comparisons || []).map(canonicalLapRef),
  };
}

function styled(series, currentYear, years, currentSession) {
  const label = formatSeriesLabel(series, { currentYear, currentSession });
  return {
    ...series,
    label,
    // The lap is part of the identity once seasons are mixed, so the long form
    // carries it and the analytical cards use that.
    fullLabel: formatSeriesLabel(series, { currentYear, currentSession, includeLap: true }),
    dashIndex: years.length > 1
      ? seasonDashIndex(series.year, currentYear, years)
      : (series.styleIndex || 0),
  };
}

/**
 * Normalize the cross-session analysis payload.
 * Series keep their stable IDs; nothing is keyed by driver.
 */
export function adaptLapAnalysis(payload, { currentYear, currentSession } = {}) {
  const raw = payload?.series || [];
  const years = raw.map((item) => item.year);
  const series = raw.map((item) => styled(item, currentYear, years, currentSession));
  return {
    source: "lapanalysis",
    series,
    referenceSeriesId: payload?.referenceSeriesId || series[0]?.id || null,
    corners: payload?.corners || [],
    cornerGeometrySource: payload?.cornerGeometrySource || null,
    /* The non-overlapping analysis windows, the gap-free partition they belong
       to, and where the lap was actually won. Present only on the canonical
       path; the legacy same-session endpoints do not compute them. */
    cornerWindows: payload?.cornerWindows || [],
    segments: payload?.segments || [],
    timeGain: payload?.timeGain || [],
    summary: payload?.summary || null,
    compatibility: payload?.compatibility || { status: "compatible", warnings: [] },
    comparative: payload?.comparative || { available: series.length > 1, seriesCount: series.length },
    channelAvailability: payload?.channelAvailability || {},
    thresholds: payload?.thresholds || null,
    excluded: payload?.excluded || [],
    methodology: payload?.methodology || null,
    performance: payload?.performance || null,
  };
}

/**
 * Normalize the legacy same-session responses into the SAME shape.
 *
 * `braking` and `liftcoast` are keyed by driver abbreviation on the wire, which
 * is safe only because a single session cannot contain the same driver twice.
 * They are re-keyed onto the selection's stable series IDs here, so that
 * assumption stops at this boundary instead of reaching the renderers.
 */
export function adaptSameSessionAnalysis({ braking, liftCoast, selections }, {
  currentYear, currentSession,
} = {}) {
  const byDriver = (payload) => new Map(
    (payload?.drivers || []).map((item) => [item.driver, item]));
  const brakingByDriver = byDriver(braking);
  const liftByDriver = byDriver(liftCoast);

  const raw = (selections || []).map((selection) => {
    const ref = selection.lapRef;
    const lap = selection.lap?.lap ?? ref?.lapNumber ?? null;
    const brakingEntry = brakingByDriver.get(ref.driver);
    const liftEntry = liftByDriver.get(ref.driver);
    return {
      id: selection.seriesId,
      driver: ref.driver,
      team: selection.driver?.team || liftEntry?.team || null,
      color: selection.driver?.color || brakingEntry?.color || liftEntry?.color || null,
      styleIndex: liftEntry?.styleIndex ?? 0,
      year: ref.sessionRef.year,
      eventKey: ref.sessionRef.eventKey,
      round: ref.sessionRef.round,
      session: ref.sessionRef.session,
      lap,
      selectionRule: ref.selectionRule,
      lapTime: liftEntry?.lapTime || brakingEntry?.lapTime || null,
      lapContext: liftEntry?.lapContext || null,
      drivingState: liftEntry?.state || null,
      drivingStateBases: liftEntry?.stateBases || null,
      liftCoast: liftEntry?.liftCoast || null,
      braking: brakingEntry
        ? { available: true, reason: null, corners: brakingEntry.corners || [] }
        : { available: false, corners: [], reason: "Sin análisis de frenada para esta vuelta" },
      // The legacy endpoints do not report per-channel availability, so it is
      // left absent rather than asserted.
      availability: null,
    };
  });

  const years = raw.map((item) => item.year);
  const series = raw.map((item) => styled(item, currentYear, years, currentSession));
  return {
    source: "same-session",
    series,
    referenceSeriesId: series[0]?.id || null,
    corners: (braking?.corners || []).map((label, index) => ({ label, number: index + 1 })),
    cornerGeometrySource: series[0]?.id || null,
    // Same-session laps come back from the legacy endpoints, which carry no
    // corner windows. Absent, rather than an empty table that looks computed.
    cornerWindows: [],
    segments: [],
    timeGain: [],
    summary: null,
    compatibility: { status: "compatible", warnings: [] },
    comparative: { available: series.length > 1, seriesCount: series.length },
    channelAvailability: {},
    thresholds: liftCoast?.thresholds || null,
    excluded: [],
    methodology: liftCoast?.methodology || null,
    performance: null,
  };
}

/**
 * The four driving-state shares for one series on the requested weighting.
 *
 * Both weightings travel with the series, so switching between them is a
 * redraw. When only one arrived, the series answers for the basis it has and
 * for nothing else — reporting time numbers under a distance label would be a
 * quieter kind of wrong than reporting nothing.
 */
export function drivingShares(series, basis = "time") {
  const bases = series?.drivingStateBases;
  if (bases && bases[basis]) return bases[basis];
  const state = series?.drivingState;
  if (state && (state.basis || "time") === basis) return state;
  return null;
}

function reasonFor(metric, item) {
  if (metric === "braking") return item.braking?.reason || "No disponible";
  if (metric === "drivingState") return NO_THROTTLE_REASON;
  if (metric === "cornerTable") return NO_CORNER_WINDOWS;
  return "Esta vuelta no admite la estimación de lift & coast";
}

/* Either the circuit published no corner geometry, or this lap's trace does not
   cover the windows it defines. */
const NO_CORNER_WINDOWS = "No hay ventanas de curva medibles en esta vuelta";

/* The one thing that stops a lap being classified: without a usable throttle
   channel there is no way to tell full throttle from a coast. */
const NO_THROTTLE_REASON = "El canal de acelerador no es utilizable en esta vuelta";

/** Series that can answer a given metric, with the rest explained. */
export function availabilityFor(model, metric) {
  const series = model?.series || [];
  const has = (item) => {
    if (metric === "braking") return item.braking?.available === true;
    if (metric === "liftCoast") return !!item.liftCoast;
    if (metric === "drivingState") return !!drivingShares(item, "time");
    if (metric === "cornerTable") return (item.corners || []).some(Boolean);
    return true;
  };
  const available = series.filter(has);
  return {
    available,
    unavailable: series.filter((item) => !has(item)).map((item) => ({
      id: item.id,
      label: item.fullLabel || item.label || item.driver,
      reason: reasonFor(metric, item),
    })),
    availableCount: available.length,
    totalCount: series.length,
    // "2/3 series" rather than a silent omission.
    summary: available.length === series.length
      ? null : `${available.length}/${series.length} series`,
  };
}
