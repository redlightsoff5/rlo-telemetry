/* Pure telemetry workspace model helpers.
 *
 * The same-session GET endpoint and the cross-session POST endpoint intentionally
 * keep their specialised server contracts.  This module removes that transport
 * detail before data reaches the workspace: every rendered series has a stable
 * identity, complete source metadata and honest per-channel availability.
 */

import {
  canonicalLapRef, canonicalSessionRef, canonicalTelemetryComparison,
} from "./telemetryState.js";

export const TELEMETRY_CHANNELS = [
  "delta", "speed", "throttle", "brake", "gear", "rpm", "drs", "aLong", "aLat", "phase", "x", "y",
];

export function sessionKey(value) {
  const ref = canonicalSessionRef(value);
  return `${ref.year}:${ref.eventKey}:r${ref.round ?? "?"}:${ref.session}`;
}

/**
 * Who, in which session — the part of a series identity that is settled before
 * a lap is resolved. The backend builds its stable series IDs from exactly this
 * plus the lap, so this is the half that has to stay byte-identical.
 */
export function seriesPrefix(value) {
  const ref = canonicalLapRef(value);
  return `${sessionKey(ref.sessionRef)}:${ref.driver}`;
}

/**
 * The identity of a SELECTION, which is not the same thing as the identity of a
 * driver.
 *
 * This used to be session + driver, on the reasoning that one driver cannot
 * appear twice in one session. True of drivers; false of laps. Asking for
 * ALO's lap 5 and ALO's lap 8 is two questions, and keying both on "ALO" made
 * the second silently replace the first — no error, no warning, and the subject
 * of the analysis quietly became whichever was chosen last.
 *
 * So the key is the LapRef: who, where, and WHICH lap of theirs. A rule that
 * has not resolved yet is identified by the rule, because "ALO's fastest" is
 * one question however it turns out.
 */
export function sourceKey(value) {
  const ref = canonicalLapRef(value);
  return ref.selectionRule === "manual"
    ? `${seriesPrefix(ref)}:manual:${ref.lapNumber}`
    : `${seriesPrefix(ref)}:${ref.selectionRule}`;
}

export function resolvedSeriesId(value, lapNumber) {
  const lapRef = canonicalLapRef(value);
  const lap = Number(lapNumber);
  if (!Number.isInteger(lap) || lap <= 0) throw new TypeError("resolved lapNumber must be a positive integer");
  return `${seriesPrefix(lapRef)}:${lap}`;
}

/**
 * Pair a payload entry back to the selection that asked for it.
 *
 * The legacy same-session endpoints key their arrays by driver abbreviation,
 * which stops being unique the moment one driver contributes two laps. Driver
 * AND lap is unique inside a session, so that is tried first; the driver alone
 * is only trusted when that driver contributed exactly one selection, and an
 * ambiguous match returns nothing rather than the wrong one.
 */
export function selectionMatcher(selections) {
  const exact = new Map();
  const byDriver = new Map();
  for (const selection of selections || []) {
    const driver = selection?.lapRef?.driver;
    if (!driver) continue;
    const lap = Number(selection.lap?.lap ?? selection.lapRef?.lapNumber);
    if (Number.isInteger(lap)) exact.set(`${driver}:${lap}`, selection);
    byDriver.set(driver, byDriver.has(driver) ? null : selection);
  }
  return (driver, lap) => exact.get(`${driver}:${Number(lap)}`) || byDriver.get(driver) || null;
}

export function lapForRule(driver, selectionRule = "fastest", manualLap = null) {
  const laps = (driver?.laps || []).filter((lap) => Number.isFinite(lap.seconds));
  if (!laps.length) return null;
  if (selectionRule === "manual") {
    const wanted = Number(manualLap);
    return laps.find((lap) => lap.lap === wanted) || null;
  }
  if (selectionRule === "representative") {
    const representative = laps.filter((lap) => lap.clean);
    if (!representative.length) return null;
    return representative.reduce((best, lap) => (best.seconds <= lap.seconds ? best : lap));
  }
  return laps.reduce((best, lap) => (best.seconds <= lap.seconds ? best : lap));
}

export function lapRefFor(source, selectionRule = "fastest", manualLap = null) {
  return canonicalLapRef({
    sessionRef: source.sessionRef,
    driver: source.driver,
    selectionRule,
    ...(selectionRule === "manual" ? { lapNumber: manualLap } : {}),
  });
}

export function comparisonRequest(reference, comparisons) {
  return canonicalTelemetryComparison({ reference, comparisons });
}

