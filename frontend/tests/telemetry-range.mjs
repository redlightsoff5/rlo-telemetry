/* Phase 3: the shared visible-range model, tested as pure domain mathematics.
 * No canvas, no DOM — a range is a pair of metres and everything here is a
 * function from one pair to another. */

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

const src = await readFile(new URL("../js/telemetryRange.js", import.meta.url), "utf8");
const R = await import(`data:text/javascript;base64,${Buffer.from(src).toString("base64")}`);

const LAP = 5891;
const near = (actual, expected, tol = 0.51) =>
  assert.ok(Math.abs(actual - expected) <= tol, `${actual} ≉ ${expected}`);

/* ---- initialisation ---- */
assert.deepEqual(R.fullRange(LAP), [0, LAP]);
assert.equal(R.isFullRange(null, LAP), true);
assert.equal(R.isFullRange([0, LAP], LAP), true);
assert.equal(R.isFullRange([1200, 2400], LAP), false);
// A sub-metre residue from a wheel gesture is not a zoom.
assert.equal(R.isFullRange([0.4, LAP - 0.4], LAP), true);

/* ---- zoom ---- */
const zoomedIn = R.zoomRange([0, LAP], LAP, 0.5, 0.5);
near(zoomedIn[1] - zoomedIn[0], LAP / 2);
near((zoomedIn[0] + zoomedIn[1]) / 2, LAP / 2);
// Zooming out from a window widens it.
const widened = R.zoomRange([2000, 3000], LAP, 2, 0.5);
near(widened[1] - widened[0], 2000);
// Full range cannot widen past the lap.
assert.deepEqual(R.zoomRange([0, LAP], LAP, 4, 0.5), [0, LAP]);

/* ---- focal-point zoom: the distance under the pointer stays put ---- */
const before = [1000, 3000];
const focal = 0.25;                       // 1500 m
const after = R.zoomRange(before, LAP, 0.5, focal);
near(after[0] + (after[1] - after[0]) * focal, 1500);
near(after[1] - after[0], 1000);
// Focal at the right edge keeps the right edge.
const rightFocal = R.zoomRange([1000, 3000], LAP, 0.5, 1);
near(rightFocal[1], 3000);
// Focal at the left edge keeps the left edge.
near(R.zoomRange([1000, 3000], LAP, 0.5, 0)[0], 1000);

/* ---- pan ---- */
near(R.panRange([1000, 2000], LAP, 500)[0], 1500);
near(R.panRange([1000, 2000], LAP, -500)[1], 1500);
// Panning by a fraction of the window is what a drag produces.
near(R.panRangeByFraction([1000, 2000], LAP, 0.5)[0], 1500);
// Width is preserved by panning.
const panned = R.panRange([1000, 2000], LAP, 321);
near(panned[1] - panned[0], 1000);

/* ---- boundaries: pan stops, it does not shrink ---- */
const atLeft = R.panRange([100, 1100], LAP, -900);
assert.deepEqual(atLeft.map(Math.round), [0, 1000]);
const atRight = R.panRange([LAP - 1000, LAP], LAP, 900);
near(atRight[1], LAP);
near(atRight[1] - atRight[0], 1000);
// Never out of bounds.
for (const candidate of [[-500, 1000], [LAP - 100, LAP + 900], [-9e9, 9e9]]) {
  const [d0, d1] = R.normalizeRange(candidate, LAP);
  assert.ok(d0 >= 0 && d1 <= LAP && d0 < d1, `${candidate} → ${[d0, d1]}`);
}

/* ---- minimum visible distance ---- */
const tiny = R.zoomRange([2000, 2010], LAP, 0.01, 0.5);
assert.ok(tiny[1] - tiny[0] >= R.MIN_VISIBLE_M - 1e-6);
// Repeated zooming in cannot go below the floor.
let squeeze = [0, LAP];
for (let i = 0; i < 40; i++) squeeze = R.zoomRange(squeeze, LAP, 0.5, 0.5);
near(squeeze[1] - squeeze[0], R.MIN_VISIBLE_M);

