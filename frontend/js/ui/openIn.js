/* "Abrir en…" — one navigation primitive, driven by an exact LapRef.
 *
 * Every surface that can select a lap (lap discovery, ideal lap, and later the
 * race trace) uses this instead of growing its own set of buttons. It takes a
 * canonical LapRef and answers two questions: which tools can honour THIS lap,
 * and what happens when one is chosen.
 *
 * The rule that matters is that a destination is enabled only when it will
 * analyse the exact lap it was handed. A tool that would quietly fall back to
 * the driver's fastest lap is reported as unavailable, with the reason, rather
 * than offered and allowed to change the answer.
 */

import { el, mount } from "../dom.js";
import { state, writeUrl } from "../state.js";
import {
  canonicalEventKey, canonicalLapRef, canonicalTelemetryComparison,
} from "../telemetryState.js";
import { sessionKey, sourceKey } from "../telemetryModel.js";

/* The energy model transcribes one rule set. Offering the tool for another
   season would promise an analysis the backend correctly refuses to give. */
const ENERGY_FIRST_YEAR = 2026;

/* Car telemetry exists in the F1 feed from 2018. Braking, corner and dynamics
   figures are all derived from it, so before that season there is nothing to
   derive them from — an empty analysis, not a slow one. */
const TELEMETRY_FIRST_YEAR = 2018;

/**
 * Which tools can analyse this exact lap.
 *
 * @param {object} lapRef canonical LapRef
 * @param {object} context
 *   currentSession  {year, round, session} the session on screen
 *   energyAvailable optional (driver) => {available, reason} from the cheap
 *                   energy roster. Never runs a solve.
 */
export function destinationsFor(lapRef, { currentSession, energyAvailable } = {}) {
  const ref = canonicalLapRef(lapRef);
  const isCurrentSession = currentSession
    ? sessionKey(ref.sessionRef) === sessionKey(currentSession)
    : true;

  const energy = energyReason(ref, energyAvailable);

  return [
    {
      id: "telemetry",
      label: "Telemetry",
      // Telemetry takes any lap from any season, as one series or many.
      enabled: true,
      reason: null,
    },
    {
      id: "energy",
      label: "Energy",
      enabled: energy === null,
      reason: energy,
    },
    /* Braking, corner and dynamics analysis are tabs of the telemetry
       workspace, and that workspace now feeds them from LapAnalysisService,
       which resolves a LapRef from any season and analyses that exact lap.
       Being from another season is therefore no longer a reason to refuse.
       What remains is stated below, and what is NOT cheaply knowable here —
       whether this particular lap has a usable brake channel, whether the
       circuit published corner geometry that season — is deliberately left to
       the tab, which reports it per series with the real reason. Guessing at it
       from a LapRef would only produce a less precise refusal. */
    ...["driving", "corners", "dynamics"].map((id) => {
      const reason = analysisReason(ref, isCurrentSession ? null : currentSession);
      return {
        id,
        label: { driving: "Braking", corners: "Corners", dynamics: "Dynamics" }[id],
        tab: TELEMETRY_TABS[id],
        enabled: reason === null,
        reason,
      };
    }),
  ];
}

/**
 * Why the analytical tabs could not honour this lap, or null.
 *
 * `currentSession` is passed only for a lap from somewhere else — a lap from
 * the session on screen has nothing left to check.
 */
function analysisReason(ref, currentSession) {
  const year = Number(ref.sessionRef.year);
  if (year < TELEMETRY_FIRST_YEAR) {
    return `Not available · ${year} published no car telemetry`;
  }
  if (!currentSession) return null;
  let anchor;
  try {
    anchor = canonicalEventKey(currentSession.eventKey);
  } catch {
    // No usable anchor means no evidence of a conflict, so nothing is refused.
    return null;
  }
  /* One workspace, one circuit. Corner numbers mean the reference series'
     geometry and the historical picker pins the event for that reason, so a lap
     from a different circuit would be analysed against a track it never ran. */
  if (ref.sessionRef.eventKey !== anchor) {
    return `Not available · the workspace is pinned to ${anchor}, not to ${ref.sessionRef.eventKey}`;
  }
  return null;
}

function energyReason(ref, energyAvailable) {
  if (Number(ref.sessionRef.year) < ENERGY_FIRST_YEAR) {
    return `Not available · the ${ref.sessionRef.year} season is not supported`;
  }
  if (typeof energyAvailable === "function") {
    const verdict = energyAvailable(ref.driver);
    // The roster is a cheap INPUT check, so consulting it here costs nothing.
    if (verdict && verdict.available === false) {
      return `Not available · ${verdict.reason || "data is missing"}`;
    }
  }
  return null;
}

/**
 * Send an exact lap to Telemetry as a single series.
 * Comparison stays optional — nothing is added alongside it.
 */
