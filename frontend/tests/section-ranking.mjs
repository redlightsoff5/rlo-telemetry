/* Ranking por sección — the client half, and the rules the chart lives by.
 *
 * Section times are pinned on the Python side, against laps whose answer is
 * arithmetic. What is pinned here is everything the browser decides: how a
 * section is named, which map points are red, how a choice becomes a request
 * and back, and — the one the brief insists on — that no label is ever cut,
 * at any width, in any export.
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
  sectionChoices, sectionQuery, choiceFromSection, cornerTargets,
  barDomain, barLayout, csvRows, FALLBACK_RESOLUTION_S,
} = await import("../js/sectionRanking.js");

/* ---- 1. names are earned ------------------------------------------------- */
assert.equal(sectionTitle({ kind: "sector", number: 2 }), "Sector 2");
assert.equal(sectionTitle({ kind: "corners", from: "20", to: "21" }), "Sección T20–T21");
assert.equal(sectionTitle({ kind: "corners", from: "7", to: "7" }), "Sección T7");
assert.equal(sectionTitle({ kind: "range", start: 4120.4, end: 4635.2 }), "Sección 4120 m – 4635 m");
assert.equal(sectionTitle({ kind: "corners", from: "1", to: "3", title: "Sección T1–T3" }), "Sección T1–T3",
  "the server's title wins when it sent one");
assert.equal(cornersLabel({ cornersInside: ["20", "21"] }), "T20–T21");
assert.equal(cornersLabel({ cornersInside: [] }), null, "no corners, no label — never a guess");

const range = { kind: "range", start: 3200, end: 3650, length: 450, cornersInside: ["20", "21"] };
assert.match(sectionCaption(range), /contiene T20–T21/,
  "a range is CAPTIONED by the corners it contains");
assert.doesNotMatch(sectionTitle(range), /T20/, "and never NAMED after them");
const corner = { kind: "corners", from: "20", to: "21", start: 3100, end: 3700, length: 600, cornersInside: ["20", "21"] };
assert.doesNotMatch(sectionCaption(corner), /contiene/, "a corner section already is its corners");

/* ---- 2. the red on the map is the section, read the same way ------------- */
const section = { start: 1000, end: 1600 };
assert.ok(inSection(1000, section) && inSection(1600, section), "inclusive at both ends");
assert.ok(!inSection(999.9, section) && !inSection(1600.1, section));
assert.ok(!inSection(null, section) && !inSection(NaN, section));
const distance = Array.from({ length: 401 }, (_, i) => i * 10);
const [first, last] = sectionIndexRange(distance, section);
assert.equal(distance[first], 1000);
assert.equal(distance[last], 1600);
distance.forEach((d, i) => {
  assert.equal(i >= first && i <= last, inSection(d, section), `map point ${i} agrees with the section`);
});
assert.equal(sectionIndexRange(distance, { start: 5000, end: 6000 }), null, "outside the map: nothing red");

/* The chart highlights with THIS test and no other. */
const barsSrc = await read("../js/charts/sectionBars.js");
assert.match(barsSrc, /import \{ barDomain, barLayout, inSection \} from "\.\.\/sectionRanking\.js";/);
assert.match(barsSrc, /if \(inSection\(ds\[i\], opts\.section\)\)/, "the map is painted from inSection");

/* ---- 3. a choice becomes a request, and the answer becomes a choice ------ */
const catalogue = {
  sectors: [{ number: 1, label: "Sector 1" }, { number: 2, label: "Sector 2" }],
  corners: [{ label: "1" }, { label: "2" }, { label: "7" }, { label: "20" }, { label: "21" }],
  named: [],
};
const choices = sectionChoices(catalogue);
assert.deepEqual(choices.sectors.map((c) => c.value), ["sector:1", "sector:2"]);
assert.deepEqual(choices.corners.map((c) => c.label), ["T1", "T2", "T7", "T20", "T21"]);
assert.deepEqual(choices.named, [], "no name is offered that the server did not send");

assert.deepEqual(sectionQuery({ kind: "sector", number: 2 }), { sector: 2 });
assert.deepEqual(sectionQuery({ kind: "corners", from: "20", to: "21" }), { from: "20", to: "21" });
assert.deepEqual(sectionQuery({ kind: "corners", from: "7" }), { from: "7", to: "7" });
assert.deepEqual(sectionQuery({ kind: "range", start: 4120.44, end: 4635.19, domain: 5412.06 }),
  { start: 4120.4, end: 4635.2, domain: 5412.1 });
assert.equal(sectionQuery({ kind: "range", start: "a", end: 3 }), null);
assert.deepEqual(sectionQuery(null), {}, "no choice asks for the server's default");

for (const served of [
  { kind: "sector", number: 3 },
  { kind: "corners", from: "20", to: "21" },
  { kind: "named", id: "n:arena" },
  { kind: "range", start: 800, end: 1200, requested: { start: 1000, end: 1500, domain: 5000 } },
]) {
  const choice = choiceFromSection(served);
  assert.ok(choice && choice.kind === served.kind, `${served.kind} round-trips`);
}
/* A range asks again with what was ASKED, not with the metres it landed on,
   or re-requesting it would move it by the scale factor each time. */
assert.deepEqual(sectionQuery(choiceFromSection(
  { kind: "range", start: 800, end: 1200, requested: { start: 1000, end: 1500, domain: 5000 } })),
{ start: 1000, end: 1500, domain: 5000 });
assert.deepEqual(choiceFromSection({ kind: "named", id: "n:arena" }), { kind: "named", id: "arena" });

