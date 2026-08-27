/* Canonical, serializable identity for telemetry comparisons.
 *
 * This module is intentionally UI-agnostic. The current same-session selector
 * remains unchanged in Phase 1; Phase 2 can populate this state with historical
 * SessionRefs and send it through api.telemetryComparison().
 */

const SESSION_ALIASES = {
  "PRACTICE 1": "FP1", "PRACTICE 2": "FP2", "PRACTICE 3": "FP3",
  QUALIFYING: "Q", "SPRINT QUALIFYING": "SQ", "SPRINT SHOOTOUT": "SQ",
  SPRINT: "S", RACE: "R",
};
const SESSION_CODES = new Set(["FP1", "FP2", "FP3", "Q", "SQ", "S", "R"]);
const SELECTION_RULES = new Set(["fastest", "representative", "manual"]);
export const MAX_TELEMETRY_SERIES = 22;

function positiveInteger(value, field, { optional = false } = {}) {
  if ((value == null || value === "") && optional) return null;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0) throw new TypeError(`${field} must be a positive integer`);
  return parsed;
}

export function canonicalEventKey(value) {
  if (typeof value !== "string" || !value.trim()) throw new TypeError("eventKey is required");
  return value.normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

export function canonicalSessionCode(value) {
  const raw = String(value || "").trim().toUpperCase();
  const code = SESSION_ALIASES[raw] || raw;
  if (!SESSION_CODES.has(code)) throw new TypeError(`Unsupported session code: ${value}`);
  return code;
}

export function canonicalSessionRef(value) {
  if (!value || typeof value !== "object") throw new TypeError("sessionRef must be an object");
  return {
    year: positiveInteger(value.year, "year"),
    eventKey: canonicalEventKey(value.eventKey),
    round: positiveInteger(value.round, "round", { optional: true }),
    session: canonicalSessionCode(value.session),
  };
}

export function canonicalLapRef(value) {
  if (!value || typeof value !== "object") throw new TypeError("lapRef must be an object");
  const sessionRef = canonicalSessionRef(value.sessionRef || value);
  const driver = String(value.driver || "").trim().toUpperCase();
  if (!driver) throw new TypeError("driver is required");
  const selectionRule = String(value.selectionRule || "fastest").trim().toLowerCase();
  if (!SELECTION_RULES.has(selectionRule)) throw new TypeError(`Unsupported selection rule: ${selectionRule}`);
  const lapNumber = positiveInteger(value.lapNumber, "lapNumber", { optional: selectionRule !== "manual" });
  if (selectionRule !== "manual" && lapNumber != null) {
    throw new TypeError("lapNumber is only valid for manual selection");
  }
  return { sessionRef, driver, lapNumber, selectionRule };
}

export function canonicalTelemetryComparison(value) {
  if (!value || typeof value !== "object") return null;
  const comparisons = Array.isArray(value.comparisons) ? value.comparisons.map(canonicalLapRef) : [];
  // A single selected lap is a complete analysis, so a comparison with no
  // comparisons is valid state. Requiring a second lap here was a leftover from
  // before single-lap telemetry existed, and it silently stopped one-lap
  // selections from ever reaching the URL.
  if (!value.reference) return null;
  if (1 + comparisons.length > MAX_TELEMETRY_SERIES) {
    throw new TypeError(`A comparison supports at most ${MAX_TELEMETRY_SERIES} series`);
  }
  return { reference: canonicalLapRef(value.reference), comparisons };
}

export function serializeTelemetryComparison(value) {
  const canonical = canonicalTelemetryComparison(value);
  return canonical ? JSON.stringify(canonical) : null;
}

export function deserializeTelemetryComparison(value) {
  if (!value) return null;
  try {
    return canonicalTelemetryComparison(JSON.parse(value));
  } catch {
    return null;
  }
}

export function comparisonAnchoredToSession(value, { year, round, session }) {
  const refs = [value?.reference, ...(value?.comparisons || [])]
    .map((lapRef) => lapRef?.sessionRef)
    .filter(Boolean);
  if (!refs.length) return true;
  const code = canonicalSessionCode(session);
  return refs.some((anchor) => anchor.year === Number(year)
    && (anchor.round == null || anchor.round === Number(round))
    && anchor.session === code);
}
