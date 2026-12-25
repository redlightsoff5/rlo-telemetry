import assert from "node:assert/strict";
import {
  changedLaps, commonCompound, createSelection, isIncluded, measure, runs, teams, toggleLap, verdict,
} from "../js/racePaceModel.js";

const stint = (driver, team, compound, times, skip = []) => ({
  driver, team, compound, stint: 1, color: "#fff",
  laps: times.map((seconds, i) => ({
    lap: i + 1, stintLap: i + 1, age: i + 1, seconds,
    auto: seconds != null && !skip.includes(i + 1), reason: skip.includes(i + 1) ? "cool-down lap" : null,
  })),
});
const a = stint("A", "T", "SOFT", [90, 90.1, 90.2, 90.3, 90.4, 120, null], [6]);
const b = stint("B", "T", "SOFT", [90.5, 90.5, 90.5, 90.5, 90.5]);
const c = stint("C", "U", "HARD", [89, 89, 89, 89, 89]);
const all = [a, b, c];
const sel = createSelection();
const near = (x, y) => assert.ok(Math.abs(x - y) < 1e-9, `${x} vs ${y}`);

assert.equal(commonCompound(all, sel), "SOFT");
let rows = runs(all, sel, { compound: "SOFT" });
assert.deepEqual(rows.map((r) => [r.stint.driver, r.n]), [["A", 5], ["B", 5]]);
near(rows[0].median, 90.2);
near(rows[1].gap, 0.3);
near(rows[0].slope, 0.1);

// The fuel correction carries every lap to the first one's fuel.
near(measure(a, sel, { fuel: 0.035 }).points[4].seconds, 90.4 + 4 * 0.035);

// Excluding a lap changes the numbers; putting it back forgets the change.
toggleLap(sel, a, a.laps[0]);
assert.equal(isIncluded(sel, a, a.laps[0]), false);
assert.equal(changedLaps(sel), 1);
near(measure(a, sel).median, 90.25);
assert.equal(runs(all, sel, { compound: "SOFT" }).length, 1, "four laps are no longer a long run");
toggleLap(sel, a, a.laps[0]);
assert.equal(changedLaps(sel), 0);
assert.equal(sel.size, 0);

// A lap the server left out can be brought in; a lap with no time cannot.
toggleLap(sel, a, a.laps[5]);
assert.equal(measure(a, sel).n, 6);
toggleLap(sel, a, a.laps[6]);
assert.equal(changedLaps(sel), 1);
sel.clear();

const byTeam = teams(runs(all, sel, { compound: "ALL" }));
assert.deepEqual(byTeam.map((t) => [t.team, t.n]), [["U", 5], ["T", 10]]);
rows = runs(all, sel, { compound: "SOFT" });
assert.match(verdict(rows, (r) => r.stint.driver), /^A has the best race pace, 0\.30 s a lap quicker than B\.$/);
assert.match(verdict([], String), /No run/);
console.log("race pace: ok");
