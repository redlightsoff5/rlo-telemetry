import rawAssert from "node:assert/strict";
import { readFile } from "node:fs/promises";

/* Count every assertion so the summary line cannot drift from reality. */
let checks = 0;
const assert = new Proxy(rawAssert, {
  apply(target, thisArg, args) { checks += 1; return Reflect.apply(target, thisArg, args); },
  get(target, prop) {
    const value = target[prop];
    if (typeof value !== "function") return value;
    return (...args) => { checks += 1; return value.apply(target, args); };
  },
});

const stateSource = await readFile(new URL("../js/telemetryState.js", import.meta.url), "utf8");
const stateUrl = `data:text/javascript;base64,${Buffer.from(stateSource).toString("base64")}`;
const modelSource = (await readFile(new URL("../js/telemetryModel.js", import.meta.url), "utf8"))
  .replace("./telemetryState.js", stateUrl);
const model = await import(`data:text/javascript;base64,${Buffer.from(modelSource).toString("base64")}`);
const telemetryState = await import(stateUrl);

const ref = (year, lap, { driver = "ALO", round = year === 2026 ? 9 : year === 2025 ? 12 : 10, session = "Q", rule = "fastest" } = {}) => ({
  sessionRef: { year, eventKey: "silverstone", round, session },
  driver, selectionRule: rule,
  ...(rule === "manual" ? { lapNumber: lap } : {}),
});

const refs = [ref(2026, 5), ref(2025, 8), ref(2024, 11)];
const ids = refs.map((lapRef, index) => model.resolvedSeriesId(lapRef, [5, 8, 11][index]));
assert.equal(new Set(ids).size, 3);
assert.match(ids[0], /^2026:silverstone:r9:Q:ALO:5$/);

let focus = model.toggleSeriesId(new Set(), ids[2]);
assert.deepEqual([...focus], [ids[2]]);
focus = model.toggleSeriesId(focus, ids[2]);
assert.equal(focus.size, 0);
const hidden = model.toggleSeriesId(new Set(), ids[1]);
assert.ok(hidden.has(ids[1]));
assert.ok(!hidden.has(ids[0]));
assert.deepEqual(model.referenceFirst(ids, ids[1]), [ids[1], ids[0], ids[2]]);

const laps = {
  laps: [
    { lap: 1, seconds: 91, clean: false },
    { lap: 2, seconds: 92, clean: true },
    { lap: 3, seconds: 90, clean: true },
  ],
};
assert.equal(model.lapForRule(laps, "fastest").lap, 3);
assert.equal(model.lapForRule(laps, "representative").lap, 3);
assert.equal(model.lapForRule(laps, "manual", 2).lap, 2);
assert.equal(model.lapForRule(laps, "manual", 99), null);

assert.equal(model.selectionUsesComparisonService(refs, refs[0].sessionRef), true);
assert.equal(model.selectionUsesComparisonService([refs[0], ref(2026, 7, { driver: "NOR" })], refs[0].sessionRef), false);

const makeSeries = (year, id, { rpm = true, drs = true } = {}) => ({
  id,
  source: {
    sessionRef: { year, eventKey: "silverstone", round: year === 2026 ? 9 : year === 2025 ? 12 : 10, session: "Q", event: "British Grand Prix" },
    driver: { abbreviation: "ALO", name: "Fernando Alonso", team: "Aston Martin" },
    lap: { number: year === 2026 ? 5 : year === 2025 ? 8 : 11, selectionRule: "fastest", time: "1:30.000", sectorTimes: { s1: 29, s2: 31, s3: 30 } },
  },
  driver: "ALO", driverName: "Fernando Alonso", team: "Aston Martin", color: "#229971", styleIndex: 0,
  year, eventKey: "silverstone", event: "British Grand Prix", round: year === 2026 ? 9 : year === 2025 ? 12 : 10,
  session: "Q", lap: year === 2026 ? 5 : year === 2025 ? 8 : 11, selectionRule: "fastest",
  lapSeconds: 90 + (2026 - year), lapTime: `1:${30 + (2026 - year)}.000`, lapDistance: 5891,
  speed: [200, 300], throttle: [80, 100], brake: [1, 0], gear: [5, 8],
  ...(rpm ? { rpm: [10000, 12000] } : {}),
  ...(drs ? { drs: [0, 1] } : {}),
  delta: [0, 2026 - year], time: [0, 90 + (2026 - year)], x: [0, 1], y: [0, 1],
  channelAvailability: {
    speed: { available: true }, throttle: { available: true }, brake: { available: true }, gear: { available: true },
    rpm: rpm ? { available: true } : { available: false, reason: "unavailable" },
    drs: drs ? { available: true } : { available: false, reason: "unavailable" },
    phase: { available: false, reason: "unavailable" }, x: { available: true }, y: { available: true },
  },
});