export function selectionUsesComparisonService(lapRefs, currentSession) {
  const current = sessionKey(currentSession);
  return lapRefs.some((lapRef) => sessionKey(lapRef.sessionRef || lapRef) !== current);
}

export function formatSeriesLabel(series, { currentYear, currentSession, includeLap = false } = {}) {
  const parts = [series.driver, String(series.year)];
  if (currentSession && series.session !== currentSession) parts.push(series.session);
  if (includeLap && Number.isInteger(Number(series.lap))) parts.push(`V${series.lap}`);
  return parts.join(" · ");
}

/**
 * One line saying what is being analysed, built from the canonical selection.
 *
 * Orientation, not a control: it names the laps the workspace is answering
 * about so that knowing the subject never requires reading three selectors.
 * It is derived from LapRefs plus the lap each one RESOLVED to — a "fastest"
 * rule has no lap number until the server answers, and printing the rule
 * instead of the lap would say less than nothing.
 *
 * One lap reads "ALO · Silverstone · Q · V4". More than one drops the circuit,
 * because a workspace only ever holds one, and leads with what differs:
 * "ALO V4 · 2026 vs ALO V8 · 2025".
 *
 * @param {Array<{lapRef: object, lap: number|null}>} entries
 */
export function analysisSubject(entries, { event = "", max = 3 } = {}) {
  const parts = (entries || []).filter((entry) => entry && entry.lapRef);
  if (!parts.length) return null;
  const lapLabel = (entry) => {
    const lap = Number(entry.lap);
    return Number.isInteger(lap) && lap > 0 ? `V${lap}` : null;
  };
  if (parts.length === 1) {
    const ref = canonicalLapRef(parts[0].lapRef);
    return [ref.driver, event || null, ref.sessionRef.session, lapLabel(parts[0])]
      .filter(Boolean).join(" · ");
  }
  const shown = parts.slice(0, max).map((entry) => {
    const ref = canonicalLapRef(entry.lapRef);
    const lap = lapLabel(entry);
    return `${ref.driver}${lap ? ` ${lap}` : ""} · ${ref.sessionRef.year}`;
  });
  const hidden = parts.length - shown.length;
  return shown.join(" vs ") + (hidden > 0 ? ` +${hidden}` : "");
}

export function seasonDashIndex(year, currentYear, allYears = []) {
  const years = [...new Set(allYears.map(Number).filter(Number.isFinite))].sort((a, b) => b - a);
  const anchor = Number(currentYear);
  const index = years.indexOf(Number(year));
  if (Number(year) === anchor) return 0;
  return Math.max(1, index < 0 ? Math.min(3, Math.max(1, anchor - Number(year))) : Math.min(3, index));
}

export function toggleSeriesId(source, seriesId) {
  const next = new Set(source || []);
  if (next.has(seriesId)) next.delete(seriesId); else next.add(seriesId);
  return next;
}

export function referenceFirst(seriesIds, referenceSeriesId) {
  if (!seriesIds.includes(referenceSeriesId)) throw new TypeError("reference series must be selected");
  return [referenceSeriesId, ...seriesIds.filter((id) => id !== referenceSeriesId)];
}

export function createRequestGate() {
  let current = 0;
  return {
    begin() { current += 1; return current; },
    isCurrent(token) { return token === current; },
    invalidate() { current += 1; },
  };
}

function isAvailable(value, key) {
  if (!Array.isArray(value) || !value.length) return false;
  if (key === "phase") return value.some((item) => typeof item === "string" && item.length);
  return value.some(Number.isFinite);
}

export function availabilityForSeries(series) {
  const supplied = series.channelAvailability || {};
  return Object.fromEntries(TELEMETRY_CHANNELS.map((key) => {
    if (supplied[key]) return [key, supplied[key]];
    // Delta used to be assumed present. With a single selected lap there is
    // nothing to take a delta against, and the backend now omits the channel
    // rather than sending a row of zeros — so availability is read from the
    // data like every other channel.
    const available = isAvailable(series[key], key);
    return [key, available
      ? { available: true }
      : {
          available: false,
          reason: key === "delta"
            ? "El delta necesita una segunda vuelta con la que comparar"
            : "Canal no disponible para la vuelta de origen",
        }];
  }));
}

