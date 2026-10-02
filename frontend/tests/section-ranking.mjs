/* Segment ranking — the client half, and the rules the chart lives by.
 *
 * Segment times, and WHICH segments exist, are pinned on the Python side. What
 * is pinned here is everything the browser decides: how a segment is named,
 * which map points are red, how a choice becomes a request and back, which
 * speeds each kind of segment shows, and — the one the brief insists on — that
 * no label is ever cut, at any width, in any export.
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
  sectionTitle, cornersLabel, sectionCaption, inSection, sectionIndexRange,
  segmentTypes, segmentsOfType, typeOfChoice, cornerChoices,
  sectionQuery, choiceFromSection, cornerTargets,
  metricsFor, highlightReadout,
  barDomain, barLayout, csvRows, FALLBACK_RESOLUTION_S,
} = await import("../js/sectionRanking.js");

/* ---- 1. names are the server's, and are earned --------------------------- */
assert.equal(sectionTitle({ type: "sector", number: 2, title: "Sector 2" }), "Sector 2");
assert.equal(sectionTitle({ type: "corner", corner: "20", title: "Turn T20" }), "Turn T20");
assert.equal(sectionTitle({ type: "straight", title: "Section T3 → T4" }), "Section T3 → T4");
assert.equal(sectionTitle({ type: "group", from: "20", to: "21" }), "Section T20–T21");
assert.equal(sectionTitle({ type: "range", start: 4120.4, end: 4635.2 }), "Section 4120 m – 4635 m");
assert.equal(sectionTitle({ type: "corner", corner: "7" }), "Turn T7", "a corner is a corner");
assert.equal(cornersLabel({ cornersInside: ["20", "21"] }), "T20–T21");
assert.equal(cornersLabel({ cornersInside: [] }), null, "no corners, no label — never a guess");

const range = { type: "range", start: 3200, end: 3650, length: 450, cornersInside: ["20", "21"] };
assert.match(sectionCaption(range), /contains T20–T21/,
  "a range is CAPTIONED by the corners it contains");
assert.doesNotMatch(sectionTitle(range), /T20/, "and never NAMED after them");
const group = {
  type: "group", from: "20", to: "21", title: "Section T20–T21",
  start: 3100, end: 3700, length: 600, cornersInside: ["20", "21"],
};
assert.doesNotMatch(sectionCaption(group), /contains/, "a combination already is its corners");

/* How straight a piece runs is a NUMBER beside the name, never a word inside
   it: one lap reads Monza's main straight anywhere from 0.82 to 1.00, so a
   noun chosen from it would change with whoever set the quickest lap. */
const straight = {
  type: "straight", title: "Section T3 → T4", start: 1100, end: 1800, length: 700,
  straightness: 0.993,
};
assert.match(sectionCaption(straight), /straightness 0\.99/, "the measurement is published");
assert.doesNotMatch(sectionTitle(straight), /\bStraight\b/, "and stays out of the name");
assert.doesNotMatch(sectionCaption({ ...straight, straightness: null }), /straightness/,
  "no position data, no number — and the name is unchanged either way");
assert.equal(sectionTitle({ ...straight, straightness: null }), "Section T3 → T4");

/* A derived corner says so in the caption the chart draws, so a PNG saved on
   its own still carries its provenance. */
assert.match(sectionCaption({ type: "corner", title: "Derived corner 4", start: 900, end: 1100,
  length: 200, derived: true }), /derived geometry/);
assert.doesNotMatch(sectionCaption({ type: "corner", title: "Turn T4", start: 900, end: 1100,
  length: 200 }), /derived/, "and an official one does not");

/* ---- 2. the red on the map is the segment, read the same way ------------- */
const section = { start: 1000, end: 1600 };
assert.ok(inSection(1000, section) && inSection(1600, section), "inclusive at both ends");
assert.ok(!inSection(999.9, section) && !inSection(1600.1, section));
assert.ok(!inSection(null, section) && !inSection(NaN, section));
const distance = Array.from({ length: 401 }, (_, i) => i * 10);
const [first, last] = sectionIndexRange(distance, section);
assert.equal(distance[first], 1000);
assert.equal(distance[last], 1600);
distance.forEach((d, i) => {
  assert.equal(i >= first && i <= last, inSection(d, section), `map point ${i} agrees with the segment`);
});
assert.equal(sectionIndexRange(distance, { start: 5000, end: 6000 }), null, "outside the map: nothing red");

/* The chart highlights with THIS test and no other, on the same start and end
   the title quotes — one geometry, drawn twice. */
