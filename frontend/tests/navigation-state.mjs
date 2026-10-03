/* Where you are, and what survives getting there.
 *
 * The UX pass rests on three promises that are easy to break by accident:
 * a session you come back to still holds the laps you had chosen, Back is a
 * step backwards rather than a way out of the app, and a section render that is
 * already on its way cannot paint itself over the one you asked for next.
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

const read = (p) => readFile(new URL(p, import.meta.url), "utf8");

/* ---- what a session is left in the middle of ---------------------------- */
const memory = await import("../js/sessionMemory.js");

const comparison = (driver, lapNumber) => ({
  reference: {
    sessionRef: { year: 2026, eventKey: "silverstone", round: 9, session: "Q" },
    driver,
    lapNumber,
    selectionRule: "manual",
  },
  comparisons: [],
});

memory.forgetAll();
const inQ = { loaded: true, year: 2026, round: 9, session: "Q" };
memory.rememberComparison(inQ, comparison("ANT", 5));

// The round trip that used to destroy a selection: leave Q for R, come back.
assert.equal(memory.recallComparison(2026, 9, "R"), null, "the race never inherits qualifying's laps");
const back = memory.recallComparison(2026, 9, "Q");
assert.equal(back.reference.driver, "ANT");
assert.equal(back.reference.lapNumber, 5, "the exact lap comes back, not the driver's fastest");
assert.equal(back.reference.selectionRule, "manual");

// Session codes are compared case-insensitively, so a lowercase URL still hits.
assert.equal(memory.recallComparison(2026, 9, "q").reference.lapNumber, 5);
// A different season at the same round number is a different session.
assert.equal(memory.recallComparison(2025, 9, "Q"), null);

/* A session that never loaded has nothing to park: remembering it would let a
   half-built state be handed back as if the user had chosen it. */
memory.forgetAll();
memory.rememberComparison({ loaded: false, year: 2026, round: 9, session: "Q" }, comparison("ANT", 5));
assert.equal(memory.recallComparison(2026, 9, "Q"), null);
memory.rememberComparison(inQ, null);
assert.equal(memory.recallComparison(2026, 9, "Q"), null, "nothing selected parks nothing");

/* Bounded. This is a cache of intent for a long-lived tab, not a log. */
memory.forgetAll();
for (let round = 1; round <= 12; round += 1) {
  memory.rememberComparison({ loaded: true, year: 2026, round, session: "Q" }, comparison("ALO", round));
}
const survivors = [];
for (let round = 1; round <= 12; round += 1) {
  if (memory.recallComparison(2026, round, "Q")) survivors.push(round);
}
assert.equal(survivors.length, 8, "the map is capped");
assert.deepEqual(survivors, [5, 6, 7, 8, 9, 10, 11, 12], "the oldest are the ones dropped");

/* Recall is a use, so a session the user keeps returning to outlives newer
   ones rather than being evicted underneath them. */
memory.forgetAll();
for (const round of [1, 2, 3, 4, 5, 6, 7, 8]) {
  memory.rememberComparison({ loaded: true, year: 2026, round, session: "Q" }, comparison("ALO", round));
}
memory.recallComparison(2026, 1, "Q");
memory.rememberComparison({ loaded: true, year: 2026, round: 9, session: "Q" }, comparison("ALO", 9));
assert.ok(memory.recallComparison(2026, 1, "Q"), "the session being returned to is kept");
assert.equal(memory.recallComparison(2026, 2, "Q"), null, "the untouched one goes instead");

/* ---- Back is a step back, not a way out --------------------------------- */
const stateSrc = await read("../js/state.js");
assert.match(stateSrc, /export function writeUrl\(\{ push = false \} = \{\}\)/,
  "writeUrl chooses between pushing and replacing");
assert.match(stateSrc, /if \(push\) history\.pushState/, "a place pushes");
assert.match(stateSrc, /else history\.replaceState/, "a refinement replaces");

