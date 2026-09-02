/* Two laps of one driver, in one session, are two selections (TD-07).
 *
 * The identity of a SELECTION and the identity of a SERIES are different
 * things, and conflating them is what caused this. A series is who ran which
 * lap — settled once the server answers. A selection is the question that was
 * asked, and "ALO's lap 5" and "ALO's lap 8" are two questions even though both
 * begin with ALO.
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
const model = await import("../js/telemetryModel.js");
const telemetryState = await import("../js/telemetryState.js");

const SESSION = { year: 2026, eventKey: "silverstone", round: 9, session: "Q" };
const lapRef = (driver, lapNumber, rule = "manual") => telemetryState.canonicalLapRef({
  sessionRef: SESSION, driver, selectionRule: rule, lapNumber: rule === "manual" ? lapNumber : null,
});

/* ---- identity: a selection carries its lap ------------------------------- */
const v5 = lapRef("ALO", 5);
const v8 = lapRef("ALO", 8);
assert.notEqual(model.sourceKey(v5), model.sourceKey(v8),
  "two laps of one driver are two selections");
assert.equal(model.sourceKey(v5), "2026:silverstone:r9:Q:ALO:manual:5");
assert.equal(model.sourceKey(v8), "2026:silverstone:r9:Q:ALO:manual:8");
// The same exact lap asked for twice is one selection.
assert.equal(model.sourceKey(v5), model.sourceKey(lapRef("ALO", 5)));
// An unresolved rule is one question however it turns out.
assert.equal(model.sourceKey(lapRef("ALO", null, "fastest")), "2026:silverstone:r9:Q:ALO:fastest");
assert.notEqual(model.sourceKey(lapRef("ALO", null, "fastest")),
  model.sourceKey(lapRef("ALO", null, "representative")));

/* ---- the SERIES id is unchanged, because everything downstream keys on it -- */
assert.equal(model.seriesPrefix(v5), "2026:silverstone:r9:Q:ALO");
assert.equal(model.resolvedSeriesId(v5, 5), "2026:silverstone:r9:Q:ALO:5");
assert.equal(model.resolvedSeriesId(v8, 8), "2026:silverstone:r9:Q:ALO:8");
assert.notEqual(model.resolvedSeriesId(v5, 5), model.resolvedSeriesId(v8, 8));
/* This is the shape the backend builds, so it must not acquire the rule: the
   corner table, G-G, focus/hide and the map subject all match on it. */
assert.doesNotMatch(model.resolvedSeriesId(v5, 5), /manual|fastest|representative/);

/* ---- the comparison model holds both ------------------------------------- */
const comparison = telemetryState.canonicalTelemetryComparison({
  reference: v5, comparisons: [v8, lapRef("NOR", 7)],
});
assert.equal(comparison.comparisons.length, 2);
assert.deepEqual(
  [comparison.reference, ...comparison.comparisons].map((r) => `${r.driver}:${r.lapNumber}`),
  ["ALO:5", "ALO:8", "NOR:7"], "no collapse on driver");

/* ---- and survives the URL round trip ------------------------------------- */
const restored = telemetryState.deserializeTelemetryComparison(
  telemetryState.serializeTelemetryComparison(comparison));
assert.deepEqual(restored, comparison, "both ALO laps survive serialization");
assert.equal(restored.comparisons[0].lapNumber, 8);
assert.equal(restored.reference.lapNumber, 5);
/* Restoring builds one source per LapRef, and the keys are distinct, so the
   workspace comes back with two ALO rows rather than one. */
const restoredKeys = [restored.reference, ...restored.comparisons].map(model.sourceKey);
assert.equal(new Set(restoredKeys).size, 3);

/* ---- Open-in refuses a duplicate, not a second lap ----------------------- */
const openInSrc = await read("../js/ui/openIn.js");
assert.match(openInSrc, /existing\.some\(\(item\) => sourceKey\(item\) === sourceKey\(ref\)\)/,
  "membership is decided by the exact lap");
assert.doesNotMatch(openInSrc, /\$\{sessionKey\(item\.sessionRef\)\}:\$\{item\.driver\}/,
  "and no longer by session and driver alone");

