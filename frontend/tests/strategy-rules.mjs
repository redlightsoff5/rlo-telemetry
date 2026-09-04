/* The client validator against the same case file the backend runs.
 *
 * frontend/js/strategy/rules.js is a transcription of backend/strategy_rules.py,
 * and a transcription is only worth anything if something checks it. This runs
 * backend/tests/fixtures/strategy_rules_cases.json — the identical file, not a
 * copy — so a rule that changes on one side and not the other fails here.
 *
 * Codes, statuses and numbers are compared; message text is not. Messages are
 * UI copy and pinning them across two languages would freeze the wording
 * without catching a single real disagreement.
 *
 * Everything after the case file is what only the client can be asked: the
 * things strategy.js relies on this module for.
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

const {
  validatePlan, observedPlan, compoundClass, isSlick, isWetWeather,
  extrapolationSigmaFactor, STRATEGY_RULES,
} = await import("../js/strategy/rules.js");

const fixture = JSON.parse(await readFile(
  new URL("../../backend/tests/fixtures/strategy_rules_cases.json", import.meta.url), "utf8"));

const codes = (items) => items.map((i) => i.code);

function rulesFor(testCase) {
  const base = fixture.baseRules;
  const rules = { ...base, ...(testCase.rulesPatch || {}) };
  if (testCase.compoundPatch) {
    const compounds = { ...base.compounds };
    for (const [name, override] of Object.entries(testCase.compoundPatch)) {
      if (override === null) delete compounds[name];
      else compounds[name] = { ...(compounds[name] || {}), ...override };
    }
    rules.compounds = compounds;
  }
  return rules;
}

/* ---- 1. the shared contract --------------------------------------------- */
for (const testCase of fixture.cases) {
  const result = validatePlan(testCase.plan, rulesFor(testCase));
  const want = testCase.expect;
  const where = testCase.name;

  assert.equal(result.valid, want.valid, `${where}: valid`);
  assert.equal(result.priceable, want.priceable, `${where}: priceable`);
  assert.equal(result.status, want.status, `${where}: status`);
  assert.deepEqual(codes(result.errors), want.errors, `${where}: errors`);
  assert.deepEqual(codes(result.blockers), want.blockers, `${where}: blockers`);
  assert.deepEqual(codes(result.warnings), want.warnings, `${where}: warnings`);

  if (want.sigmaFactors) {
    assert.deepEqual(result.sigmaFactors, want.sigmaFactors, `${where}: sigmaFactors`);
  }
  if (want.stintStatus) {
    assert.deepEqual(result.stints.map((s) => s.status), want.stintStatus, `${where}: stint status`);
  }
  if (want.stintEndAge) {
    assert.deepEqual(result.stints.map((s) => s.endAge), want.stintEndAge, `${where}: end age`);
  }
  if (want.stintStartAge) {
    assert.deepEqual(result.stints.map((s) => s.startAge), want.stintStartAge, `${where}: start age`);
  }
  if (want.stops) assert.deepEqual(result.stops, want.stops, `${where}: stops`);
  if (want.extrapolatedLaps !== undefined) {
    assert.equal(result.extrapolatedLaps, want.extrapolatedLaps, `${where}: extrapolated laps`);
  }

  for (const item of [...result.errors, ...result.blockers, ...result.warnings]) {
    assert.ok(item.message && item.message.trim(), `${where}: ${item.code} has no message`);
  }
}

/* ---- 2. the constants are the same on both sides ------------------------ */
/* Not read from the fixture: these are the module's own defaults, used when the
   endpoint publishes no extrapolation block, and they have to match Python. */
assert.equal(STRATEGY_RULES.minSlickCompounds, 2);
assert.equal(STRATEGY_RULES.extrapolationLimitLaps, 10);
assert.deepEqual(STRATEGY_RULES.extrapolationSigma, [[5, 1.25], [10, 1.64]]);
assert.deepEqual(fixture.baseRules.extrapolation.sigmaBands, STRATEGY_RULES.extrapolationSigma,
  "the case file's bands are the module's bands");

/* ---- 3. compound classes ------------------------------------------------- */
for (const name of ["SOFT", "MEDIUM", "HARD", "HYPERSOFT", "ULTRASOFT", "SUPERSOFT"]) {
  assert.equal(compoundClass(name), "slick", `${name} is a slick`);
}
assert.equal(compoundClass("INTERMEDIATE"), "intermediate");
assert.equal(compoundClass("WET"), "wet");
assert.equal(compoundClass("UNKNOWN"), null, "an unknown name is not assumed to be a slick");
assert.equal(compoundClass(null), null);
assert.ok(isSlick("soft"), "matching is case-insensitive");
assert.ok(isWetWeather(" Intermediate "), "and tolerant of whitespace");
assert.ok(!isSlick("INTERMEDIATE"));

/* ---- 4. the extrapolation ladder ---------------------------------------- */
/* Written as UPPER edges. A first draft used lower edges and every real
   overshoot — the median is one lap — silently got a factor of 1.0. */