/* ---- invalid input normalises rather than throwing ---- */
assert.deepEqual(R.normalizeRange(null, LAP), [0, LAP]);
assert.deepEqual(R.normalizeRange([NaN, 10], LAP), [0, LAP]);
assert.deepEqual(R.normalizeRange("nonsense", LAP), [0, LAP]);
// Reversed input is read as the window the user meant.
const reversed = R.normalizeRange([3000, 1000], LAP);
near(reversed[0], 1000);
near(reversed[1], 3000);
// A collapsed range widens about its centre instead of becoming the whole lap.
const collapsed = R.normalizeRange([2000, 2000], LAP);
near((collapsed[0] + collapsed[1]) / 2, 2000);
assert.ok(collapsed[1] - collapsed[0] >= R.MIN_VISIBLE_M - 1e-6);

/* ---- reset ---- */
assert.deepEqual(R.normalizeRange(R.fullRange(LAP), LAP), [0, LAP]);

/* ---- clamping across a domain change ---- */
// Same circuit, a few metres of measurement difference: the window survives.
const carried = R.rangeForNewDomain([2000, 3000], 5891, 5884);
near(carried[0], 2000);
near(carried[1], 3000);
// A different circuit cannot mean the same metres.
assert.deepEqual(R.rangeForNewDomain([2000, 3000], 5891, 4318), [0, 4318]);
// A window hanging off the end of a shorter lap is pulled inside it.
const shortened = R.rangeForNewDomain([5800, 5891], 5891, 5810);
assert.ok(shortened[1] <= 5810 && shortened[0] >= 0);

/* ---- index bounds and cursor clamping ---- */
const distance = Array.from({ length: 600 }, (_, i) => (i / 599) * LAP);
const [low, high] = R.indexBoundsForRange(distance, [1000, 2000], LAP);
assert.ok(distance[low] >= 1000 - 20 && distance[high] <= 2000 + 20);
assert.ok(high > low);
// A cursor outside the window clamps to the nearest visible edge.
assert.equal(R.clampIndexToRange(5, distance, [1000, 2000], LAP), low);
assert.equal(R.clampIndexToRange(590, distance, [1000, 2000], LAP), high);
// A cursor already inside is left alone.
const inside = Math.round((low + high) / 2);
assert.equal(R.clampIndexToRange(inside, distance, [1000, 2000], LAP), inside);
// A null cursor stays null rather than snapping to an edge.
assert.equal(R.clampIndexToRange(null, distance, [1000, 2000], LAP), null);
// Full range clamps nothing.
assert.equal(R.clampIndexToRange(7, distance, [0, LAP], LAP), 7);

/* ---- labels ---- */
assert.equal(R.rangeLabel([2450, 3100], LAP), "2.45–3.10 km");
assert.equal(R.rangeLabel([120, 480], 900), "120–480 m");
assert.equal(R.rangeWidthLabel([2450, 3100], LAP), "650 m");

/* ---- corners in range ---- */
const corners = [
  { number: 5, label: "5", distance: 1900 },
  { number: 6, label: "6", distance: 2500 },
  { number: 7, label: "7", distance: 2800 },
  { number: 8, label: "8", distance: 3050 },
  { number: 9, label: "9", distance: 4200 },
];
assert.equal(R.cornersInRange(corners, [2450, 3100], LAP), "T6–T8");
assert.equal(R.cornersInRange(corners, [2450, 2600], LAP), "T6");
assert.equal(R.cornersInRange(corners, [3200, 4000], LAP), null);
// No corner metadata means no label, never a guessed one.
assert.equal(R.cornersInRange([], [2450, 3100], LAP), null);
assert.equal(R.cornersInRange(null, [2450, 3100], LAP), null);

/* ---- idempotence: normalising a normal range changes nothing ---- */
const stable = R.normalizeRange([1234, 4321], LAP);
assert.deepEqual(R.normalizeRange(stable, LAP), stable);
// Which is what stops a re-render from emitting a "new" range and looping.
assert.deepEqual(R.zoomRange(stable, LAP, 1, 0.5).map(Math.round), stable.map(Math.round));

console.log(`telemetry range: ${checks} checks passed`);
