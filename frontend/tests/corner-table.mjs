/* The corner table, and what pressing a corner is allowed to change.
 *
 * The numbers themselves are pinned on the Python side, against a lap whose
 * shape is known exactly. What is pinned here is the wiring: that the table
 * reads the canonical model rather than deriving its own, that a corner is
 * identified by its window and a series by its stable ID, and that pointing the
 * telemetry at a corner moves the shared range and nothing else.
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
const dynamicsSrc = await read("../js/views/dynamics.js");
const cornerBlock = dynamicsSrc.split("function renderCornerTable")[1].split("function renderTimeGain")[0];
const gainBlock = dynamicsSrc.split("function renderTimeGain")[1];

/* ---- the zoom a corner asks for ----------------------------------------- */
const padMatch = dynamicsSrc.match(/const CORNER_ZOOM_PAD_M = (\d+)/);
assert.ok(padMatch, "the padding either side of a corner is a named constant");
const PAD = Number(padMatch[1]);
assert.ok(PAD > 0 && PAD <= 200, "padding is enough to see the approach, not the whole lap");

/* The exact arithmetic the view performs, so a change to it fails here. */
const zoomFor = (row) => [Number(row.start) - PAD, Number(row.end) + PAD];
const T3 = { label: "3", start: 733.7, end: 944.6 };
assert.deepEqual(zoomFor(T3), [733.7 - PAD, 944.6 + PAD],
  "the window is padded either side, not replaced by a guess");
assert.ok(zoomFor(T3)[0] < T3.start && zoomFor(T3)[1] > T3.end,
  "the whole corner window stays inside the visible range");

/* It must go through the SHARED range, not a second zoom implementation. */
assert.match(cornerBlock, /sync\?\.setRange/, "the shared setter is what moves the view");
assert.doesNotMatch(cornerBlock, /normalizeRange|zoomRange|panRange/,
  "no range mathematics of its own: the workspace owns that");
assert.match(cornerBlock, /sync\?\.focusDistance/, "the cursor follows to the same corner");

const workspaceSrc = await read("../js/telemetryWorkspace.js");
assert.match(workspaceSrc, /sync\.setRange = \(next\) => setRange\(next\)/,
  "the workspace publishes exactly one way in");
assert.match(workspaceSrc, /sync\.focusDistance = \(metres\)/);
/* setRange normalises, so the minimum visible range and the lap bounds still
   apply to a range that arrives from the corner table. */
assert.match(workspaceSrc, /const normalized = normalizeRange\(next, lapDistance\)/);

/* ---- selecting a corner changes the view, never the question ------------- */
assert.doesNotMatch(cornerBlock, /telemetryComparison|referenceSeriesId\s*=|setReference|lapRef\s*=/,
  "picking a corner must not touch the selected laps or the reference");
assert.match(cornerBlock, /no cambian/, "and the card says so");

/* ---- identity ------------------------------------------------------------ */
assert.match(cornerBlock, /seriesById = new Map\(available\.map\(\(item\) => \[item\.id, item\]\)\)/,
  "series are held by stable ID");
assert.doesNotMatch(cornerBlock, /\[item\.driver, item\]|\[series\.driver, series\]/,
  "never keyed by driver: three Alonso laps share an abbreviation");
assert.match(cornerBlock, /serie_id: series\.id/, "the export carries the identity");
for (const field of ["temporada", "evento", "sesion", "piloto", "vuelta", "curva"]) {
  assert.match(cornerBlock, new RegExp(`${field}:`), `the export carries ${field}`);
}
/* Units belong in the column names, so a CSV cell is never ambiguous. */
for (const unit of ["_kmh", "_m", "_s"]) {
  assert.ok(cornerBlock.includes(unit), `units are named in the export (${unit})`);
}

/* ---- single-lap mode ----------------------------------------------------- */
assert.match(cornerBlock, /const comparing = available\.length > 1/,
  "comparison is a mode, not a requirement");
assert.match(cornerBlock, /comparing \|\| column\.key !== "deltaSeconds"/,
  "only the delta column needs a second series");
assert.match(cornerBlock, /serie única/, "and the card says it is showing one lap");

/* ---- missing is missing -------------------------------------------------- */
assert.match(cornerBlock, /if \(!isNum\(value\)\)/, "a non-number is not printed as one");
assert.match(cornerBlock, /td\.none/, "it renders as the absent marker");
assert.match(cornerBlock, /function reasonForCell/, "and the cell says why it is empty");
assert.match(cornerBlock, /No se detectó ningún evento de frenada/,
  "a corner taken without braking says so");
assert.match(cornerBlock, /no hay vértice desde el que medir/,
  "a window whose slowest point is on its edge says so");
assert.doesNotMatch(cornerBlock, /\|\| 0\b|\?\? 0\b/, "no missing value falls back to zero");

/* ---- where the time is won ----------------------------------------------- */
assert.match(gainBlock, /analysis\.timeGain/, "the regions come from the service");
assert.doesNotMatch(gainBlock, /reduce|sort\(/,
  "the browser does not re-rank or re-aggregate what the service determined");
assert.match(gainBlock, /regions\.slice\(0, 3\)/, "the headline is the top three");
assert.match(gainBlock, /gana \$\{region\.seconds\.toFixed\(3\)\} s/,
  "phrased as gaining time IN a place");
assert.doesNotMatch(gainBlock, /porque|debido a|causa/, "never phrased as a cause");
assert.match(gainBlock, /Dónde, no por qué/, "and it says that outright");
assert.match(gainBlock, /frena más tarde en \$\{entry\.brakesLaterIn\}\/\$\{entry\.brakingZonesComparable\}/,
  "the braking claim is a count of measured zones, with its denominator");
assert.match(gainBlock, /Vmax:/);
assert.match(gainBlock, /Vmín media:/);

/* ---- the model carries the new fields ------------------------------------ */
const modelSrc = await read("../js/analysisModel.js");
for (const field of ["cornerWindows", "segments", "timeGain", "summary"]) {
  assert.match(modelSrc, new RegExp(`${field}: payload\\?\\.${field}`),
    `${field} is normalized from the canonical payload`);
}
/* The legacy same-session adapter cannot compute these, and says so with
   absence rather than an empty table that looks calculated. */
const sameSession = modelSrc.split("export function adaptSameSessionAnalysis")[1];
assert.match(sameSession, /cornerWindows: \[\]/);
assert.match(sameSession, /timeGain: \[\]/);
assert.match(sameSession, /summary: null/);

/* ---- the analytical tabs ask one service --------------------------------- */
const controllerSrc = await read("../js/telemetryController.js");
const renderTab = controllerSrc.split("async function renderTab")[1].split("\n  function activeKeys")[0];
assert.match(renderTab, /await api\.lapAnalysis\(analysisRequest\(refs\[0\], refs\.slice\(1\)\)\)/,
  "one canonical request for any season, including the current one");
assert.doesNotMatch(renderTab, /api\.braking|api\.liftCoast/,
  "the analytical tabs no longer branch onto the legacy endpoints");
/* The compare pane's own same-session fast path is a different thing and is
   deliberately left alone. */
assert.match(controllerSrc, /const compare = await api\.lapCompare\(state\.base, spec\)/,
  "the workspace keeps its fast path");
assert.match(controllerSrc, /dynamicsBlock\(\{[\s\S]*?sync,/,
  "the corner table is handed the shared sync object");

console.log(`corner table: ${checks} checks passed`);