assert.equal(extrapolationSigmaFactor(0), 1);
assert.equal(extrapolationSigmaFactor(-3), 1);
assert.equal(extrapolationSigmaFactor(null), 1);
assert.equal(extrapolationSigmaFactor(1), 1.25);
assert.equal(extrapolationSigmaFactor(5), 1.25);
assert.equal(extrapolationSigmaFactor(6), 1.64);
assert.equal(extrapolationSigmaFactor(40), 1.64);
let previous = 0;
for (let over = 0; over <= 12; over += 1) {
  const factor = extrapolationSigmaFactor(over);
  assert.ok(factor >= previous, `the ladder never falls back (${over})`);
  previous = factor;
}

/* ---- 5. observed plans keep the age every stint really started on -------- */
const real = observedPlan([
  { compound: "MEDIUM", startLap: 21, endLap: 52, startAge: 7 },
  { compound: "SOFT", startLap: 1, endLap: 20, startAge: 4 },
]);
assert.deepEqual(real.map((s) => s.compound), ["SOFT", "MEDIUM"], "ordered by when they ran");
assert.deepEqual(real.map((s) => s.startAge), [4, 7],
  "17 % of later stints in the sample started used, so no stint is assumed new");
assert.ok(real.every((s) => s.observed), "and they are marked as observed, not hypothetical");
assert.equal(observedPlan([{ compound: "SOFT", endLap: 20, startAge: null }])[0].startAge, 1,
  "a missing age becomes a new set rather than a hole");

/* ---- 6. what strategy.js relies on -------------------------------------- */
/* The plan goes in and comes back untouched: the editor used to rewrite later
   stints when an earlier one moved, so the plan priced was not the plan shown. */
const plan = [
  { compound: "SOFT", endLap: 40, startAge: 1, observed: true },
  { compound: "MEDIUM", endLap: 20, startAge: 1, observed: true },
];
const before = JSON.stringify(plan);
validatePlan(plan, fixture.baseRules);
assert.equal(JSON.stringify(plan), before, "validation never repairs the plan");

/* With no rules published at all, a plan must not come back as fine. */
const bare = validatePlan([{ compound: "SOFT", endLap: 20 }], {});
assert.equal(bare.priceable, false, "no support model means nothing can be priced");
assert.deepEqual(codes(bare.blockers), ["unknown_compound"]);

/* A lapped car's real strategy is complete over ITS distance. */
const lapped = [
  { compound: "SOFT", endLap: 20, startAge: 1, observed: true },
  { compound: "MEDIUM", endLap: 50, startAge: 1, observed: true },
];
assert.equal(validatePlan(lapped, { ...fixture.baseRules, raceLaps: 50 }).valid, true);
assert.equal(validatePlan(lapped, { ...fixture.baseRules, raceLaps: 52 }).valid, false);

/* ---- 7. how the Lab is wired to it -------------------------------------- */
/* Asserted against the source, because these are the four things that were
   silently done FOR the user and the point of Phase 3 is that they no longer
   are. A behavioural test cannot see a repair that no longer happens. */
const lab = await readFile(new URL("../js/views/strategy.js", import.meta.url), "utf8");

assert.match(lab, /import \{ observedPlan, validatePlan \} from "\.\.\/strategy\/rules\.js";/,
  "the Lab validates through the shared module, not through rules of its own");

/* The compound was swapped when the model could not price it. */
assert.doesNotMatch(lab, /compounds\.includes\(s\.compound\) \? s\.compound : compounds\[0\]/,
  "a real stint keeps the compound it actually ran");
assert.match(lab, /return observedPlan\(\(selected\(\) \|\| \{\}\)\.stints \|\| \[\]\);/,
  "the real plan comes from the canonical reader");

/* Later stints were forced to age 1, and the end lap was clamped into range
   while the stints after it were pushed along to keep the plan legal. */
assert.doesNotMatch(lab, /i === 0 && isNum\(stint\.startAge\)/,
  "every stint starts on the age it really started on, not just the first");
assert.doesNotMatch(lab, /Math\.max\(min, Math\.min\(max, Number\(e\.target\.value\)/,
  "a typed end lap is not clamped back into range");
assert.doesNotMatch(lab, /if \(ui\.plan\[j\]\.endLap <= ui\.plan\[j - 1\]\.endLap\)/,
  "and the stints after it are not pushed along to make the plan legal");
assert.match(lab, /stint\.endLap = Math\.trunc\(v\);/,
  "what is typed is what is validated");

/* A stint whose START moved is a different stint: the band has to know. */
assert.match(lab, /altStart\[i\] !== realStart\[i\]/,
  "a stint counts as changed when its first lap moves, not only its last");
assert.match(lab, /model\.stintSigma \* factor\) \*\* 2/,
  "and an extrapolated stint's term is widened by the measured factor");

/* Nothing is priced until it is both legal and supported. */
assert.match(lab, /const priced = check\.valid && check\.priceable;/,
  "an invalid or unsupported plan gets no verdict");
assert.match(lab, /function planIssues\(/, "and gets its reasons instead");

console.log(`strategy-rules: ${checks} checks passed`);