const rawSeries = [
  makeSeries(2026, ids[0]),
  makeSeries(2025, ids[1], { rpm: false }),
  makeSeries(2024, ids[2], { drs: false }),
];
const adapted = model.adaptCrossSessionPayload({
  referenceSeriesId: ids[0], series: rawSeries, distance: [0, 5891], lapDistance: 5891,
  referenceTime: [0, 90], corners: [], sectorBounds: [], compatibility: { status: "warning", warnings: [] },
  dominance: { miniSectorCount: 2, miniSectors: { winner: [0, 1], margin: [0.01, 0.02], wins: [1, 1, 0] } },
}, { currentYear: 2026, currentSession: "Q" });

assert.deepEqual(adapted.data.drivers.map((series) => series.label), ["ALO · 2026", "ALO · 2025", "ALO · 2024"]);
assert.deepEqual(adapted.data.drivers.map((series) => series.dashIndex), [0, 1, 2]);
assert.equal(adapted.data.reference, ids[0]);
assert.equal(adapted.data.channelAvailability.rpm.availableCount, 2);
assert.deepEqual(adapted.data.channelAvailability.rpm.unavailableFor, [ids[1]]);
assert.equal("rpm" in adapted.data.drivers[1], false);
assert.equal(adapted.data.drivers[1].channelAvailability.rpm.available, false);
assert.equal(adapted.data.drivers[2].channelAvailability.drs.available, false);
assert.equal(adapted.dominance.drivers[1].id, ids[1]);
assert.equal(adapted.data.compatibility.status, "warning");

const gate = model.createRequestGate();
const stale = gate.begin();
const latest = gate.begin();
assert.equal(gate.isCurrent(stale), false);
assert.equal(gate.isCurrent(latest), true);

const historicalReferenceState = telemetryState.canonicalTelemetryComparison({
  reference: refs[1],
  comparisons: [refs[0], ref(2024, 15, { driver: "VER" })],
});
assert.equal(telemetryState.comparisonAnchoredToSession(historicalReferenceState, {
  year: 2026, round: 9, session: "Q",
}), true);
const restored = telemetryState.deserializeTelemetryComparison(
  telemetryState.serializeTelemetryComparison(historicalReferenceState),
);
assert.deepEqual(restored, historicalReferenceState);

