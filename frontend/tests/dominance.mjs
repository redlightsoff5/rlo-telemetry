/* Dominio del circuito — the client half.
 *
 * The verdicts are pinned on the Python side. What is pinned here is the one
 * thing a map can still get wrong after the maths is right: showing a winner
 * where there is none. A driver's colour may touch the circuit only on a
 * segment the server marked `resolved`; a tie and an unmeasured piece are two
 * different states and never share a colour; and the metres on screen add back
 * to the metres the filter selected.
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
const {
  STATUS, TIE_COLOR, UNAVAILABLE_COLOR, UNAVAILABLE_DASH, CONTESTED_SCALE,
  contestedColor, segmentStyle, FILTERS, filterSegments, totals, driverTotals,
  tableRow, contestedLabel, rankingChoice, csvRows, methodNote, WHY_THREE,
  geometryNotice,
} = await import("../js/dominance.js");

/* A lap of 1000 m in five pieces: two won, one tied, one won by the other
   driver, one too short to measure. They add up to the lap on purpose. */
const SEGMENTS = [
  { id: "straight:meta-1", type: "straight", name: "Tramo meta → T1", label: "meta → T1",
    start: 0, end: 300, length: 300, status: "resolved", winner: "VER", nominal: "VER",
    seconds: 7.412, runnerUp: "NOR", runnerUpSeconds: 7.56, margin: 0.148,
    uncertainty: 0.031, threshold: 0.062, alignmentFloor: 0.004,
    indistinguishable: 0, drivers: 2, contested: 0.0, laps: 6 },
  { id: "corner:1", type: "corner", name: "Curva T1", label: "T1",
    start: 300, end: 500, length: 200, status: "tie", winner: null, nominal: "NOR",
    seconds: 3.114, runnerUp: "VER", runnerUpSeconds: 3.121, margin: 0.007,
    uncertainty: 0.02, threshold: 0.04, alignmentFloor: 0.003,
    indistinguishable: 1, drivers: 2, contested: 0.5, laps: 6 },
  { id: "corner:2", type: "corner", name: "Curva T2", label: "T2",
    start: 500, end: 700, length: 200, status: "resolved", winner: "NOR", nominal: "NOR",
    seconds: 4.2, runnerUp: "VER", runnerUpSeconds: 4.35, margin: 0.15,
    uncertainty: 0.03, threshold: 0.06, alignmentFloor: 0.002,
    indistinguishable: 0, drivers: 2, contested: 0.0, laps: 6 },
  { id: "straight:2-3", type: "straight", name: "Tramo T2 → T3", label: "T2 → T3",
    start: 700, end: 980, length: 280, status: "resolved", winner: "VER", nominal: "VER",
    seconds: 6.0, runnerUp: "NOR", runnerUpSeconds: 6.2, margin: 0.2,
    uncertainty: 0.02, threshold: 0.04, alignmentFloor: 0.002,
    indistinguishable: 0, drivers: 2, contested: 0.0, laps: 6 },
  { id: "corner:3", type: "corner", name: "Curva T3", label: "T3",
    start: 980, end: 1000, length: 20, status: "unavailable", winner: null, nominal: null,
    reason: "Mide 20 m: por debajo del mínimo de 40 m que se puede medir" },
];
const PAYLOAD = {
  mode: "selected", sigmas: 2, segments: SEGMENTS,
  summary: [
    { driver: "VER", name: "Max Verstappen", team: "Red Bull", color: "#3671c6", segments: 2 },
    { driver: "NOR", name: "Lando Norris", team: "McLaren", color: "#ff8000", segments: 1 },
  ],
  counts: { segments: 5, resolved: 3, tie: 1, unavailable: 1, drivers: 2, withoutSegments: 0 },
  metres: { lap: 1000, won: 780, tie: 200, unavailable: 20, resolvedShare: 78 },
  trend: { applied: true, ratio: 0.72, term: "número de vuelta" },
};

/* ---- 1. a colour is a claim, and is only made where one was earned ------- */
const COLORS = { VER: "#3671c6", NOR: "#ff8000" };
assert.equal(segmentStyle(SEGMENTS[0], { colors: COLORS }).color, "#3671c6",
  "a resolved segment wears its winner's colour");
assert.equal(segmentStyle(SEGMENTS[1], { colors: COLORS }).color, TIE_COLOR,
  "a tie is neutral even though NOR posted the lower number");
assert.notEqual(segmentStyle(SEGMENTS[1], { colors: COLORS }).color, COLORS.NOR,
  "the nominal fastest is NEVER coloured — that is the claim the maths refused");
