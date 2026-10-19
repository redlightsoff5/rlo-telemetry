/* The title simulator's arithmetic, against the 2026 position after round 17
 * that the COTA analysis was checked on (Antonelli 340, Russell 238, ...). */
import assert from "node:assert/strict";
import { simulate, earliestTitles, pointsFor, duplicates } from "../js/championshipSim.js";

const drivers = [
  { code: "ANT", name: "Antonelli", points: 340 }, { code: "RUS", name: "Russell", points: 238 },
  { code: "HAM", name: "Hamilton", points: 229 }, { code: "VER", name: "Verstappen", points: 221 },
  { code: "LEC", name: "Leclerc", points: 215 }, { code: "NOR", name: "Norris", points: 201 },
  { code: "PIA", name: "Piastri", points: 138 },
];
const calendar = [18, 19, 20, 21, 22, 23].map((round) => ({ round, name: `R${round}`, sprint: false }));

assert.equal(pointsFor(1), 25);
assert.equal(pointsFor(10), 1);
assert.equal(pointsFor(11), 0);
assert.equal(pointsFor(1, true), 8);
assert.equal(pointsFor(null), 0);

// Nothing entered: nothing played, 150 points still available, Antonelli needs 49.
let sim = simulate({ drivers, calendar });
assert.equal(sim.played, 0);
assert.equal(sim.final.remaining, 150);
assert.equal(sim.final.toClinch, 49);
assert.equal(sim.decided, null);

// The scenario checked by brute force: win, Russell P10, Hamilton P5 seals it at COTA.
sim = simulate({ drivers, calendar, results: { 18: { race: { ANT: 1, RUS: 10, HAM: 5, VER: 2, LEC: 3 } } } });
assert.equal(sim.decided?.code, "ANT");
assert.equal(sim.decided?.round, 18);

// Russell P9 (2 pts) leaves it open: the lead is exactly 125, not above it.
sim = simulate({ drivers, calendar, results: { 18: { race: { ANT: 1, RUS: 9, HAM: 5 } } } });
assert.equal(sim.decided, null);
assert.equal(sim.final.table[0].code, "ANT");

// A win with Russell second is not enough.
sim = simulate({ drivers, calendar, results: { 18: { race: { ANT: 1, RUS: 2 } } } });
assert.equal(sim.decided, null);

// Eliminations: after 18, Norris (201 + 125 = 326) cannot reach 365.
sim = simulate({ drivers, calendar, results: { 18: { race: { ANT: 1, RUS: 2 } } } });
assert.equal(sim.final.table.find((r) => r.code === "NOR").alive, false);
assert.equal(sim.final.table.find((r) => r.code === "RUS").alive, true);   // 256 + 125 = 381 >= 365
// With Russell scoring nothing he is out too: 238 + 125 = 363 < 365.
sim = simulate({ drivers, calendar, results: { 18: { race: { ANT: 1 } } } });
assert.equal(sim.final.table.find((r) => r.code === "RUS").alive, false);

// Best case: Antonelli can win it at COTA; Norris (201 + 150 = 351) only on the
// last day; Piastri (138 + 150 = 288) cannot win it at all.
const earliest = earliestTitles({ drivers, calendar });
assert.equal(earliest.ANT.round, 18);
assert.ok(earliest.RUS.round > 18);
assert.equal(earliest.NOR.round, 23);
assert.equal(earliest.PIA, null);

// Sprint rounds count.
const withSprint = [{ round: 1, name: "S", sprint: true }, { round: 2, name: "R", sprint: false }];
sim = simulate({
  drivers: drivers.slice(0, 2), calendar: withSprint,
  results: { 1: { race: { RUS: 1 }, sprint: { RUS: 1 } } },
});
assert.equal(sim.final.table.find((r) => r.code === "RUS").points, 238 + 25 + 8);
assert.equal(sim.final.remaining, 25);

assert.deepEqual(duplicates({ A: 1, B: 1, C: 2 }), [1]);
assert.deepEqual(duplicates({ A: 1, B: 2 }), []);

console.log("championship-sim: all checks passed");
