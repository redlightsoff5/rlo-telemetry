/* Regressions from live use, each pinned at the level it actually broke.
 *
 * Four of these are layout rules that a stylesheet can silently undo, so they
 * are asserted against the CSS rather than against a screenshot: a screenshot
 * says a thing looked right once, a rule says why it cannot stop being right.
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
const components = await read("../css/components.css");
const telemetry = await read("../css/telemetry.css");
const base = await read("../css/base.css");
const engine = await read("../js/charts/engine.js");
const driving = await read("../js/views/driving.js");
const energy = await read("../js/views/energy.js");
const overview = await read("../js/views/overview.js");
const race = await read("../js/views/race.js");

/* ---- 1. the selected-lap row must never clip its identity ---------------- */
/* It clipped because .series-pick was a GRID whose identity column was
   minmax(95px, auto): a grid that does not fit shrinks tracks toward their
   minimum, so "LEC · 2026 · V60" was cut to 95px of its 140. */
assert.doesNotMatch(telemetry, /\.series-pick\s*\{[^}]*grid-template-columns/,
  "the row is not a grid with fixed track minimums");
assert.match(telemetry, /\.series-pick\s*\{[^}]*display:\s*flex[^}]*flex-wrap:\s*wrap/s,
  "it wraps instead of squeezing");
assert.match(telemetry, /\.series-pick \.who \{[^}]*white-space: nowrap;[^}]*flex: 0 0 auto/s,
  "the identity never shrinks and never wraps");
assert.match(telemetry, /\.series-pick select \{[^}]*flex: 1 1 130px[^}]*min-width: 0/s,
  "the selectors are what gives way instead");