const barsSrc = await read("../js/charts/sectionBars.js");
assert.match(barsSrc, /import \{ barDomain, barLayout, inSection \} from "\.\.\/sectionRanking\.js";/);
assert.match(barsSrc, /if \(inSection\(ds\[i\], opts\.section\)\)/, "the map is painted from inSection");
assert.doesNotMatch(barsSrc, /startFraction|catalogue/,
  "the chart reads the resolved segment, never the catalogue behind it");

/* ---- 3. the catalogue drives the selector -------------------------------- */
const catalogue = {
  lapDistance: 4000,
  types: [
    { type: "sector", label: "Sectores", count: 3 },
    { type: "corner", label: "Corners", count: 3 },
    { type: "straight", label: "Sections", count: 2 },
    { type: "group", label: "Combinaciones", count: null },
  ],
  segments: [
    { id: "sector:1", type: "sector", name: "Sector 1", label: "Sector 1", length: 1400, rankable: true },
    { id: "corner:1", type: "corner", name: "Turn T1", label: "T1", length: 400, rankable: true },
    { id: "corner:7", type: "corner", name: "Turn T7", label: "T7", length: 400, rankable: true },
    { id: "corner:20", type: "corner", name: "Turn T20", label: "T20", length: 300, rankable: true },
    { id: "straight:1-7", type: "straight", name: "Section T1 → T7", label: "T1 → T7", length: 700, rankable: true },
    { id: "straight:7-20", type: "straight", name: "Section T7 → T20", label: "T7 → T20", length: 20, rankable: false },
    { id: "straight:20-sf", type: "straight", name: "Section T20 → finish", label: "T20 → finish", length: 300, rankable: true },
  ],
  corners: [{ label: "1" }, { label: "7" }, { label: "20" }],
  default: "sector:1",
};
assert.deepEqual(segmentTypes(catalogue).map((t) => t.value),
  ["sector", "corner", "straight", "group"]);
assert.deepEqual(segmentsOfType(catalogue, "corner").map((o) => o.value),
  ["corner:1", "corner:7", "corner:20"]);
assert.deepEqual(segmentsOfType(catalogue, "straight").map((o) => o.label),
  ["T1 → T7", "T20 → finish"], "a piece too short to measure is not offered");
assert.equal(segmentsOfType(catalogue, "named").length, 0,
  "no name is offered that the server did not send");
assert.equal(segmentsOfType(catalogue, "corner")[0].detail, "400 m");
assert.deepEqual(cornerChoices(catalogue).map((c) => c.label), ["T1", "T7", "T20"]);

assert.equal(typeOfChoice({ type: "segment", id: "straight:1-7" }), "straight");
assert.equal(typeOfChoice({ type: "segment", id: "sector:2" }), "sector");
assert.equal(typeOfChoice({ type: "group", from: "1", to: "7" }), "group");
assert.equal(typeOfChoice({ type: "range", start: 1, end: 2 }), "range");
assert.equal(typeOfChoice(null), null);

assert.deepEqual(sectionQuery({ type: "segment", id: "corner:20" }), { segment: "corner:20" });
assert.deepEqual(sectionQuery({ type: "group", from: "20", to: "21" }), { from: "20", to: "21" });
assert.deepEqual(sectionQuery({ type: "group", from: "7" }), { from: "7", to: "7" });
assert.deepEqual(sectionQuery({ type: "range", start: 4120.44, end: 4635.19, domain: 5412.06 }),
  { start: 4120.4, end: 4635.2, domain: 5412.1 });
assert.equal(sectionQuery({ type: "range", start: "a", end: 3 }), null);
assert.equal(sectionQuery({ type: "segment" }), null, "a segment with no id asks for nothing");
assert.deepEqual(sectionQuery(null), {}, "no choice asks for the server's default");

for (const served of [
  { type: "sector", id: "sector:3" },
  { type: "corner", id: "corner:7" },
  { type: "straight", id: "straight:1-7" },
  { type: "named", id: "named:arena" },
]) {
  assert.deepEqual(sectionQuery(choiceFromSection(served)), { segment: served.id },
    `${served.type} round-trips through its id`);
}
assert.deepEqual(choiceFromSection({ type: "group", from: "20", to: "21" }),
  { type: "group", from: "20", to: "21" });
/* A range asks again with what was ASKED, not with the metres it landed on,
   or re-requesting it would move it by the scale factor each time. */
assert.deepEqual(sectionQuery(choiceFromSection(
  { type: "range", start: 800, end: 1200, requested: { start: 1000, end: 1500, domain: 5000 } })),
{ start: 1000, end: 1500, domain: 5000 });

