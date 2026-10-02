/* Lap discovery, Open-in and exact-LapRef navigation (Phase 3.5 D/E).
 *
 * The guarantee under test is that an exact lap stays exact. A lap selected in
 * one surface and opened in another must arrive as the lap that was chosen —
 * never as that driver's fastest, never as a driver with no lap at all.
 */

import rawAssert from "node:assert/strict";
import { readFile } from "node:fs/promises";

let checks = 0;
const assert = new Proxy(rawAssert, {
  apply(t, self, args) { checks += 1; return Reflect.apply(t, self, args); },
  get(t, prop) {
    const v = t[prop];
    if (typeof v !== "function") return v;
    return (...args) => { checks += 1; return v.apply(t, args); };
  },
});

/* ---- module graph, with the browser-only leaves stubbed ---- */
const read = (p) => readFile(new URL(p, import.meta.url), "utf8");
const dataUrl = (src) => `data:text/javascript;base64,${Buffer.from(src).toString("base64")}`;

const stateSrc = await read("../js/telemetryState.js");
const stateUrl = dataUrl(stateSrc);
const telemetryState = await import(stateUrl);

const modelSrc = (await read("../js/telemetryModel.js")).replace("./telemetryState.js", stateUrl);
const modelUrl = dataUrl(modelSrc);

/* A minimal stand-in for the app's state module and DOM helpers, so openIn.js
   can be exercised without a browser. */
const fakeState = {
  state: { year: 2026, round: 9, session: "Q", telemetryComparison: null, energyLapRef: null },
  writes: 0,
};
const stateStub = dataUrl(`
  export const state = ${JSON.stringify(fakeState.state)};
  export let writes = 0;
  export function writeUrl() { writes += 1; }
  export function writeCount() { return writes; }
`);
const domStub = dataUrl(`
  export function el() { return { append() {}, setAttribute() {} }; }
  export function mount() {}
`);

const openInSrc = (await read("../js/ui/openIn.js"))
  .replace("../dom.js", domStub)
  .replace("../state.js", stateStub)
  .replace("../telemetryState.js", stateUrl)
  .replace("../telemetryModel.js", modelUrl);
const openIn = await import(dataUrl(openInSrc));
const stubState = await import(stateStub);

const SESSION = { year: 2026, eventKey: "silverstone", round: 9, session: "Q" };
const lapRef = (driver, lapNumber, session = SESSION) => telemetryState.canonicalLapRef({
  sessionRef: session, driver, selectionRule: "manual", lapNumber,
});
const navigated = [];
const navigate = (section) => { navigated.push(section); return section; };

/* ---- single-lap state must be representable at all ------------------------
   This was the defect the workflow exposed: a comparison with no comparisons
   was rejected, so a one-lap selection could never reach the URL. */
const single = telemetryState.canonicalTelemetryComparison({
  reference: lapRef("ALO", 8), comparisons: [],
});
assert.ok(single, "one selected lap is valid comparison state");
assert.equal(single.comparisons.length, 0);
assert.equal(single.reference.driver, "ALO");
assert.equal(single.reference.lapNumber, 8);
const roundTripped = telemetryState.deserializeTelemetryComparison(
  telemetryState.serializeTelemetryComparison(single));
assert.deepEqual(roundTripped, single, "a single lap survives the URL round trip");
// A reference is still required: an empty selection is not state.
assert.equal(telemetryState.canonicalTelemetryComparison({ comparisons: [] }), null);

/* ---- opening one exact lap in Telemetry ---- */
stubState.state.telemetryComparison = null;
navigated.length = 0;
openIn.openInTelemetry(lapRef("ALO", 8), navigate);
assert.deepEqual(navigated, ["telemetry"]);
assert.equal(stubState.state.telemetryComparison.reference.driver, "ALO");
assert.equal(stubState.state.telemetryComparison.reference.lapNumber, 8);
assert.equal(stubState.state.telemetryComparison.reference.selectionRule, "manual");
// One series, deliberately: no opponent is added alongside it.
assert.equal(stubState.state.telemetryComparison.comparisons.length, 0);

/* ---- adding a comparison keeps the original reference ---- */
navigated.length = 0;
openIn.addToComparison(lapRef("NOR", 2), navigate);
assert.deepEqual(navigated, ["telemetry"]);
const after = stubState.state.telemetryComparison;
assert.equal(after.reference.driver, "ALO", "the reference must not move");
assert.equal(after.reference.lapNumber, 8);
assert.equal(after.comparisons.length, 1);
assert.equal(after.comparisons[0].driver, "NOR");
assert.equal(after.comparisons[0].lapNumber, 2);