export function channelAvailabilitySummary(series) {
  return Object.fromEntries(TELEMETRY_CHANNELS.map((key) => {
    const availableFor = [];
    const unavailableFor = [];
    for (const item of series) {
      const available = item.channelAvailability?.[key]?.available === true;
      (available ? availableFor : unavailableFor).push(item.id);
    }
    return [key, {
      available: availableFor.length > 0,
      availableCount: availableFor.length,
      totalCount: series.length,
      availableFor,
      unavailableFor,
    }];
  }));
}

function sectorTimes(value) {
  const sectors = value?.sectorTimes || value?.source?.lap?.sectorTimes || null;
  if (!sectors) return { s1: null, s2: null, s3: null };
  return {
    s1: Number.isFinite(sectors.s1) ? sectors.s1 : null,
    s2: Number.isFinite(sectors.s2) ? sectors.s2 : null,
    s3: Number.isFinite(sectors.s3) ? sectors.s3 : null,
  };
}

function styleSeries(series, currentYear, allYears, currentSession) {
  const channelAvailability = availabilityForSeries(series);
  const styled = {
    ...series,
    channelAvailability,
    sectorTimes: sectorTimes(series),
    dashIndex: allYears.length > 1
      ? seasonDashIndex(series.year, currentYear, allYears)
      : (series.styleIndex || 0),
  };
  styled.label = formatSeriesLabel(styled, { currentYear, currentSession });
  styled.fullLabel = formatSeriesLabel(styled, { currentYear, currentSession, includeLap: true });
  return styled;
}

export function adaptSameSessionPayload(payload, {
  sessionRef, event, selections, currentYear = sessionRef.year,
}) {
  const matchSelection = selectionMatcher(selections);
  const years = [sessionRef.year];
  const series = (payload.drivers || []).map((driver) => {
    const selection = matchSelection(driver.driver, driver.lap);
    const lapRef = selection?.lapRef || lapRefFor({ sessionRef, driver: driver.driver }, "manual", driver.lap);
    const source = {
      sessionRef: { ...sessionRef, event },
      driver: {
        abbreviation: driver.driver,
        name: selection?.driver?.name || driver.driver,
        team: selection?.driver?.team || driver.team || null,
      },
      lap: {
        number: Number(driver.lap),
        selectionRule: lapRef.selectionRule,
        requestedLapNumber: lapRef.lapNumber,
        time: driver.lapTime,
        sectorTimes: sectorTimes(selection?.lap),
      },
    };
    return styleSeries({
      ...driver,
      id: resolvedSeriesId(lapRef, driver.lap),
      source,
      driverName: source.driver.name,
      team: source.driver.team,
      year: sessionRef.year,
      eventKey: sessionRef.eventKey,
      event,
      round: sessionRef.round,
      session: sessionRef.session,
      selectionRule: lapRef.selectionRule,
      sectorTimes: source.lap.sectorTimes,
    }, currentYear, years, sessionRef.session);
  });
  const reference = series[0];
  return {
    ...payload,
    schemaVersion: "2.0-workspace",
    reference: reference?.id || null,
    referenceSeriesId: reference?.id || null,
    // The long form, with the lap: "menos ALO · 2026" names both series when
    // the comparison is two laps of one driver.
    referenceLabel: reference?.fullLabel || reference?.label || null,
    drivers: series,
    series,
    compatibility: { status: "normal", compatible: true, eventKey: sessionRef.eventKey, warnings: [] },
    comparative: payload.comparative || { available: series.length > 1, seriesCount: series.length },
    channelAvailability: channelAvailabilitySummary(series),
  };
}

/** Driver AND lap, because one driver can contribute two of both of these. */
function seriesMatcher(data) {
  const exact = new Map();
  const byDriver = new Map();
  for (const series of data.drivers || []) {
    const lap = Number(series.lap);
    if (Number.isInteger(lap)) exact.set(`${series.driver}:${lap}`, series);
    byDriver.set(series.driver, byDriver.has(series.driver) ? null : series);
  }
  return (driver, lap) => exact.get(`${driver}:${Number(lap)}`) || byDriver.get(driver) || null;
}

export function adaptSameSessionDominance(payload, data) {
  if (!payload) return null;
  const match = seriesMatcher(data);
  return {
    ...payload,
    drivers: (payload.drivers || []).map((driver) => {
      const series = match(driver.driver, driver.lap);
      return series ? { ...driver, ...series } : driver;
    }),
  };
}

export function adaptSameSessionLift(payload, data) {
  if (!payload) return null;
  const match = seriesMatcher(data);
  return {
    ...payload,
    drivers: (payload.drivers || []).map((driver) => {
      const series = match(driver.driver, driver.lap);
      return series ? { ...driver, id: series.id, label: series.label } : driver;
    }),
  };
}

