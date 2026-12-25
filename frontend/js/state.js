/* Application state and the contextual navigation model.
 *
 * The navigation is derived from the loaded session, not hard-coded: a practice
 * session never offers race-only tools, and a race never offers a practice-only
 * long-run projection. Nothing renders a "load a race to use this" placeholder,
 * because the tab that would need one is simply not shown.
 */
import {
  canonicalLapRef, deserializeTelemetryComparison, serializeTelemetryComparison,
} from "./telemetryState.js";


export const state = {
  context: "session",     // "session" | "season"
  section: null,
  year: null,
  round: null,
  session: null,
  base: "",               // query string shared by every session request
  event: null,
  events: [],
  seasonStatus: null,     // "upcoming" | "running" | "done", from the calendar
  seasons: [],
  meta: null,             // event/session metadata from the overview payload
  kind: null,             // "practice" | "quali" | "race"
  loaded: false,
  telemetryComparison: null, // Canonical LapRefs; populated by URL/developer path in Phase 1.
  // An exact LapRef handed to Energy by another surface (lap discovery, ideal
  // lap). Energy consumes it instead of picking its own default, which is what
  // makes "Open in Energy" mean this lap rather than this driver's fastest.
  energyLapRef: null,
  // Which analysis tab the telemetry workspace should open on. Driving, braking
  // and dynamics are tabs of that workspace, not sections of their own, so
  // "open in Frenada" is a telemetry navigation with a tab attached.
  telemetryTab: null,
  // A distance window handed from the telemetry range bar to the section
  // ranking: {start, end, domain, session}. Consumed once by Sectores, like
  // energyLapRef, so it answers "rank THIS stretch" and then gets out of the way.
  sectionRange: null,
};

export const SESSION_LABELS = {
  "Practice 1": "FP1", "Practice 2": "FP2", "Practice 3": "FP3",
  Qualifying: "Q", Sprint: "S", "Sprint Qualifying": "SQ", "Sprint Shootout": "SQ", Race: "R",
};
export const SESSION_DISPLAY = {
  FP1: "Practice 1", FP2: "Practice 2", FP3: "Practice 3",
  Q: "Qualifying", SQ: "Sprint Qualifying", S: "Sprint", R: "Race",
};
export const SESSION_SHORT = {
  FP1: "FP1", FP2: "FP2", FP3: "FP3", Q: "QUALI", SQ: "SQ", S: "SPRINT", R: "RACE",
};

/** Which section families exist for each kind of session (spec-driven order). */
const SESSION_SECTIONS = {
  practice: ["overview", "laps", "pace", "sectors", "telemetry", "energy", "tyres"],
  quali: ["overview", "laps", "pace", "sectors", "telemetry", "energy", "tyres"],
  race: ["overview", "race", "laps", "strategy", "pace", "sectors", "telemetry", "energy"],
};

/* The energy model transcribes ONE rule set. A 2025 car has a different power
   unit, a different Energy Store window and no 350 kW MGU-K, so offering the
   tab for it would promise an analysis the backend correctly refuses to give. */
const ENERGY_FIRST_YEAR = 2026;

export const SECTION_LABELS = {
  overview: "Overview",
  laps: "Laps",
  pace: "Pace",
  sectors: "Sectors and speed",
  telemetry: "Telemetry",
  energy: "Energy",
  tyres: "Tyres",
  race: "Race",
  strategy: "Strategy",
};

export const SEASON_SECTIONS = ["standings", "calendar", "championship", "simulator", "development", "h2h", "ranking", "season"];
export const SEASON_LABELS = {
  standings: "Standings",
  calendar: "Calendar",
  championship: "Championship",
  simulator: "Simulator",
  development: "Development",
  h2h: "Head to head",
  ranking: "Ranking",
  season: "Overview",
};

export function sessionKind(code) {
  const c = String(code || "").toUpperCase();
  if (c === "R" || c === "S") return "race";
  if (c === "Q" || c === "SQ") return "quali";
  return "practice";
}

export function sectionsFor(kind) {
  return SESSION_SECTIONS[kind] || SESSION_SECTIONS.practice;
}

export function currentSections() {
  // A season nobody has raced in yet has a calendar and nothing else.
  if (state.context === "season") {
    return state.seasonStatus === "upcoming" ? ["calendar"] : SEASON_SECTIONS;
  }
  if (!state.loaded) return [];
  const sections = sectionsFor(state.kind);
  if (!state.year || state.year < ENERGY_FIRST_YEAR) {
    return sections.filter((s) => s !== "energy");
  }
  return sections;
}

export function labelFor(section) {
  return state.context === "season" ? SEASON_LABELS[section] : SECTION_LABELS[section];
}

/** Context object every export uses to name files and title social cards. */
export function exportContext() {
  const meta = state.meta;
  return {
    event: meta?.event || state.event?.name || "",
    session: meta?.sessionLabel || SESSION_DISPLAY[state.session] || state.session || "",
    year: state.year,
  };
}

/* ---------------- URL sync ----------------
   The address bar always describes what is on screen, so a view can be shared
   or reloaded and come back to the same place. */
export function readUrl() {
  const params = new URLSearchParams(location.hash.slice(1));
  return {
    context: params.get("c") || "session",
    year: params.get("y") ? Number(params.get("y")) : null,
    round: params.get("r") ? Number(params.get("r")) : null,
    session: params.get("s") || null,
    section: params.get("v") || null,
    telemetryComparison: deserializeTelemetryComparison(params.get("tc")),
    energyLapRef: deserializeLapRef(params.get("el")),
    telemetryTab: params.get("tt") || null,
  };
}

/** One exact LapRef in the address bar, so "open in" survives a refresh. */
export function serializeLapRef(lapRef) {
  if (!lapRef) return "";
  try { return JSON.stringify(canonicalLapRef(lapRef)); } catch { return ""; }
}

export function deserializeLapRef(value) {
  if (!value) return null;
  try { return canonicalLapRef(JSON.parse(value)); } catch { return null; }
}

/**
 * Describe what is on screen in the address bar.
 *
 * @param {object} options
 *   push  true writes a new history entry, so Back returns to the previous
 *         place. Reserved for the things that ARE places — a section, a
 *         session, a context. Everything else (a lap picked, a tab, a range)
 *         refines the current place and replaces, or Back would walk through
 *         every control the user touched instead of where they have been.
 */
export function writeUrl({ push = false } = {}) {
  const params = new URLSearchParams();
  params.set("c", state.context);
  if (state.context === "session") {
    if (state.year) params.set("y", state.year);
    if (state.round) params.set("r", state.round);
    if (state.session) params.set("s", state.session);
  } else if (state.year) {
    params.set("y", state.year);
  }
  if (state.section) params.set("v", state.section);
  const telemetryState = serializeTelemetryComparison(state.telemetryComparison);
  if (telemetryState) params.set("tc", telemetryState);
  const energyLap = serializeLapRef(state.energyLapRef);
  if (energyLap) params.set("el", energyLap);
  if (state.telemetryTab) params.set("tt", state.telemetryTab);
  const next = `#${params.toString()}`;
  if (location.hash === next) return;
  if (push) history.pushState(null, "", next);
  else history.replaceState(null, "", next);
}