const targets = cornerTargets(cornerChoices(catalogue), "7");
assert.deepEqual(targets.map((c) => c.value), ["7", "20"],
  "the 'hasta' list starts at the chosen corner, so a backwards pair cannot be built");

/* ---- 4. each kind of segment is read for its own numbers ----------------- */
const cornerMetrics = [
  { key: "entrySpeed", label: "Entry", unit: "km/h" },
  { key: "minSpeed", label: "Minimum", unit: "km/h" },
  { key: "exitSpeed", label: "Salida", unit: "km/h" },
];
const straightMetrics = [
  { key: "entrySpeed", label: "Entry", unit: "km/h" },
  { key: "maxSpeed", label: "Vmax", unit: "km/h" },
  { key: "exitSpeed", label: "Before braking", unit: "km/h" },
  { key: "speedGain", label: "Gain", unit: "km/h" },
];
assert.deepEqual(metricsFor({ type: "corner", metrics: cornerMetrics }).map((m) => m.key),
  ["entrySpeed", "minSpeed", "exitSpeed"], "a corner is not read for a Vmax");
assert.deepEqual(metricsFor({ type: "straight", metrics: straightMetrics }).map((m) => m.label),
  ["Entry", "Vmax", "Before braking", "Gain"]);
assert.deepEqual(metricsFor({ type: "sector" }).map((m) => m.key),
  ["entrySpeed", "minSpeed", "maxSpeed", "exitSpeed"], "and an old payload still shows something");

const straightPayload = {
  section: { type: "straight", metrics: straightMetrics, highlight: "maxSpeed", title: "Section T1 → T7" },
  rows: [
    { rank: 1, driver: "VER", maxSpeed: 331.2, entrySpeed: 210, seconds: 7.412 },
    { rank: 2, driver: "LEC", maxSpeed: 334.8, entrySpeed: 205, seconds: 7.5 },
  ],
};
const readout = highlightReadout(straightPayload);
assert.equal(readout.label, "VMAX");
assert.equal(readout.value, 331, "the headline number belongs to the car that WON the segment");
assert.equal(readout.driver, "VER");
assert.equal(readout.bestDriver, "LEC", "and says so when the highest belongs to someone else");
assert.equal(readout.bestValue, 335);
assert.equal(highlightReadout({ section: { type: "sector" }, rows: straightPayload.rows }), null,
  "a mixed section claims no headline number");
assert.equal(highlightReadout({ section: { highlight: "maxSpeed", metrics: straightMetrics }, rows: [] }), null);
assert.equal(highlightReadout({
  section: { highlight: "maxSpeed", metrics: straightMetrics },
  rows: [{ rank: 1, driver: "VER", maxSpeed: null }],
}), null, "and none at all when the number is missing");

/* ---- 5. the axis does not start at zero, and it holds the band ----------- */
const [lo, hi] = barDomain([7.41, 7.46, 7.9]);
assert.ok(lo < 7.41 && lo > 0, "below the fastest bar, not at zero");
assert.ok(hi >= 7.9, "above the slowest");
const [lo2, hi2] = barDomain([7.41, 7.42]);
assert.ok(hi2 >= 7.41 + FALLBACK_RESOLUTION_S, "the resolution band above P1 always fits");
assert.ok(lo2 < 7.41, "and P1 still has a visible bar");
assert.deepEqual(barDomain([]), [0, 1]);

/* ---- 6. no label is ever cut ---------------------------------------------- */
const wide = barLayout({ plotWidth: 1200, count: 20, valueWidth: 38, labelWidth: 22, lineHeight: 14.4 });
assert.ok(!wide.rotateValues && !wide.rotateLabels && wide.fits, "room enough: everything upright");
const tight = barLayout({ plotWidth: 480, count: 22, valueWidth: 38, labelWidth: 22, lineHeight: 14.4 });
assert.ok(tight.rotateValues && tight.fits, "a value wider than its bar turns on its side");
assert.ok(tight.slot >= 14.4 + 4, "and a turned label only when its line height fits the slot");
const cramped = barLayout({ plotWidth: 300, count: 22, valueWidth: 38, labelWidth: 22, lineHeight: 14.4 });
assert.equal(cramped.fits, false, "below that, the layout says so instead of overlapping");
assert.ok(tight.valueBand >= 38, "a turned value gets a band as tall as the value is long");
assert.ok(tight.barWidth <= tight.slot, "a bar never spills into its neighbour's slot");

/* The chart switches to horizontal bars exactly where turned labels stop
   fitting — computed from the chart's own constants, not restated here. */