assert.equal(segmentStyle(SEGMENTS[4], { colors: COLORS }).color, UNAVAILABLE_COLOR);
assert.notEqual(UNAVAILABLE_COLOR, TIE_COLOR, "tie and unavailable are different states");
assert.deepEqual(segmentStyle(SEGMENTS[4], { colors: COLORS }).dash, UNAVAILABLE_DASH,
  "and are told apart without relying on colour alone");
assert.equal(segmentStyle(SEGMENTS[0], { colors: COLORS }).dash, null);
assert.equal(segmentStyle(null, { colors: COLORS }).status, "unavailable");
/* A resolved segment whose winner has no colour still must not borrow one. */
assert.equal(segmentStyle(SEGMENTS[0], { colors: {} }).color, TIE_COLOR);

/* ---- 2. the field map never uses a driver colour ------------------------- */
for (const row of SEGMENTS) {
  const style = segmentStyle(row, { mode: "field", colors: COLORS });
  assert.ok(!Object.values(COLORS).includes(style.color),
    `${row.id} in field mode is not painted as a driver`);
}
assert.equal(contestedColor(0), CONTESTED_SCALE[0].color);
assert.equal(contestedColor(1), CONTESTED_SCALE[CONTESTED_SCALE.length - 1].color);
assert.notEqual(contestedColor(0.5), contestedColor(0), "the ramp actually ramps");
assert.match(contestedColor(0.37), /^#[0-9a-f]{6}$/);
assert.equal(contestedColor(2), contestedColor(1), "clamped, never extrapolated");
assert.equal(contestedColor(null), UNAVAILABLE_COLOR, "no number, no place on the scale");

/* ---- 3. filters, and the metres that must survive them ------------------- */
assert.deepEqual(FILTERS.map((f) => f.value), ["all", "corner", "straight"]);
const all = filterSegments(SEGMENTS, "all");
assert.equal(all.length, 5);
assert.deepEqual(all.map((s) => s.start), [0, 300, 500, 700, 980], "sorted along the lap");
assert.deepEqual(filterSegments(SEGMENTS, "corner").map((s) => s.id),
  ["corner:1", "corner:2", "corner:3"]);
assert.deepEqual(filterSegments(SEGMENTS, "straight").map((s) => s.id),
  ["straight:meta-1", "straight:2-3"]);

const whole = totals(all, { lapDistance: 1000 });
assert.equal(whole.resolved, 3);
assert.equal(whole.tie, 1);
assert.equal(whole.unavailable, 1);
assert.equal(whole.wonMetres + whole.tieMetres + whole.unavailableMetres, 1000,
  "won + tied + unmeasured IS the lap: no metre is lost or double counted");
assert.equal(whole.metres, 1000);
assert.equal(Math.round(whole.resolvedShare), 78);
assert.equal(Math.round(whole.tieShare), 20);
const corners = totals(filterSegments(SEGMENTS, "corner"), { lapDistance: 1000 });
assert.equal(corners.wonMetres + corners.tieMetres + corners.unavailableMetres, corners.metres,
  "a filtered view still reconciles, against what the filter selected");
assert.equal(corners.metres, 420);
assert.equal(corners.lapDistance, 1000, "and still knows how long the lap is");

/* ---- 4. per-driver dominance, recomputed for what is on screen ----------- */
const perDriver = driverTotals(all, PAYLOAD.summary, { lapDistance: 1000 });
assert.deepEqual(perDriver.map((d) => d.driver), ["VER", "NOR"], "most metres first");
assert.equal(perDriver[0].segments, 2);
assert.equal(perDriver[0].corners, 0);
assert.equal(perDriver[0].straights, 2);
assert.equal(perDriver[0].metres, 580);
assert.equal(perDriver[0].share, 58);
assert.equal(perDriver[1].corners, 1);
assert.equal(perDriver[1].metres, 200);
assert.equal(perDriver.reduce((a, d) => a + d.metres, 0), whole.wonMetres,
  "the per-driver metres are the won metres, split");
const cornersOnly = driverTotals(filterSegments(SEGMENTS, "corner"), PAYLOAD.summary,
  { lapDistance: 420 });
assert.equal(cornersOnly.find((d) => d.driver === "VER").segments, 0,
  "a filter changes the answer, so the answer is recomputed");
assert.equal(cornersOnly.find((d) => d.driver === "NOR").share.toFixed(1), "47.6",
  "and against the metres the filter selected, not the whole lap");
/* Nobody is credited for a tie, at any point in the chain. */
assert.equal(perDriver.reduce((a, d) => a + d.segments, 0), whole.resolved);

/* ---- 5. the table separates a claim from a number ------------------------ */
const won = tableRow(SEGMENTS[0]);
assert.equal(won.winner, "VER");
assert.equal(won.nominal, "VER");
assert.equal(won.margin, "0.148");
assert.equal(won.uncertainty, "0.031");
assert.equal(won.statusLabel, STATUS.resolved.label);
const tied = tableRow(SEGMENTS[1]);
assert.equal(tied.winner, null, "no winner column entry for a tie");
assert.equal(tied.nominal, "NOR", "but the lowest number is still reported");
assert.equal(tied.statusLabel, STATUS.tie.label);
const gone = tableRow(SEGMENTS[4]);
assert.equal(gone.winner, null);
assert.equal(gone.margin, "—", "nothing to compare, so no margin is printed");
assert.match(gone.reason, /por debajo del mínimo/);

assert.equal(contestedLabel(SEGMENTS[0]), "VER solo");
assert.equal(contestedLabel(SEGMENTS[1]), "2 de 2 indistinguibles");
assert.equal(contestedLabel(SEGMENTS[4]), "—");
/* Nobody left to compare against is not "everybody tied". */
assert.equal(contestedLabel({ ...SEGMENTS[1], comparable: 1 }), "—");
const uncomparable = { ...SEGMENTS[1], contested: null };
assert.equal(segmentStyle(uncomparable, { mode: "field" }).color, UNAVAILABLE_COLOR,
  "a segment with no contestedness has no place on the scale");
assert.deepEqual(segmentStyle(uncomparable, { mode: "field" }).dash, UNAVAILABLE_DASH);
assert.equal(segmentStyle(uncomparable, { colors: COLORS }).color, TIE_COLOR,
  "but in the two-driver map it is still the tie it was");

/* ---- 6. clicking a row opens the SAME segment in the ranking ------------- */
assert.deepEqual(rankingChoice(SEGMENTS[0]), { type: "segment", id: "straight:meta-1" });
assert.deepEqual(rankingChoice(SEGMENTS[1]), { type: "segment", id: "corner:1" });
assert.equal(rankingChoice(SEGMENTS[4]), null,
  "a piece the ranking cannot show does not pretend to open");
assert.equal(rankingChoice(null), null);
for (const row of SEGMENTS) {
  const choice = rankingChoice(row);
  if (choice) assert.equal(choice.id, row.id, "by id, so the metres cannot drift apart");
}

/* ---- 7. the file out says what the screen says --------------------------- */
const csv = csvRows(PAYLOAD, all);
assert.equal(csv.length, 5, "every segment, including the ones nobody won");
assert.equal(csv[0].ganador, "VER");
assert.equal(csv[1].ganador, "", "a tie has no winner in the file either");
assert.equal(csv[1].nominal_p1, "NOR", "and still carries the nominal fastest");
assert.equal(csv[1].estado, STATUS.tie.short);
assert.equal(csv[4].estado, STATUS.unavailable.short);
assert.equal(csv[0].incertidumbre_s, 0.031);
assert.equal(csv[0].fraccion_disputada, 0);
assert.equal(csv[0].tendencia_quitada, "si");
const keys = Object.keys(csv[0]);
assert.ok(csv.every((row) => Object.keys(row).join() === keys.join()), "one header for every row");
const filtered = csvRows(PAYLOAD, filterSegments(SEGMENTS, "straight"));
assert.equal(filtered.length, 2, "the file is what the filter shows");

assert.match(methodNote(PAYLOAD), /Mediana de las vueltas limpias/);
assert.match(methodNote(PAYLOAD), /corregida la evolución de pista/);
assert.match(methodNote({ ...PAYLOAD, trend: { applied: false } }), /sin corrección/);
assert.match(WHY_THREE, /3 pilotos/);

/* ---- 7b. a derived partition says so, every time ------------------------- */
/* A circuit FastF1 has no corner table for still gets a map, read off the
   reference lap's curvature. It is a usable partition and it is not the
   published one, so the page says which it is looking at. */
assert.equal(geometryNotice({ segmentGeometry: { source: "official", corners: 14 } }), null,
  "the published geometry needs no disclaimer");
assert.equal(geometryNotice({}), null);
assert.equal(geometryNotice(null), null);
const derivedNote = geometryNotice({ segmentGeometry: { source: "derived", corners: 12 } });
assert.match(derivedNote, /12 curvas/, "it says how many were found");
assert.match(derivedNote, /deducidas/, "and that they were deduced");
assert.match(derivedNote, /no llevan número oficial/,
  "and that they are not the circuit's numbered corners");
assert.match(derivedNote, /confianza baja/, "it states the confidence, not just the source");
assert.match(derivedNote, /dominio por pilotos no se ofrece/,
  "and says why the driver map is missing, instead of leaving it to be discovered");

/* The CSV carries the provenance: a file read away from the page must still say
   whether its corners are the circuit's or were deduced from one lap. */
const derivedCsv = csvRows({ ...PAYLOAD, segmentGeometry: { source: "derived", corners: 12 } }, all);
assert.ok(derivedCsv.every((row) => row.geometria === "derived_geometry"),
  "every row of a derived export says derived_geometry");
const officialCsv = csvRows({ ...PAYLOAD, segmentGeometry: { source: "official", corners: 14 } }, all);
assert.ok(officialCsv.every((row) => row.geometria === "official"));

/* And so does the exported image: the provenance rides in the chart caption. */

/* ---- 8. how the map and the card are wired ------------------------------- */
const mapSrc = await read("../js/charts/dominanceMap.js");
assert.match(mapSrc, /import \{[\s\S]*segmentStyle,?[\s\S]*\} from "\.\.\/dominance\.js";/,
  "the chart asks the shared module what colour a segment is");
assert.doesNotMatch(mapSrc, /status === "resolved" \? colors/,
  "and does not re-decide it locally");
assert.match(mapSrc, /ds\[i\] >= row\.start && ds\[i\] <= row\.end/,
  "painted on the segment's own metres");
assert.match(mapSrc, /g\.hitRect\(row,/, "every segment is clickable");
assert.doesNotMatch(mapSrc, /maxWidth:/, "no text is squeezed to fit a width");

const viewSrc = await read("../js/views/sectors.js");
const block = viewSrc.split("async function loadDominance")[1].split("function driverPicker")[0];
assert.match(block, /api\.segmentDominance\(state\.base, field \? \[\] : ui\.drivers\)/,
  "one request draws the whole map — never one per segment");
assert.doesNotMatch(block, /for \([^)]*segments[^)]*\)[^{]*\{[^}]*api\./,
  "no request inside a loop over segments");
assert.match(block, /openRanking\?\.\(rankingChoice\(row\)\)/,
  "a segment on the map opens that segment in the ranking");
assert.match(block, /dominanceCsvRows\(ui\.payload, visible\(\)\)/,
  "the CSV is the rows on screen");
assert.match(block, /geometryNotice\(data\)/,
  "and a derived partition is flagged on the card, not silently drawn");
assert.match(block, /data\.segmentGeometry\?\.source === "derived" \? " · derived geometry"/,
  "and in the map caption, which is what a saved PNG keeps");

const tools0 = viewSrc.split("function loadSegmentTools")[1].split("async function loadDominance")[0];
assert.match(tools0, /data\?\.timing\?\.fastestLap/,
  "the grid and its colours come from the table already on screen");
const opening = viewSrc.split("async function loadDominance")[1].split("function driverPicker")[0];
assert.match(opening, /drivers: field \? \[\] : seed\.slice\(0, 2\)/,
  "the two-driver card opens with two drivers — never with none, which would "
  + "ask the whole grid and load forty seconds of telemetry nobody wanted");
assert.match(opening, /if \(!field\) ui\.drivers =/,
  "and the field card's winner list is not mistaken for who was asked for");

const picker = viewSrc.split("function driverPicker")[1].split("function summaryBlock")[0];
assert.match(picker, /picked\.size >= 3/, "the fourth driver is refused in the UI too");
assert.match(picker, /if \(picked\.size >= 2\) onPick/,
  "and one driver is not a comparison, so nothing is requested");
assert.match(viewSrc, /WHY_THREE/, "the limit is explained where it is imposed");

const table = viewSrc.split("function segmentTable")[1];
assert.match(table, /const choice = rankingChoice\(row\);/,
  "a table row opens the ranking through the shared rule");
assert.match(table, /if \(!target \|\| !choice\) return;/,
  "and a segment the ranking cannot show is not made clickable");
assert.match(table, /event\.key === "Enter"/, "reachable from the keyboard too");
assert.match(viewSrc, /segmentTable\(rows, openRanking\)/, "wired to the same opener as the map");

const tools = viewSrc.split("function loadSegmentTools")[1].split("async function loadDominance")[0];
assert.match(tools, /"Segment ranking"/);
assert.match(tools, /"Circuit dominance · 2–3 drivers"/);
assert.match(tools, /"Full grid"/);
assert.match(tools, /if \(started\[mode\]\) return;/,
  "the full field costs a telemetry pass and is paid for only when opened");
assert.match(tools, /window\.dispatchEvent\(new Event\("resize"\)\)/,
  "a pane hidden through a resize re-measures when it comes back, or a phone "
  + "that switched panes would draw a desktop-sized map");

console.log(`dominance: ${checks} checks passed`);