assert.match(components, /\.lap-pick \.who \{[^]*?flex: 0 0 auto; white-space: nowrap;/,
  "and the same holds for the generic pick row");
assert.match(components, /grid-template-columns: repeat\(auto-fill, minmax\(min\(560px, 100%\), 1fr\)\)/,
  "a pick gets the width its contents actually need, so it fits on one line");
/* min() rather than a bare 560px: at 320px a 560px track would overflow the
   page, and a horizontal scrollbar is not an improvement on a clipped label. */
assert.match(components, /minmax\(min\(560px, 100%\)/,
  "and still fits a 320px viewport");

/* ---- 2. the lift & coast heading ----------------------------------------- */
assert.match(driving, /el\("h2", \{\}, "Lift & coast estimado"\)/,
  "the title is the title");
assert.doesNotMatch(driving, /badge-derived/,
  "the Derivado chip is gone from it");
assert.match(driving, /se infiere del pedal, no se mide/,
  "and the caveat it was duplicating is still there, in the lede");

/* ---- 3. a rotated axis title is bounded by the axis, not by its band ------ */
/* Reserving more left margin cannot help a rotated label: its length runs
   along the PLOT HEIGHT. */
const axisY = engine.split("axisY(scale,")[1].split("axisX(")[0];
assert.match(axisY, /const available = \(p\.y1 - p\.y0\)/,
  "the title is measured against the plot height");
assert.match(axisY, /while \(size > floor && this\.measure\(\[title\], size, 650\) > available\)/,
  "and steps down until it fits");
assert.match(axisY, /const floor = TYPE\.axisTitle \* 0\.72/,
  "shrinking is bounded, so it cannot become unreadable to fit");

/* ---- 4. the watermark sits in the plot, centred -------------------------- */
const mark = engine.split("watermark({ strength")[1].split("\n  }")[0];
assert.match(mark, /const x = \(p\.x0 \+ p\.x1\) \/ 2;/, "centred horizontally on the plot");
assert.match(mark, /const y = \(p\.y0 \+ p\.y1\) \/ 2;/, "and vertically");
assert.match(mark, /align: "center", baseline: "middle"/);
assert.doesNotMatch(mark, /this\.width - pad|this\.height - this\.s\(3\)/,
  "not pinned to a corner any more");
/* Over data, so it has to be quieter than a corner mark and never wider than
   the plot it sits on. */
assert.match(mark, /this\.measure\(\[WATERMARK_HANDLE\], size, 800\) > width \* 0\.62/);
assert.ok(/opacity = strength \?\? \(quiet \? 0\.07 : this\.exporting \? 0\.10 : 0\.08\)/.test(mark),
  "and subtle enough to read through");

/* ---- 5. the classification reaches non-race sessions --------------------- */
assert.match(race, /export function resultsCard\(data\)/,
  "one card, exported rather than copied");
assert.match(overview, /if \(state\.kind !== "race"\) loadResults\(resultsSlot\)/,
  "the Overview mounts it for practice and qualifying");
assert.match(overview, /const \{ resultsCard \} = await import\("\.\/race\.js"\)/,
  "importing the canonical one");
assert.doesNotMatch(overview, /tableCard\(\{\s*id: "results"/,
  "and does not define a second results table of its own");
/* It must not become another thing the session waits for. */
const overviewBuild = overview.split("function build(")[1].split("\n}")[0];
assert.doesNotMatch(overviewBuild, /await api\.results/,
  "loaded without blocking the page");

/* Three session shapes, decided by what the data carries. A practice session
   used to be handed the race columns — grid, points, status — with every cell
   a dash, which reads as a race nobody finished. */
assert.match(race, /const isPractice = !isQuali/,
  "practice is detected from the data, not from a session code");
assert.match(race, /rows\.some\(\(r\) => r\.best\)/);
assert.match(race, /!rows\.some\(\(r\) => r\.time \|\| r\.points \|\| r\.grid\)/);
assert.match(race, /\["Pos", "Piloto", "Equipo", "Mejor vuelta", "Gap", "Vueltas"\]/,
  "and gets best lap and gap");
assert.match(race, /\["Pos", "Piloto", "Equipo", "Q1", "Q2", "Q3"\]/, "qualifying keeps its segments");
assert.match(race, /\["Pos", "Piloto", "Equipo", "Parrilla", "Tiempo", "Puntos", "Estado"\]/,
  "and only a race gets grid, points and classification status");
assert.match(race, /mejor_vuelta: r\.best, gap: r\.gap, vueltas: r\.laps/,
  "the export carries them too");


/* ---- 6. Energy opens on the analysis, not on the roster ------------------ */
const energyRender = energy.split("const rosterPromise")[1].split("mountRankingLauncher(rankSlot")[0];
assert.match(energy, /const rosterPromise = api\.energyRoster\(state\.base\)\.catch\(\(\) => null\);/,
  "the roster starts immediately but is not awaited on arrival");
assert.match(energyRender, /if \(!energySel\.picks\.length\) \{/,
  "it is only awaited when nothing else can choose a driver");
assert.doesNotMatch(energyRender, /roster = await api\.energyRoster/,
  "PREVIOUSLY: awaited unconditionally, ahead of the selected lap");
assert.match(energy, /if \(state\.kind === "race"\) loadRaceEvolution\(raceSlot, trackChart\);/,
  "the race evolution is a second analysis and does not hold the first");
assert.doesNotMatch(energy, /await loadRaceEvolution/);
assert.match(energy, /rosterPromise\.then\(\(late\) => \{/,
  "and the selector fills in when the roster lands");

/* ---- 7. the main SoC chart is a total level in MJ ------------------------ */
assert.match(energy, /t\.socAbsolute \? "socMj" : \(t\.socEstimatedMj \? "socEstimatedMj" : "socDeltaMj"\)/,
  "pinned level, else estimated total, else relative — in that order");
assert.match(energy, /"Estimated SoC"/, "named an estimate, never a bare SoC");
assert.match(energy, /"Estimated SoC · upper anchor"/,
  "and the anchor is part of the name when the level is not pinned");
/* The sentence is split across a string concatenation in the source, so it is
   matched in the halves it is actually written in. */
assert.match(energy, /anchored to the highest starting level/,
  "with the convention stated in the reader's own words");
assert.match(energy, /starting level compatible with the 4 MJ regulatory window/);
assert.match(energy, /not an identified SoC/,
  "and explicitly not claimed as an identified absolute");
/* The four numbers that describe the anchored trajectory. The peak touching
   the window ceiling IS the anchor, so it has to be visible. */
assert.match(energy, /Estimated excursion \(start · max · min · end\)/);
assert.match(energy, /soc\.estimatedPeakMj/);
assert.match(energy, /soc\.estimatedMinMj/);
/* The relative trace is still reachable: it is the honest fallback and a
   legitimate quantity in its own right. */
assert.match(energy, /socDeltaMj/, "ΔSoC survives as a series");

console.log(`ui fixes: ${checks} checks passed`);
