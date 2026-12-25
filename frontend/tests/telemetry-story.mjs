import assert from "node:assert/strict";
import {
  compareLaps, drivingPoints, observations, quickComparisons, shortName, stretches, valueAt,
} from "../js/telemetryStory.js";

const near = (a, b, e = 1e-9) => assert.ok(Math.abs(a - b) < e, `${a} vs ${b}`);

// Stretches cover the lap once, with no holes, and close corners stay together.
const corners = [{ distance: 300, label: "1" }, { distance: 400, label: "2" }, { distance: 1000, label: "3" }];
const cut = stretches(corners, 2000);
assert.deepEqual(cut.map((r) => [r.label, r.from, r.to]), [["T1–T2", 0, 700], ["T3", 700, 2000]]);
assert.deepEqual(stretches([], 2000), []);
near(valueAt([0, 10, 20], [0, 1, 3], 15), 2);

const distance = Array.from({ length: 201 }, (_, i) => i * 10);
const ref = {
  id: "a", driver: "AAA", label: "AAA · 2026", speed: distance.map((d) => (d > 900 && d < 1100 ? 120 : 300)),
  brake: distance.map((d) => (d >= 900 && d < 1000 ? 1 : 0)),
  throttle: distance.map((d) => (d >= 900 && d < 1100 ? 0 : 100)), sectorTimes: { s1: 20, s2: 30, s3: 10 },
};
const rival = {
  ...ref, id: "b", driver: "BBB", label: "BBB · 2026",
  speed: ref.speed.map((v) => (v === 120 ? 110 : 305)),
  brake: distance.map((d) => (d >= 860 && d < 1000 ? 1 : 0)),
  sectorTimes: { s1: 19.95, s2: 30.2, s3: 10 },
  // The rival gains 0.05 in T1–T2 and loses 0.20 in T3.
  delta: distance.map((d) => (d <= 700 ? -0.05 * (d / 700) : -0.05 + 0.2 * ((d - 700) / 1300))),
};
const data = { reference: "a", drivers: [{ ...ref, delta: distance.map(() => 0) }, rival], distance, corners, lapDistance: 2000 };
const story = compareLaps(data, "b");
near(story.gap, 0.15, 1e-9);
near(story.regions.reduce((sum, r) => sum + r.gain, 0), story.gap, 1e-9);
assert.equal(story.headline, "AAA is 0.150 s quicker than BBB");
assert.equal(story.best.label, "T3");
assert.equal(story.worst.label, "T1–T2");
assert.match(story.detail, /AAA gains most around T3 \(0\.20 s\)\. BBB takes most back around T1–T2 \(0\.05 s\)\./);
assert.ok(story.regions[1].notes.includes("AAA +10 km/h at the slowest point"));
assert.ok(story.regions[1].notes.includes("AAA brakes ~40 m later"));
near(story.sectors[0].gain, -0.05, 1e-9);
assert.equal(compareLaps(data, "a"), null);

// Differences the sampling cannot tell apart are not reported.
assert.deepEqual(observations({ slowest: 100, brakeAt: 50 }, { slowest: 102, brakeAt: 60 }, "A", "B"), []);
assert.equal(drivingPoints(distance, { speed: [], brake: null }, 0, 100).brakeAt, null);

const field = [
  { driver: "A1", team: "A", bestSeconds: 80 }, { driver: "B1", team: "B", bestSeconds: 80.1 },
  { driver: "A2", team: "A", bestSeconds: 80.2 }, { driver: "X", team: "C", bestSeconds: null },
];
assert.deepEqual(quickComparisons(field, "A2").map((q) => [q.id, q.drivers.join()]),
  [["top2", "A1,B1"], ["top3", "A1,B1,A2"], ["mate", "A2,A1"], ["fastest", "A1,A2"]]);
assert.deepEqual(quickComparisons(field.slice(0, 1), "A1"), []);
assert.equal(shortName({ driver: "ALO", label: "ALO · 2025" }, [{ driver: "ALO" }, { driver: "ALO" }]), "ALO · 2025");
console.log("telemetry story: ok");