const mainSrc = await read("../js/main.js");
assert.match(mainSrc, /window\.addEventListener\("popstate"/,
  "Back has to be handled, or it leaves the application");
assert.match(mainSrc, /async function restoreFromUrl\(\)/);
/* Restoring must not re-push what it just came back to, or Forward is lost and
   Back walks in place. */
assert.match(mainSrc, /await navigate\(url\.section, \{ push: false \}\)/);
assert.match(mainSrc, /await loadSession\(url\.section, \{ push: false \}\)/);
/* A Back within one loaded session is a re-render, never a session reload. */
const restore = mainSrc.split("async function restoreFromUrl")[1].split("\nasync function")[0];
assert.match(restore, /const sameSession/);
assert.match(restore, /if \(sameSession\)/, "the same session short-circuits before any load");

/* ---- one render at a time ----------------------------------------------- */
const renderBody = mainSrc.split("async function renderSection")[1].split("\nfunction ")[0];
assert.match(renderBody, /const token = \+\+renderToken/, "each render is numbered");
/* The module load and the failure path both check they are still the current
   render before touching the shared view node. */
assert.ok((renderBody.match(/token !== renderToken/g) || []).length >= 2,
  "an await is followed by a check that this render is still the current one");
assert.match(renderBody, /const render = await loader\(\);\s*\r?\n\s*if \(token !== renderToken\) return;/,
  "a module that arrives late does not get to mount");
/* And the view itself is rendered into a host owned by THIS render, so a view
   that finishes after a newer one started writes into a detached node instead
   of over the section the user actually chose. */
assert.match(renderBody, /const host = el\("div"\);\s*\r?\n\s*mount\(nodes\.view, host\);\s*\r?\n\s*await render\(host,/,
  "each render owns the node it paints into");
/* The teardown happens after the module is in hand, so a section that is
   already downloaded swaps in place instead of flashing an empty page. */
assert.match(renderBody, /if \(token !== renderToken\) return;\s*\r?\n\s*disposeCharts\(\);/,
  "nothing is torn down until the replacement is in hand and still wanted");

/* ---- re-selecting the session on screen is not a load -------------------- */
const loadBody = mainSrc.split("async function loadSession")[1].split("/* ---------------- Context header")[0];
assert.match(loadBody, /state\.year === year && state\.round === round && state\.session === code/,
  "the session already open is recognised");
assert.match(loadBody, /rememberComparison\(state, state\.telemetryComparison\)/,
  "the outgoing session's selection is parked before it is replaced");
assert.match(loadBody, /recallComparison\(year, round, code\)/,
  "and the incoming session's is offered back");
/* The section you are in survives a session change when it exists there. */
assert.match(mainSrc, /function sectionToOpen\(preferredSection\)/);
assert.match(mainSrc, /\[preferredSection, state\.section\]\.find/,
  "the open section is preferred over falling back to the first one");

/* ---- honest loading ------------------------------------------------------ */
assert.doesNotMatch(loadBody, /setInterval/,
  "no step advances on a timer: that is a progress bar that measures nothing");
assert.match(loadBody, /steps\.setStep\(1\)/, "the second step waits for the first to finish");

/* ---- the response cache is bounded --------------------------------------- */
const apiSrc = await read("../js/api.js");
assert.match(apiSrc, /const CACHE_MAX = \d+/, "the cache has a cap");
assert.match(apiSrc, /while \(cache\.size > CACHE_MAX\) cache\.delete\(cache\.keys\(\)\.next\(\)\.value\)/,
  "and evicts least-recently-used beyond it");
/* A refusal is an answer and is worth not re-asking for; a failure to answer
   is not, and retrying it has to stay possible. */
assert.match(apiSrc, /const NEGATIVE_STATUS = new Set\(\[404, 422\]\)/);
assert.match(apiSrc, /NEGATIVE_TTL_MS/, "a refusal is remembered only briefly");
const negSet = apiSrc.split("function negativeSet")[1].split("\n}")[0];
assert.match(negSet, /if \(!NEGATIVE_STATUS\.has\(error\?\.status\)\) return/,
  "a 5xx or a dropped connection is never cached as an answer");

/* ---- the telemetry tab is part of where you are -------------------------- */
const controllerSrc = await read("../js/telemetryController.js");
assert.match(controllerSrc, /state\.telemetryTab = id;/, "choosing a tab records it");
assert.doesNotMatch(controllerSrc, /const requestedTab = state\.telemetryTab;\s*\r?\n\s*state\.telemetryTab = null;/,
  "and it is no longer thrown away the moment it is read");
assert.match(controllerSrc, /comparePane\.classList\.toggle\("hidden", activeTab !== "compare"\)/,
  "arriving straight on an analytical tab hides the comparison pane too");

/* ---- the window you were looking through -------------------------------- */
memory.forgetRanges();
memory.rememberRange("silverstone", [2200, 3620], 5891);
assert.deepEqual(memory.recallRange("silverstone", 5891), [2200, 3620],
  "the same circuit gets its window back");
assert.equal(memory.recallRange("zandvoort", 4259), null,
  "another circuit starts from the whole lap");

/* The defect this keys against: Monza is within 1.7 % of Silverstone's length,
   so a range keyed on lap distance alone would have been handed straight over
   and pointed at a corner that only exists on the other track. */
memory.rememberRange("silverstone", [2200, 3620], 5891);
assert.equal(memory.recallRange("monza", 5793), null,
  "a circuit of nearly the same length is still a different circuit");

/* A genuine layout change at the SAME circuit drops the window rather than
   relocating it. */
memory.rememberRange("silverstone", [2200, 3620], 5891);
assert.equal(memory.recallRange("silverstone", 4300), null, "a new layout resets");
assert.equal(memory.recallRange("silverstone", 5891), null,
  "and the stale window is discarded, not kept for later");

// Re-measurement between sessions of the same weekend is not a layout change.
memory.rememberRange("silverstone", [2200, 3620], 5891);
assert.deepEqual(memory.recallRange("silverstone", 5900), [2200, 3620],
  "a few metres of measurement difference keeps the window");

// Junk in is not remembered, so nothing junk can come back out.
memory.forgetRanges();
memory.rememberRange("", [1, 2], 5000);
memory.rememberRange("spa", null, 7004);
memory.rememberRange("spa", [1, 2], 0);
assert.equal(memory.recallRange("spa", 7004), null);

/* Bounded, like the rest of this module. */
memory.forgetRanges();
for (let i = 1; i <= 12; i += 1) memory.rememberRange(`circuit-${i}`, [0, 100], 5000);
let keptRanges = 0;
for (let i = 1; i <= 12; i += 1) if (memory.recallRange(`circuit-${i}`, 5000)) keptRanges += 1;
assert.equal(keptRanges, 8, "the range map is capped too");

const workspaceSrc = await read("../js/telemetryWorkspace.js");
assert.match(workspaceSrc, /const circuitKey = data\.compatibility\?\.eventKey/,
  "the window is keyed by the circuit it is a window onto");
assert.match(workspaceSrc, /rememberRange\(circuitKey, normalized, lapDistance\)/,
  "every range change is parked, including an explicit reset back to the full lap");

/* ---- what is being analysed --------------------------------------------- */
const model = await import("../js/telemetryModel.js");
const lapRef = (driver, year, round, lapNumber) => ({
  sessionRef: { year, eventKey: "silverstone", round, session: "Q" },
  driver, lapNumber, selectionRule: "manual",
});
const entry = (driver, year, round, lap) => ({ lapRef: lapRef(driver, year, round, lap), lap });
const DOT = "\u00b7";

assert.equal(model.analysisSubject([entry("ALO", 2026, 9, 4)], { event: "Silverstone" }),
  `ALO ${DOT} Silverstone ${DOT} Q ${DOT} L4`, "one lap names the circuit");
assert.equal(
  model.analysisSubject([entry("ALO", 2026, 9, 4), entry("ALO", 2025, 12, 8)], { event: "Silverstone" }),
  `ALO L4 ${DOT} 2026 vs ALO L8 ${DOT} 2025`,
  "a comparison leads with what differs, and drops the circuit they share");
assert.equal(
  model.analysisSubject([entry("ALO", 2026, 9, 4), entry("ALO", 2025, 12, 8), entry("ALO", 2024, 12, 18)],
    { event: "Silverstone" }),
  `ALO L4 ${DOT} 2026 vs ALO L8 ${DOT} 2025 vs ALO L18 ${DOT} 2024`,
  "three laps of one driver stay three distinct laps");
// Long selections say how many are not shown rather than running off the line.
assert.match(model.analysisSubject(
  [entry("ALO", 2026, 9, 1), entry("ALO", 2025, 12, 2), entry("ALO", 2024, 12, 3), entry("NOR", 2026, 9, 4)],
  { event: "Silverstone" }), /\+1$/);
// A rule that has not resolved yet has no lap number, and none is invented.
assert.equal(model.analysisSubject([{
  lapRef: { sessionRef: { year: 2026, eventKey: "silverstone", round: 9, session: "Q" },
    driver: "ALO", lapNumber: null, selectionRule: "fastest" },
  lap: null,
}], { event: "Silverstone" }), `ALO ${DOT} Silverstone ${DOT} Q`);
assert.equal(model.analysisSubject([], { event: "Silverstone" }), null);
assert.equal(model.analysisSubject(null), null);

// It orients; it must never become a second way to change the selection.
const subjectBlock = controllerSrc.split("const subjectLine")[1].split("/* The pane")[0];
assert.doesNotMatch(subjectBlock, /onclick|addEventListener|<select/,
  "the subject line is not a control");

/* ---- Estado de conduccion reads the selected laps ------------------------ */
const drivingSrc = await read("../js/views/driving.js");
assert.doesNotMatch(drivingSrc, /api\.throttle/,
  "the card no longer asks the session for its own field of drivers");
assert.doesNotMatch(drivingSrc, /from "\.\.\/api\.js"/,
  "and needs no API client at all now");
assert.match(drivingSrc, /function renderDrivingState\(stateSlot, rankSlot, trackChart, analysis\)/,
  "it takes the normalized analysis model");
assert.match(drivingSrc, /drivingShares\(series, ui\.basis\)/,
  "shares come from the series, on the basis asked for");
assert.match(drivingSrc, /id: series\.id,/, "rows are keyed by the stable series ID");
/* The lap-selection controls are gone: the LapRef decided the lap, and a
   second control asking the session for "the fastest" would answer about laps
   nobody selected. */
const stateCardBlock = drivingSrc.split("function buildStateCard")[1].split("function stateTooltip")[0];
assert.doesNotMatch(stateCardBlock, /"fastest"|representative|median/,
  "no control re-picks the lap");
assert.match(stateCardBlock, /label: "Base"/, "the basis is still a real choice and is kept");

/* ---- G-G identity -------------------------------------------------------- */
const dynamicsSrc = await read("../js/views/dynamics.js");
const ggBlockSrc = dynamicsSrc.split("function ggBlock")[1];
assert.match(ggBlockSrc, /ui = \{ series: withG\.slice\(0, 3\)\.map\(\(d\) => d\.id\) \}/,
  "selection state holds series IDs");
assert.match(ggBlockSrc, /withG\.filter\(\(d\) => ui\.series\.includes\(d\.id\)\)/,
  "and filters by them");
assert.doesNotMatch(ggBlockSrc.split("function spec()")[1] || "", /id: d\.driver/,
  "the chart series identity is never the driver abbreviation");
assert.match(ggBlockSrc, /id: d\.id, label: seriesLabel\(d\)/,
  "the abbreviation survives only as part of a readable label");
assert.match(ggBlockSrc, /series_id: d\.id/, "and the export carries the identity too");

console.log(`navigation state: ${checks} checks passed`);