// Adding a third keeps both the reference and the earlier comparison.
openIn.addToComparison(lapRef("VER", 15), navigate);
assert.equal(stubState.state.telemetryComparison.reference.driver, "ALO");
assert.deepEqual(
  stubState.state.telemetryComparison.comparisons.map((c) => `${c.driver}:${c.lapNumber}`),
  ["NOR:2", "VER:15"]);

/* A second lap of a driver already present is a second SELECTION, not a
   duplicate. Refusing it — which is what keying identity on session + driver
   did — blocked the comparison a qualifying session exists for. */
const beforeSecondLap = stubState.state.telemetryComparison.comparisons.length;
assert.notEqual(openIn.addToComparison(lapRef("NOR", 7), navigate), false,
  "NOR's lap 7 is not NOR's lap 2");
assert.equal(stubState.state.telemetryComparison.comparisons.length, beforeSecondLap + 1);
assert.deepEqual(
  stubState.state.telemetryComparison.comparisons.map((c) => `${c.driver}:${c.lapNumber}`),
  ["NOR:2", "VER:15", "NOR:7"], "both NOR laps stand");

// The exact same lap twice IS one selection, and the second is refused.
const beforeDuplicate = stubState.state.telemetryComparison.comparisons.length;
assert.equal(openIn.addToComparison(lapRef("NOR", 7), navigate), false,
  "the same exact lap is not added twice");
assert.equal(stubState.state.telemetryComparison.comparisons.length, beforeDuplicate);
// The reference is a selection too: re-adding it is also a duplicate.
assert.equal(openIn.addToComparison(lapRef("ALO", 8), navigate), false);

/* ---- opening an exact lap in Energy ---- */
navigated.length = 0;
stubState.state.energyLapRef = null;
openIn.openInEnergy(lapRef("ALO", 4), navigate);
assert.deepEqual(navigated, ["energy"]);
assert.equal(stubState.state.energyLapRef.driver, "ALO");
assert.equal(stubState.state.energyLapRef.lapNumber, 4, "the exact lap, not the fastest");
assert.equal(stubState.state.energyLapRef.selectionRule, "manual");

/* ---- which destinations may claim to honour a lap ---- */
const byId = (list) => Object.fromEntries(list.map((d) => [d.id, d]));

// A current-session 2026 lap: every tool can take it.
const current = byId(openIn.destinationsFor(lapRef("ALO", 8), { currentSession: SESSION }));
for (const id of ["telemetry", "energy", "driving", "corners", "dynamics"]) {
  assert.equal(current[id].enabled, true, `${id} should accept a current-session lap`);
  assert.equal(current[id].reason, null);
}

/* A historical lap at the SAME circuit. The analytical tabs are fed by
   LapAnalysisService, which resolves any season's LapRef, so being historical
   is no longer a reason to refuse — and the old "disponible al ampliar el
   historical analysis" text must not come back. */
const HIST = { year: 2024, eventKey: "silverstone", round: 12, session: "Q" };
const historical = byId(openIn.destinationsFor(lapRef("ALO", 18, HIST), { currentSession: SESSION }));
assert.equal(historical.telemetry.enabled, true, "telemetry is cross-season");
for (const id of ["driving", "corners", "dynamics"]) {
  assert.equal(historical[id].enabled, true, `${id} honours a historical lap at this circuit`);
  assert.equal(historical[id].reason, null);
}
assert.doesNotMatch(await read("../js/ui/openIn.js"), /Disponible al ampliar/,
  "the stale historical gate is gone, not merely bypassed");
// Energy refuses a season its model does not transcribe, and says which.
assert.equal(historical.energy.enabled, false);
assert.match(historical.energy.reason, /2024/);

/* The gate that DOES survive is the circuit. One workspace analyses one track,
   so a lap from somewhere else is refused with the anchor named — never
   silently re-pointed at the circuit on screen. */
const ELSEWHERE = { year: 2025, eventKey: "monza", round: 16, session: "Q" };
const foreign = byId(openIn.destinationsFor(lapRef("ALO", 12, ELSEWHERE), { currentSession: SESSION }));
for (const id of ["driving", "corners", "dynamics"]) {
  assert.equal(foreign[id].enabled, false, `${id} cannot analyse a lap from another circuit`);
  assert.match(foreign[id].reason, /silverstone/);
  assert.match(foreign[id].reason, /monza/);
}

// And the season before car telemetry existed, which no analysis can derive.
const PRE_TELEMETRY = { year: 2017, eventKey: "silverstone", round: 10, session: "Q" };
const ancient = byId(openIn.destinationsFor(lapRef("ALO", 20, PRE_TELEMETRY), { currentSession: SESSION }));
for (const id of ["driving", "corners", "dynamics"]) {
  assert.equal(ancient[id].enabled, false, `${id} has no telemetry to read in 2017`);
  assert.match(ancient[id].reason, /2017/);
}