export function adaptCrossSessionPayload(payload, { currentYear, currentSession }) {
  const years = (payload.series || []).map((series) => series.year);
  const series = (payload.series || []).map((item) => styleSeries(item, currentYear, years, currentSession));
  const data = {
    ...payload,
    reference: payload.referenceSeriesId,
    referenceLabel: (() => {
      const found = series.find((item) => item.id === payload.referenceSeriesId);
      return found?.fullLabel || found?.label || payload.referenceSeriesId;
    })(),
    drivers: series,
    series,
    comparative: payload.comparative || { available: series.length > 1, seriesCount: series.length },
    channelAvailability: channelAvailabilitySummary(series),
  };
  const dominance = payload.dominance ? {
    ...payload.dominance,
    drivers: series.map((item) => ({
      id: item.id, driver: item.driver, label: item.label, color: item.color,
      styleIndex: item.styleIndex, dashIndex: item.dashIndex, lapTime: item.lapTime,
    })),
  } : null;
  return { data, dominance, lift: null };
}

/* ---- Race context ----------------------------------------------------------
   Lap-level facts about one lap of one driver, turned into short badges.

   Deliberately NOT drawn as bands on the distance axis. FastF1's TrackStatus
   says a lap happened under a safety car but never says for which metres, so a
   band would have to invent its own start and end. The badge states exactly
   what the source states: this lap, this status. */

export function raceContextBadges(series) {
  const context = series?.raceContext;
  if (!context || context.granularity !== "lap") return [];
  const badges = [];
  if (context.red) badges.push({ kind: "red", label: "BANDERA ROJA" });
  if (context.sc) badges.push({ kind: "sc", label: "SC" });
  if (context.vsc) badges.push({ kind: "vsc", label: "VSC" });
  if (!context.sc && !context.vsc && !context.red && context.yellow) {
    badges.push({ kind: "yellow", label: "AMARILLA" });
  }
  // An out lap and an in lap are different laps and read differently.
  if (context.pitOut) badges.push({ kind: "pit", label: "OUT LAP" });
  if (context.pitIn) badges.push({ kind: "pit", label: "PIT IN" });
  return badges;
}

/** "V28 · VSC · PIT IN", or null when the lap has nothing to declare. */
export function raceContextSummary(series) {
  const badges = raceContextBadges(series);
  if (!badges.length) return null;
  return badges.map((badge) => badge.label).join(" · ");
}

/* ---- Export shaping -------------------------------------------------------
   Pure row builders, kept here so the export contract can be tested without a
   DOM. Every row carries full source identity, and an absent channel exports as
   an empty cell — never as a fabricated zero. */

export function telemetryCsv(data) {
  return data.drivers.flatMap((series) => data.distance.map((distanceValue, index) => ({
    series_id: series.id,
    year: series.year,
    event: series.eventKey || series.event || "",
    session: series.session,
    driver: series.driver,
    lap: series.lap,
    selection_rule: series.selectionRule,
    distance_m: distanceValue,
    speed_kmh: series.speed?.[index] ?? "",
    throttle_pct: series.throttle?.[index] ?? "",
    brake: series.brake?.[index] ?? "",
    gear: series.gear?.[index] ?? "",
    rpm: series.rpm?.[index] ?? "",
    drs: series.drs?.[index] ?? "",
    g_long: series.aLong?.[index] ?? "",
    g_lat: series.aLat?.[index] ?? "",
    phase: series.phase?.[index] ?? "",
    delta_s: series.delta?.[index] ?? "",
  })));
}

export function mapCsv(data, dominance, mode, subject) {
  if (mode === "dominance" && dominance) {
    return dominance.miniSectors.winner.map((winner, index) => {
      const series = data.drivers[winner];
      return {
        mini_sector: index + 1,
        winner_series_id: series?.id || "",
        winner_year: series?.year || "",
        winner_session: series?.session || "",
        winner_driver: series?.driver || "",
        winner_lap: series?.lap || "",
        margin_s: dominance.miniSectors.margin?.[index] ?? "",
      };
    });
  }
  return data.distance.map((distanceValue, index) => ({
    series_id: subject?.id || "",
    year: subject?.year || "",
    event: subject?.eventKey || subject?.event || "",
    session: subject?.session || "",
    driver: subject?.driver || "",
    lap: subject?.lap || "",
    selection_rule: subject?.selectionRule || "",
    map_mode: mode,
    distance_m: distanceValue,
    value: subject?.[mode]?.[index] ?? "",
  }));
}