const engineSrc = await read("../js/charts/engine.js");
const labelType = Number(engineSrc.match(/label: ([\d.]+),\s+\/\/ row identities/)[1]);
const minSlot = Number(barsSrc.match(/const MIN_SLOT_CSS = (\d+);/)[1]);
const axisBand = Number(barsSrc.match(/const AXIS_BAND_CSS = (\d+);/)[1]);
assert.ok(minSlot >= labelType * 1.25 + 4,
  `a vertical slot (${minSlot} px) always holds a turned label (${labelType * 1.25 + 4} px)`);
const vertical = (widthCss, count) => (widthCss - axisBand) / count >= minSlot;
assert.equal(vertical(360, 22), false, "a phone gets horizontal bars");
assert.equal(vertical(1180, 22), true, "a desktop card gets the vertical ranking");
/* The social plates: 1080 px wide at 1.45x type, 1920 px at 1.7x, minus the
   frame's padding and inset. The formats the brief is for must be vertical. */
const plate = (w, scale) => (w * (1 - 2 * 0.055) - 2 * Math.round(w * 0.012)) / scale;
assert.equal(vertical(plate(1080, 1.45), 22), true, "Instagram 4:5 and 1:1 are vertical");
assert.equal(vertical(plate(1920, 1.7), 22), true, "16:9 is vertical");
assert.match(barsSrc, /if \(vertical\(widthCss\)\) drawVertical/,
  "draw and height decide the orientation with the same function");
/* g.text takes a maxWidth that squeezes the glyphs to fit. Wrapping and
   stepping the size down are allowed; squashing is not. */
assert.doesNotMatch(barsSrc, /maxWidth:/, "no text is squeezed to fit a width");
assert.match(barsSrc, /function wrapLines/, "long captions wrap instead");
/* The headline number is drawn beside the winner, and only when there is room
   for it: a phone-width header drops it rather than overlapping the caption. */
assert.match(barsSrc, /if \(hl && room >= g\.s\(120\)\)/,
  "the Vmax readout is skipped when the header has no room for it");

/* ---- 7. a title appears once in every medium ------------------------------ */
assert.match(barsSrc, /const bare = g\.exporting && g\.brandStyle !== "quiet";/,
  "the chart names the segment only in a bare PNG — the card and the social frame already do");

/* ---- 8. the data out -------------------------------------------------------- */
const payload = {
  rule: "fastest",
  resolution: 0.1,
  section: {
    id: "straight:1-7", type: "straight", title: "Section T1 → T7", name: "Section T1 → T7",
    start: 1100, end: 1800, length: 700, provenance: "from the end of the T1 window",
    metrics: straightMetrics,
  },
  rows: [
    { rank: 1, driver: "VER", name: "Max Verstappen", seconds: 7.412, delta: 0, withinResolution: false,
      timeSource: "telemetry", alignment: "reference", lap: 18,
      entrySpeed: 210.1, minSpeed: 209.4, maxSpeed: 331.2, exitSpeed: 330.8, speedGain: 121.1 },
    { rank: 2, driver: "NOR", name: "Lando Norris", seconds: 7.46, delta: 0.048, withinResolution: true,
      timeSource: "telemetry", alignment: "anchored", lap: 20,
      entrySpeed: 208.0, minSpeed: 207.5, maxSpeed: 329.9, exitSpeed: 329.1, speedGain: 121.9 },
  ],
  excluded: [{ driver: "STR", name: "Lance Stroll", reason: "Its telemetry does not cover the segment" }],
};
const csv = csvRows(payload);
assert.equal(csv.length, 3, "the ranked AND the excluded");
assert.equal(csv[1].indistinguishable_from_p1, "yes");
assert.equal(csv[2].exclusion_reason, "Its telemetry does not cover the segment");
assert.equal(csv[0].segment, "Section T1 → T7");
assert.equal(csv[0].segment_type, "straight");
assert.equal(csv[0].segment_id, "straight:1-7");
assert.match(csv[0].provenance, /T1 window/, "the CSV says where the segment came from");
assert.equal(csvRows({ ...payload, segmentGeometry: { source: "derived" } })[0].geometry,
  "derived_geometry", "and whether the geometry was the circuit's or deduced");
assert.equal(csv[0].maximum_kmh, 331.2);
assert.equal(csv[0].minimum_kmh, 209.4, "every speed is written, whatever the screen shows");
assert.equal(csv[0].speed_gain_kmh, 121.1);
const keys = Object.keys(csv[0]);
assert.ok(csv.every((row) => Object.keys(row).join() === keys.join()), "one header for every row");

