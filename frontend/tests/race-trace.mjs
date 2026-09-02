/* The race trace: what it reads, and what pressing a lap on it produces.
 *
 * The arithmetic is pinned on the Python side against a race whose events were
 * placed on purpose. What is pinned here is the wiring — that a lap on the
 * chart becomes an exact canonical LapRef, that Open-in is the existing
 * primitive rather than a second navigation path, and that nothing on this
 * chart is drawn at a position inside a lap the timing feed never located.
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
const src = await read("../js/views/raceTrace.js");
/* Prose explaining why a rule exists is not a breach of it, so the checks that
   forbid a concept read the code with its comments taken out — the same rule
   the braking regression test applies to pick_fastest. */
const code = src.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/\/\/.*/g, " ");

/* ---- an exact race lap, built the canonical way -------------------------- */
const telemetryState = await import("../js/telemetryState.js");
const model = await import("../js/telemetryModel.js");

const trace = { year: 2026, eventKey: "silverstone", round: 9, session: "R" };
const raceLapRef = (driver, lap) => telemetryState.canonicalLapRef({
  sessionRef: {
    year: trace.year, eventKey: trace.eventKey, round: trace.round, session: trace.session,
  },
  driver,
  selectionRule: "manual",
  lapNumber: lap,
});

const picked = raceLapRef("HAD", 19);
assert.equal(picked.driver, "HAD");
assert.equal(picked.lapNumber, 19, "the lap that was clicked");
assert.equal(picked.selectionRule, "manual", "never 'fastest'");
assert.equal(picked.sessionRef.session, "R");
assert.equal(model.resolvedSeriesId(picked, 19), "2026:silverstone:r9:R:HAD:19",
  "and it resolves to the same stable identity every other surface uses");

/* A race LapRef differs from the same driver's qualifying lap by session, so
   the two can never be confused for one another. */
const qualifying = telemetryState.canonicalLapRef({
  sessionRef: { ...picked.sessionRef, session: "Q" }, driver: "HAD",
  selectionRule: "manual", lapNumber: 19,
});
assert.notEqual(model.resolvedSeriesId(picked, 19), model.resolvedSeriesId(qualifying, 19));

/* ---- the view builds exactly that, and hands it to the shared primitive --- */
assert.match(src, /canonicalLapRef\(\{[\s\S]*?selectionRule: "manual",[\s\S]*?lapNumber: row\.lap,/,
  "the clicked lap is what travels, as an exact manual LapRef");
assert.match(src, /openInControl\(ref, \{/, "Open-in is the existing control");
assert.doesNotMatch(src, /state\.telemetryComparison\s*=|navigate\("telemetry"\)/,
  "the view does not re-implement navigation of its own");
assert.match(src, /import \{ openInControl, lapLabel \} from "\.\.\/ui\/openIn\.js"/);

/* ---- lap domain, and nothing finer --------------------------------------- */
assert.match(src, /Whole-lap bands/, "flags are bands of whole laps");
assert.doesNotMatch(code, /distance|metres|\bmetro\b/i,
  "nothing on this chart is placed at a position inside a lap");
const bandsBlock = src.split("function bands()")[1].split("function positionTicks")[0];
assert.match(bandsBlock, /trace\.events\.redFlag/);
assert.match(bandsBlock, /trace\.events\.safetyCar/);
assert.match(bandsBlock, /trace\.events\.virtualSafetyCar/);
/* Consecutive flagged laps become one band; they are not drawn as one band
   across a gap where the flag was not out. */
assert.match(bandsBlock, /if \(run && lap === run\.to \+ 1\) run\.to = lap;/);

/* ---- gaps ---------------------------------------------------------------- */
const gapBlock = src.split("function gapToReference")[1].split("/* ---------------- chart")[0];
assert.match(gapBlock, /if \(!ref\) return row\.gapToLeader;/,
  "against the leader, the service's own cumulative-time gap is used");
assert.match(gapBlock, /mine - theirs/,
  "against a driver, the two cumulative times are subtracted");
assert.match(gapBlock, /if \(!isNum\(mine\) \|\| !isNum\(theirs\)\) return null/,
  "a lap the reference did not run has no gap, rather than a zero");
assert.doesNotMatch(gapBlock, /lapSeconds|lapTime/,
  "never summed from displayed lap times");

/* ---- selecting a lap changes the selection, not the question -------------- */
assert.match(src, /ui\.picked = \{ seriesId: hover\.item\.id, lap: hover\.row\.lap \}/,
  "a pick is a series ID and a lap");
/* The click handler has to be registered before the function returns, or the
   whole interaction is unreachable code that silently does nothing — which is
   exactly what it was until this was checked. */
assert.ok(src.indexOf('box.addEventListener("pointerup"') < src.lastIndexOf("  return root;"),
  "the click listener is reachable");

/* ---- only the facts that exist ------------------------------------------- */
const chipsBlock = src.split("function factChips")[1].split("function chip(")[0];
for (const guard of [/isNum\(row\.position\)/, /isNum\(row\.lapSeconds\)/,
  /if \(row\.compound\)/, /isNum\(row\.stint\)/]) {
  assert.match(chipsBlock, guard, "every chip is guarded by whether its value exists");
}
assert.match(chipsBlock, /isNum\(row\.lapsDown\) && row\.lapsDown > 0/,
  "being a lap down is stated explicitly, not left to be read off the seconds");
assert.match(chipsBlock, /abajo/, "and it is said in words beside the time gap");
assert.match(chipsBlock, /ABANDONO/, "a retirement is stated on the lap it happened");
assert.doesNotMatch(chipsBlock, /\|\| 0\b|\?\? 0\b/, "no missing value becomes a zero");

/* ---- exports ------------------------------------------------------------- */
const csvBlock = src.split("csv: () =>")[1].split("});")[0];
for (const field of ["serie_id", "temporada", "evento", "piloto", "vuelta", "posicion",
  "tiempo_acumulado_s", "gap_lider_s", "stint", "compuesto",
  "vida_neumatico_vueltas", "estado_pista"]) {
  assert.ok(csvBlock.includes(field), `the export carries ${field}`);
}
assert.ok(csvBlock.includes("vueltas_de_retraso"), "including how many laps down");

/* ---- one session, and no reload to change a filter ----------------------- */
const apiSrc = await read("../js/api.js");
assert.match(apiSrc, /raceTrace: \(base\) => get\(`\/api\/v2\/racetrace\?\$\{base\}`\)/,
  "one endpoint for the whole race");
assert.doesNotMatch(code, /\bapi\./, "the view issues no requests of its own");
const refreshBlock = src.split("function refresh()")[1].split("\n  /*")[0];
assert.match(refreshBlock, /chart\.update\(spec\(\)\)/, "a filter change is a redraw");
assert.doesNotMatch(refreshBlock, /fetch|await/, "and never a fetch");

/* ---- the chart forwards what the view needs to identify a point ---------- */
const linesSrc = await read("../js/charts/lines.js");
assert.match(linesSrc, /onActive: opts\.onActive/,
  "linesSpec forwards the hover callback, or the view can never know which point");
assert.match(linesSrc, /pointHits/, "and can hit-test individual points on request");
/* Off by default, so the charts that only want a shared hover column are
   unaffected by twenty series of sixty laps' worth of extra regions. */
assert.match(linesSrc, /if \(!dim && opts\.pointHits\)/);

console.log(`race trace: ${checks} checks passed`);