/* ---- same-session fast path: the GET adapter must produce the same shape ---- */
const sameSessionSelections = [
  { lapRef: { sessionRef: { year: 2026, eventKey: "silverstone", round: 9, session: "Q" }, driver: "ALO", selectionRule: "fastest", lapNumber: null },
    driver: { name: "Fernando Alonso", team: "Aston Martin" }, lap: { sectorTimes: { s1: 29, s2: 31, s3: 30 } } },
  { lapRef: { sessionRef: { year: 2026, eventKey: "silverstone", round: 9, session: "Q" }, driver: "NOR", selectionRule: "manual", lapNumber: 12 },
    driver: { name: "Lando Norris", team: "McLaren" }, lap: { sectorTimes: { s1: 29.4, s2: 31.2, s3: 30.1 } } },
];
const sameSession = model.adaptSameSessionPayload({
  reference: "ALO",
  drivers: [
    { driver: "ALO", lap: 5, lapTime: "1:30.000", speed: [200, 300], delta: [0, 0], team: "Aston Martin" },
    { driver: "NOR", lap: 12, lapTime: "1:30.400", speed: [201, 299], delta: [0, 0.4], team: "McLaren" },
  ],
  distance: [0, 5891],
}, {
  sessionRef: { year: 2026, eventKey: "silverstone", round: 9, session: "Q" },
  event: "British Grand Prix",
  selections: sameSessionSelections,
  currentYear: 2026,
});
assert.equal(sameSession.reference, "2026:silverstone:r9:Q:ALO:5");
assert.equal(sameSession.drivers[1].id, "2026:silverstone:r9:Q:NOR:12");
assert.equal(sameSession.drivers[1].selectionRule, "manual");
// One season on screen means the label stays short; no year suffix noise.
assert.equal(sameSession.drivers[0].label, "ALO · 2026");
assert.equal(sameSession.compatibility.status, "normal");
assert.equal(sameSession.channelAvailability.speed.availableCount, 2);

/* ---- a rendered series must key back to its selector source ----------------
   The selector predicts "fastest" from the lap catalogue; the backend resolves
   it through pick_fastest, which prefers an accurate lap and can land
   elsewhere. The controller reconciles the two by keying the response back to
   the source, so that mapping has to hold for both adapters or the selector
   would advertise a lap the analysis never used. */
for (const adaptedPayload of [adapted.data, sameSession]) {
  for (const series of adaptedPayload.drivers) {
    const prefix = model.seriesPrefix({ sessionRef: series.source.sessionRef, driver: series.driver });
    assert.equal(`${prefix}:${series.lap}`, series.id);
  }
}
// And a resolved lap that differs from the catalogue prediction still keys home.
const drifted = { ...sameSession.drivers[0], lap: 5, id: "2026:silverstone:r9:Q:ALO:5" };
assert.equal(
  `${model.seriesPrefix({ sessionRef: drifted.source.sessionRef, driver: drifted.driver })}:${drifted.lap}`,
  drifted.id,
);
/* The SELECTION key is a different thing and deliberately carries more: two
   laps of one driver are two selections, and keying them both on "ALO" is what
   used to make the second silently replace the first. */
const slot = (rule, lapNumber) => model.sourceKey({
  sessionRef: drifted.source.sessionRef, driver: "ALO", selectionRule: rule, lapNumber,
});
assert.notEqual(slot("manual", 5), slot("manual", 8));
assert.equal(slot("manual", 5), "2026:silverstone:r9:Q:ALO:manual:5");
assert.equal(slot("fastest"), "2026:silverstone:r9:Q:ALO:fastest");
// The stable series ID it resolves to is unchanged in shape, which is what the
// backend, focus/hide, the corner table and the G-G chart all key on.
assert.equal(model.resolvedSeriesId({
  sessionRef: drifted.source.sessionRef, driver: "ALO", selectionRule: "manual", lapNumber: 8,
}, 8), "2026:silverstone:r9:Q:ALO:8");

/* ---- export contract: full identity, and absent channels stay absent ---- */
const csv = model.telemetryCsv(adapted.data);
assert.equal(csv.length, adapted.data.drivers.length * adapted.data.distance.length);
for (const field of ["series_id", "year", "event", "session", "driver", "lap", "selection_rule"]) {
  assert.ok(field in csv[0], `CSV row is missing ${field}`);
}
assert.equal(csv[0].series_id, ids[0]);
assert.equal(csv[0].year, 2026);
assert.equal(csv[0].session, "Q");
assert.equal(csv[0].driver, "ALO");
assert.equal(csv[0].lap, 5);
assert.equal(csv[0].selection_rule, "fastest");
assert.equal(csv[0].event, "silverstone");
// The 2025 series has no RPM: it must export empty, never a fabricated 0.
const row2025 = csv.find((row) => row.series_id === ids[1]);
assert.equal(row2025.rpm, "");
assert.notEqual(row2025.rpm, 0);
assert.equal(row2025.speed_kmh, 200);
// The 2024 series has no DRS, and nothing has phase.
assert.equal(csv.find((row) => row.series_id === ids[2]).drs, "");
assert.equal(csv[0].phase, "");