const targets = cornerTargets(choices.corners, "7");
assert.deepEqual(targets.map((c) => c.value), ["7", "20", "21"],
  "the 'hasta' list starts at the chosen corner, so a backwards pair cannot be built");

/* ---- 4. the axis does not start at zero, and it holds the band ----------- */
const [lo, hi] = barDomain([7.41, 7.46, 7.9]);
assert.ok(lo < 7.41 && lo > 0, "below the fastest bar, not at zero");
assert.ok(hi >= 7.9, "above the slowest");
const [lo2, hi2] = barDomain([7.41, 7.42]);
assert.ok(hi2 >= 7.41 + FALLBACK_RESOLUTION_S, "the resolution band above P1 always fits");
assert.ok(lo2 < 7.41, "and P1 still has a visible bar");
assert.deepEqual(barDomain([]), [0, 1]);

/* ---- 5. no label is ever cut ---------------------------------------------- */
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

/* ---- 6. a title appears once in every medium ------------------------------ */
assert.match(barsSrc, /const bare = g\.exporting && g\.brandStyle !== "quiet";/,
  "the chart names the section only in a bare PNG — the card and the social frame already do");

/* ---- 7. the data out -------------------------------------------------------- */
const payload = {
  rule: "fastest", resolution: 0.1,
  section: { kind: "corners", from: "20", to: "21", title: "Sección T20–T21", start: 3100, end: 3700 },
  rows: [
    { rank: 1, driver: "VER", name: "Max Verstappen", seconds: 7.412, delta: 0, withinResolution: false,
      timeSource: "telemetry", alignment: "reference", lap: 18 },
    { rank: 2, driver: "NOR", name: "Lando Norris", seconds: 7.46, delta: 0.048, withinResolution: true,
      timeSource: "telemetry", alignment: "anchored", lap: 20 },
  ],
  excluded: [{ driver: "STR", name: "Lance Stroll", reason: "Su telemetría no cubre la sección" }],
};
const csv = csvRows(payload);
assert.equal(csv.length, 3, "the ranked AND the excluded");
assert.equal(csv[1].indistinguible_de_p1, "si");
assert.equal(csv[2].motivo_exclusion, "Su telemetría no cubre la sección");
assert.equal(csv[0].seccion, "Sección T20–T21");
const keys = Object.keys(csv[0]);
assert.ok(csv.every((row) => Object.keys(row).join() === keys.join()), "one header for every row");

/* ---- 8. how the card is wired ---------------------------------------------- */
const sectorsSrc = await read("../js/views/sectors.js");
const block = sectorsSrc.split("async function loadSectionRanking")[1].split("function sectionPicker")[0];
assert.match(block, /api\.sectionRanking\(state\.base, sectionQuery\(ui\.choice\) \|\| \{\}, ui\.rule\)/,
  "the card asks the server; it computes no section time of its own");
assert.doesNotMatch(block, /np\.interp|interp\(|segment_transit/, "no second implementation");
assert.match(block, /card\.setChart\(chart, spec\)/, "PNG, social and full screen all come from the chart");
assert.match(block, /card\.opts\.exportTitle = title\.toUpperCase\(\)/, "the image carries SECCIÓN T20–T21");
assert.match(block, /csvRows\(ui\.payload\)/, "CSV is the same rows");
assert.match(block, /state\.sectionRange = null/, "a telemetry handoff is consumed once");
assert.match(block, /handoff\.session\.year === state\.year/, "and only for the session it was drawn on");
assert.match(sectorsSrc, /≈ " : ""\}\+\$\{row\.delta\.toFixed\(3\)\}/, "the table marks a gap inside the resolution");
assert.match(sectorsSrc, /Fuera del ranking/, "and lists who is missing, with the reason");
const picker = sectorsSrc.split("function sectionPicker")[1].split("function rankingTable")[0];
assert.match(picker, /cornerTargets\(corners, main\.value\)/, "the 'hasta' list is filtered, not validated after");

/* ---- 9. the range in Telemetría becomes the section in Sectores ---------- */
const workspaceSrc = await read("../js/telemetryWorkspace.js");
assert.match(workspaceSrc, /onRankRange\?\.\(\{ start, end, domain: lapDistance \}\)/,
  "the window travels as metres plus the lap they were measured on");
assert.match(workspaceSrc, /rankRangeButton\.classList\.toggle\("hidden", full \|\| !onRankRange\)/,
  "a whole lap is not a section, so the button is not offered for one");
assert.doesNotMatch(workspaceSrc.split("rankRangeButton")[1].split("}, \"Ranking del tramo\")")[0],
  /setRange|sel\.|reference/, "handing the range over changes nothing about this comparison");
const telemetrySrc = await read("../js/views/telemetry.js");
assert.match(telemetrySrc, /state\.sectionRange = \{/, "the view parks it in state");
assert.match(telemetrySrc, /session: \{ year: state\.year, round: state\.round, session: state\.session \}/,
  "with the session it was drawn on");
assert.match(telemetrySrc, /return navigate\("sectors"\);/, "and navigates to where the ranking lives");

const api = await read("../js/api.js");
assert.match(api, /sectionRanking: \(base, section = \{\}, rule = "fastest"\) =>/);

console.log(`section ranking: ${checks} checks passed`);