/* ---- 9. how the card is wired ---------------------------------------------- */
const sectorsSrc = await read("../js/views/sectors.js");
const block = sectorsSrc.split("async function loadSectionRanking")[1].split("function sectionPicker")[0];
assert.match(block, /api\.sectionRanking\(state\.base, sectionQuery\(ui\.choice\) \|\| \{\}, ui\.rule\)/,
  "the card asks the server; it computes no segment time of its own");
assert.doesNotMatch(block, /np\.interp|interp\(|segment_transit/, "no second implementation");
assert.match(block, /card\.setChart\(chart, spec\)/, "PNG, social and full screen all come from the chart");
assert.match(block, /card\.opts\.exportTitle = title\.toUpperCase\(\)/, "the image carries TURN 20");
assert.match(block, /csvRows\(ui\.payload\)/, "CSV is the same rows");
assert.match(block, /highlight: highlightReadout\(data\)/, "and the Vmax readout is the same rows too");
assert.match(block, /state\.sectionRange = null/, "a telemetry handoff is consumed once");
assert.match(block, /handoff\.session\.year === state\.year/, "and only for the session it was drawn on");
assert.match(block, /\$\{title\}: \$\{section\.provenance\}/,
  "the note says where the segment's edges came from");
assert.match(sectorsSrc, /≈ " : ""\}\+\$\{row\.delta\.toFixed\(3\)\}/, "the table marks a gap inside the resolution");
assert.match(sectorsSrc, /Left out of the ranking/, "and lists who is missing, with the reason");

const picker = sectorsSrc.split("function sectionPicker")[1].split("function rankingTable")[0];
assert.match(picker, /segmentsOfType\(catalogue, typeSelect\.value\)/,
  "the segment list is the server's catalogue, filtered by type");
assert.match(picker, /cornerTargets\(corners, from\.value\)\.filter\(\(o\) => o\.value !== from\.value\)/,
  "a combination cannot be a corner with itself, and cannot run backwards");
/* Control labels like "Segment" are fine; BUILDING a segment name here is not,
   because then the picker and the chart could disagree about what a piece is
   called. The test looks for name construction, not for the word. */
assert.doesNotMatch(picker, /`(Turn|Straight|Section|Sector) /,
  "the picker builds no segment name: every one comes from the catalogue");
assert.doesNotMatch(picker, /"(Turn|Straight|Section) \$\{/,
  "and none is assembled from a template either");
/* Nothing on the client may turn the straightness back into a word — that is
   the whole point of publishing it as a number. */
const clientSrc = await read("../js/sectionRanking.js");
for (const [src, where] of [[clientSrc, "sectionRanking.js"], [sectorsSrc, "sectors.js"],
  [barsSrc, "sectionBars.js"]]) {
  assert.doesNotMatch(src, /straightness\s*[<>]=?|straight_ratio|"Recta/,
    `${where} does not classify a piece from its straightness`);
}
const table = sectorsSrc.split("function rankingTable")[1].split("function excludedList")[0];
assert.match(table, /metricsFor\(data\.section\)/, "the columns are the ones the server published");
assert.doesNotMatch(table, /entrySpeed|minSpeed|maxSpeed|exitSpeed/,
  "and are not a second list of speeds kept here");

/* ---- 10. the range in Telemetría becomes a segment in Sectores ------------ */
const workspaceSrc = await read("../js/telemetryWorkspace.js");
assert.match(workspaceSrc, /onRankRange\?\.\(\{ start, end, domain: lapDistance \}\)/,
  "the window travels as metres plus the lap they were measured on");
assert.match(workspaceSrc, /rankRangeButton\.classList\.toggle\("hidden", full \|\| !onRankRange\)/,
  "a whole lap is not a segment, so the button is not offered for one");
assert.doesNotMatch(workspaceSrc.split("rankRangeButton")[1].split("}, \"Rank this stretch\")")[0],
  /setRange|sel\.|reference/, "handing the range over changes nothing about this comparison");
const telemetrySrc = await read("../js/views/telemetry.js");
assert.match(telemetrySrc, /state\.sectionRange = \{/, "the view parks it in state");
assert.match(telemetrySrc, /session: \{ year: state\.year, round: state\.round, session: state\.session \}/,
  "with the session it was drawn on");
assert.match(telemetrySrc, /return navigate\("sectors"\);/, "and navigates to where the ranking lives");

const api = await read("../js/api.js");
assert.match(api, /sectionRanking: \(base, section = \{\}, rule = "fastest"\) =>/);

console.log(`section ranking: ${checks} checks passed`);
