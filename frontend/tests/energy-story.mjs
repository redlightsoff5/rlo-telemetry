import assert from "node:assert/strict";
import { compareWithBand, driverSummary, energyLead } from "../js/energyStory.js";

const car = (driver, deployed, band = 2) => ({
  driver,
  deployment: { totalMj: deployed, timePct: 41 },
  recovery: { totalMj: 8, bySource: { BRAKING_REGEN: 4, SUPERCLIPPING: 1, OTHER_REGEN: 3 } },
  sensitivity: { band: { deployedMj: band, recoveredMj: 1.5 } },
  clipping: { lapTimePct: 8 }, taper: { lapTimePct: 10 },
});

assert.match(energyLead([car("A", 6.3), car("B", 5.7)]), /similar amount .* 0\.6 MJ between them is inside .* 2\.0 MJ/,
  "a gap inside the band is never called a difference");
assert.match(energyLead([car("B", 3), car("A", 6.3)]), /^A uses more electrical energy than B: 6\.3 against 3\.0 MJ/);
assert.match(energyLead([car("A", 6.3)]), /^A uses about 6\.3 MJ .* recovers about 8\.0 MJ/);
assert.match(energyLead([{ driver: "A" }]), /no figures/);
assert.equal(compareWithBand(1, null), null);
const s = driverSummary(car("A", 6));
assert.deepEqual(s.topSource, { label: "braking", share: 50 });
assert.equal(driverSummary({ driver: "X" }).topSource, null);
console.log("energy story: ok");