export function openInTelemetry(lapRef, navigate) {
  const ref = canonicalLapRef(lapRef);
  state.telemetryComparison = canonicalTelemetryComparison({ reference: ref, comparisons: [] });
  state.telemetryTab = "compare";
  writeUrl();
  return navigate("telemetry");
}

/**
 * Add an exact lap to the comparison already on screen, leaving the existing
 * reference where it is. Returns false when the lap is already present.
 */
export function addToComparison(lapRef, navigate) {
  const ref = canonicalLapRef(lapRef);
  const current = state.telemetryComparison;
  if (!current) return openInTelemetry(ref, navigate);

  /* Two selections are the same selection only when they are the same LAP.
     Keying this on session + driver refused ALO's lap 8 because ALO's lap 5 was
     already there, which is precisely the comparison a qualifying session is
     for. Only a true duplicate is refused. */
  const existing = [current.reference, ...(current.comparisons || [])];
  if (existing.some((item) => sourceKey(item) === sourceKey(ref))) return false;

  state.telemetryComparison = canonicalTelemetryComparison({
    // The reference is deliberately untouched: adding a second lap must not
    // change which lap the deltas are measured against.
    reference: current.reference,
    comparisons: [...(current.comparisons || []), ref],
  });
  writeUrl();
  return navigate("telemetry");
}

/** Send an exact lap to Energy. Energy consumes it instead of its own default. */
export function openInEnergy(lapRef, navigate) {
  state.energyLapRef = canonicalLapRef(lapRef);
  writeUrl();
  return navigate("energy");
}

/* Driving, braking and dynamics are TABS of the telemetry workspace, not
   sections of their own. Opening one is therefore a telemetry navigation that
   also says which tab to land on — navigating to "driving" as if it were a
   section reaches nothing. */
/* Where each analysis actually lives:
     Braking  -> braking overview + corner compare, in the Dynamics tab
     Curvas   -> the same corner-compare card
     Dynamics -> G-G and the rest of that tab
   Mapping "Frenada" to the driving tab would open a tab that does not contain
   the braking analysis, which is a different kind of wrong answer. */
const TELEMETRY_TABS = { driving: "dynamics", corners: "dynamics", dynamics: "dynamics" };

export function openInAnalysisTab(id, lapRef, navigate) {
  const tab = TELEMETRY_TABS[id];
  if (!tab) return navigate(id);
  const ref = canonicalLapRef(lapRef);
  // Keep an existing comparison if this lap is already part of it; otherwise
  // the tab would open against a selection the user did not choose.
  const current = state.telemetryComparison;
  const alreadySelected = current
    && [current.reference, ...(current.comparisons || [])].some((i) => sourceKey(i) === sourceKey(ref));
  if (!alreadySelected) {
    state.telemetryComparison = canonicalTelemetryComparison({ reference: ref, comparisons: [] });
  }
  state.telemetryTab = tab;
  writeUrl();
  return navigate("telemetry");
}

/**
 * The rendered control. `onAction` may intercept an id; anything it does not
 * handle falls through to the default navigation above.
 */
export function openInControl(lapRef, {
  navigate, currentSession, energyAvailable, onAction, compact = false,
} = {}) {
  const row = el("div.open-in", { class: compact ? "compact" : "" });
  const render = () => {
    const destinations = destinationsFor(lapRef, { currentSession, energyAvailable });
    mount(row,
      el("span.micro", {}, "Open in"),
      ...destinations.map((destination) => el("button.open-in-btn", {
        type: "button",
        disabled: !destination.enabled,
        dataset: { destination: destination.id },
        // A disabled destination says why, so the limitation is legible
        // instead of looking like a bug.
        title: destination.enabled
          ? `${destination.label} · ${lapLabel(lapRef)}`
          : `${destination.label} — ${destination.reason}`,
        "aria-label": destination.enabled
          ? `Open ${lapLabel(lapRef)} in ${destination.label}`
          : `${destination.label} not available: ${destination.reason}`,
        onclick: () => {
          if (!destination.enabled) return;
          if (onAction && onAction(destination.id, lapRef) === true) return;
          if (destination.id === "telemetry") openInTelemetry(lapRef, navigate);
          else if (destination.id === "energy") openInEnergy(lapRef, navigate);
          else openInAnalysisTab(destination.id, lapRef, navigate);
        },
      }, destination.label)));
  };
  render();
  return row;
}

export function lapLabel(lapRef) {
  const ref = canonicalLapRef(lapRef);
  const lap = Number.isInteger(ref.lapNumber) ? ` · L${ref.lapNumber}` : "";
  return `${ref.driver} · ${ref.sessionRef.year} ${ref.sessionRef.session}${lap}`;
}