/* ---- map export carries the subject's identity, not just a value column ---- */
const dominanceCsv = model.mapCsv(adapted.data, adapted.dominance, "dominance");
assert.equal(dominanceCsv.length, 2);
assert.equal(dominanceCsv[0].winner_series_id, ids[0]);
assert.equal(dominanceCsv[1].winner_series_id, ids[1]);
assert.equal(dominanceCsv[0].margin_s, 0.01);
const speedCsv = model.mapCsv(adapted.data, adapted.dominance, "speed", adapted.data.drivers[1]);
assert.equal(speedCsv[0].series_id, ids[1]);
assert.equal(speedCsv[0].year, 2025);
assert.equal(speedCsv[0].map_mode, "speed");
assert.equal(speedCsv[0].value, 200);
// A map subject that lacks the mode's channel exports empty, not zero.
assert.equal(model.mapCsv(adapted.data, adapted.dominance, "rpm", adapted.data.drivers[1])[0].value, "");

/* ---- map subject is display state only: it cannot touch reference or delta ---- */
const beforeReference = adapted.data.reference;
const beforeDeltas = adapted.data.drivers.map((series) => series.delta.at(-1));
model.mapCsv(adapted.data, adapted.dominance, "speed", adapted.data.drivers[2]);
assert.equal(adapted.data.reference, beforeReference);
assert.deepEqual(adapted.data.drivers.map((series) => series.delta.at(-1)), beforeDeltas);

const workspaceSource = await readFile(new URL("../js/telemetryWorkspace.js", import.meta.url), "utf8");
assert.match(workspaceSource, /rlo\.telemetry\.mapSubject/);
assert.match(workspaceSource, /rlo\.telemetry\.mapMode/);
// Map subject must never be written from the reference recalculation path.
assert.doesNotMatch(workspaceSource, /ui\.mapSubject\s*=\s*data\.reference/);
const mainSource = await readFile(new URL("../js/main.js", import.meta.url), "utf8");
/* The section you are in has to stay visible in the nav, which is a scrolling
   strip on a phone. What that costs is easy to get wrong, so the guarantee is
   pinned by its three failure modes rather than by the name of one call:
     - measuring before layout, which reads 0 and silently gives up;
     - scrollIntoView, which satisfies a horizontal request by scrolling every
       scrollable ancestor including the page;
     - requestAnimationFrame, which never runs in a tab that is not
       compositing, leaving the nav wrong when that tab is brought forward. */
const navKeeper = mainSource.split("function ")
  .find((chunk) => chunk.startsWith("keepActiveNavVisible"));
// Prose naming the rejected approach is not a use of it, so comments come out
// first — the same rule the braking regression test applies to pick_fastest.
const navBody = navKeeper.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/\/\/.*/g, " ");
assert.match(navBody, /nodes\.nav\.scrollLeft\s*=/, "the strip's own scroll is what moves");
assert.doesNotMatch(navBody, /scrollIntoView/, "scrolling the page is not part of the request");
assert.doesNotMatch(navBody, /requestAnimationFrame/, "a hidden tab still has to come back correct");
assert.match(navBody, /setTimeout\(/, "measured after layout, not during the mount");
assert.match(navBody, /scrollWidth <= nodes\.nav\.clientWidth/, "a strip that fits is left alone");

const css = await readFile(new URL("../css/telemetry.css", import.meta.url), "utf8");
assert.match(css, /--trace-pct:\s*65/);
assert.match(css, /grid-template-areas:\s*"traces" "map"/);
assert.match(css, /@media \(max-width: 1100px\)/);
assert.match(css, /@media \(max-width: 760px\)/);
assert.match(css, /@media \(max-width: 430px\)/);
assert.match(css, /\.lap-cell \{ width: 36px; height: 38px/);

console.log(`telemetry phase 2: ${checks} checks passed`);