/* Every enabled analytical destination lands on a telemetry tab that exists.
   Naming a tab the workspace does not have would open the workspace on its
   default tab and look like the lap had been ignored. */
const WORKSPACE_TABS = new Set(["compare", "driving", "dynamics"]);
for (const id of ["driving", "corners", "dynamics"]) {
  assert.ok(WORKSPACE_TABS.has(historical[id].tab), `${id} names a real workspace tab`);
  assert.ok(WORKSPACE_TABS.has(current[id].tab));
}

/* Opening a historical lap in an analytical tab must carry THAT lap. This is
   the direct historical Open-in workflow: no comparison is built first. */
for (const [id, expectedTab] of [["driving", "dynamics"], ["corners", "dynamics"], ["dynamics", "dynamics"]]) {
  stubState.state.telemetryComparison = null;
  stubState.state.telemetryTab = null;
  navigated.length = 0;
  openIn.openInAnalysisTab(id, lapRef("ALO", 18, HIST), navigate);
  assert.deepEqual(navigated, ["telemetry"], `${id} navigates to the telemetry workspace`);
  assert.equal(stubState.state.telemetryTab, expectedTab, `${id} asks for the ${expectedTab} tab`);
  const opened = stubState.state.telemetryComparison;
  assert.equal(opened.reference.sessionRef.year, 2024, `${id} keeps the historical season`);
  assert.equal(opened.reference.sessionRef.eventKey, "silverstone");
  assert.equal(opened.reference.driver, "ALO");
  assert.equal(opened.reference.lapNumber, 18, `${id} keeps the exact lap`);
  assert.equal(opened.reference.selectionRule, "manual", `${id} does not relax the rule to fastest`);
  assert.equal(opened.comparisons.length, 0, `${id} builds no comparison of its own`);
}

// A driver the cheap roster marked unusable is offered as unavailable, not hidden.
const roster = (driver) => (driver === "HAM"
  ? { available: false, reason: "Brake data is missing" }
  : { available: true, reason: null });
const gated = byId(openIn.destinationsFor(lapRef("HAM", 6), {
  currentSession: SESSION, energyAvailable: roster,
}));
assert.equal(gated.energy.enabled, false);
assert.match(gated.energy.reason, /Brake data is missing/);
assert.equal(byId(openIn.destinationsFor(lapRef("ALO", 8), {
  currentSession: SESSION, energyAvailable: roster,
})).energy.enabled, true);

/* ---- the label carries the identity, not just the driver ---- */
assert.equal(openIn.lapLabel(lapRef("ALO", 8)), "ALO · 2026 Q · V8");
assert.equal(openIn.lapLabel(lapRef("ALO", 18, HIST)), "ALO · 2024 Q · V18");

/* ---- lap discovery builds canonical identities, not driver strings ---- */
const model = await import(modelUrl);
const discovered = lapRef("ALO", 8);
assert.equal(model.resolvedSeriesId(discovered, 8), "2026:silverstone:r9:Q:ALO:8");
// The identity keeps every field a historical lap would need.
assert.deepEqual(Object.keys(discovered.sessionRef).sort(),
  ["eventKey", "round", "session", "year"]);

/* ---- the discovery view does not invent its own state names ---- */
const lapsSrc = await read("../js/views/laps.js");
for (const forbidden of ["heatmapSelectedDriver", "energyDriverFromHeatmap", "idealLapDriverSelection"]) {
  assert.doesNotMatch(lapsSrc, new RegExp(forbidden), `${forbidden} duplicates canonical state`);
}
assert.match(lapsSrc, /canonicalLapRef/, "selection is built as a canonical LapRef");
// Ideal lap is surfaced, never recomputed in the browser.
assert.doesNotMatch(lapsSrc, /best\s*S1|Math\.min\(.*sector/i);
assert.match(lapsSrc, /api\.idealLap/);
// And it must not manufacture a telemetry trace from sector times.
for (const forbidden of ["stitch", "syntheticLap", "fakeTrace"]) {
  assert.doesNotMatch(lapsSrc, new RegExp(forbidden, "i"));
}

/* ---- energy consumes a handover exactly once ---- */
const energySrc = await read("../js/views/energy.js");
assert.match(energySrc, /state\.energyLapRef/, "energy reads the handover");
assert.match(energySrc, /energySel\.rule = "manual"/, "a handover is an exact lap");
assert.match(energySrc, /state\.energyLapRef = null/, "and is cleared once consumed");
// The ranking must not run on arrival.
assert.match(energySrc, /mountRankingLauncher/);
assert.doesNotMatch(energySrc, /loadRanking\(rankSlot, trackChart\),\n\s*\];/);

console.log(`lap navigation: ${checks} checks passed`);