/* ---- the controller treats a lap as a source, not an edit to one ---------- */
const controllerSrc = await read("../js/telemetryController.js");
assert.match(controllerSrc, /function rekeySource\(oldKey, nextRef\)/,
  "changing which lap a series stands for changes the series");
assert.match(controllerSrc, /if \(sources\.has\(nextKey\) && activeKeys\(\)\.includes\(nextKey\)\) return false/,
  "and is refused when it would collide with a selection already on screen");
const assignBlock = controllerSrc.split("assign: (abbr, lapNumber")[1].split("  });")[0];
assert.match(assignBlock, /const key = sourceKey\(lapRef\)/, "the grid adds a lap by its own key");
assert.doesNotMatch(assignBlock, /currentKeys\.get\(abbr\)\;\s*\r?\n\s*sel\.lapMode\.set/,
  "and no longer overwrites the driver's single slot");
assert.match(controllerSrc, /function keysForDriver\(abbr\)/,
  "a driver can hold several sources at once");
/* The resolved-lap correction is only for rules the server resolves; a manual
   lap is already the lap that was asked for. */
assert.match(controllerSrc, /rule === "manual" \|\| !Number\.isInteger\(Number\(series\.lap\)\)/);

/* ---- labels ------------------------------------------------------------- */
assert.match(controllerSrc, /labelForSource\(source, item\.lap\)/,
  "a pick names its lap, or two ALO rows read identically");
const workspaceSrc = await read("../js/telemetryWorkspace.js");
assert.match(workspaceSrc, /reference\(\)\?\.fullLabel/,
  "the delta note names the reference lap, not just the driver");
assert.match(workspaceSrc, /series\.fullLabel \|\| series\.label \|\| series\.driver/,
  "the map subject distinguishes exact laps");

/* ---- legacy same-session payloads are matched by driver AND lap ---------- */
const modelSrc = await read("../js/telemetryModel.js");
assert.match(modelSrc, /export function selectionMatcher\(selections\)/);
assert.match(modelSrc, /const matchSelection = selectionMatcher\(selections\)/,
  "the workspace adapter pairs on the exact lap");
assert.doesNotMatch(modelSrc, /selectedByDriver/, "the driver-keyed map is gone");
assert.match(modelSrc, /function seriesMatcher\(data\)/,
  "dominance and lift & coast are paired the same way");
assert.doesNotMatch(modelSrc, /new Map\(data\.drivers\.map\(\(series\) => \[series\.driver, series\]\)\)/);

/* An ambiguous driver-only match must resolve to nothing rather than to the
   wrong lap. */
const matcher = model.selectionMatcher([
  { lapRef: lapRef("ALO", 5), lap: { lap: 5 } },
  { lapRef: lapRef("ALO", 8), lap: { lap: 8 } },
  { lapRef: lapRef("NOR", 7), lap: { lap: 7 } },
]);
assert.equal(matcher("ALO", 5).lapRef.lapNumber, 5);
assert.equal(matcher("ALO", 8).lapRef.lapNumber, 8);
assert.equal(matcher("ALO", 99), null, "an unknown ALO lap is not silently one of the two");
// A driver with exactly one selection still matches on the driver alone, which
// is what covers a "fastest" rule resolving to an unexpected lap.
assert.equal(matcher("NOR", 999).lapRef.driver, "NOR");

/* ---- focus/hide and every chart key on the SERIES id --------------------- */
assert.match(controllerSrc, /sel\.focus = new Set\(\[\.\.\.sel\.focus\]\.filter\(\(id\) => ids\.has\(id\)\)\)/);
const prune = controllerSrc.split("function pruneVisibility()")[1].split("\n  }")[0];
assert.match(prune, /item\.seriesId/,
  "visibility is pruned against series IDs, which differ per lap");
const dynamicsSrc = await read("../js/views/dynamics.js");
assert.match(dynamicsSrc, /ui\.series\.includes\(d\.id\)/, "G-G filters by series ID");
const drivingSrc = await read("../js/views/driving.js");
assert.match(drivingSrc, /id: series\.id,/, "driving state rows are keyed by series ID");

console.log(`same-driver laps: ${checks} checks passed`);
