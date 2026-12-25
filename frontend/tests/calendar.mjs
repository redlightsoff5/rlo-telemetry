import assert from "node:assert/strict";
import {
  countdown, defaultEvent, defaultSession, eventSessions, eventStatus, nextSession, sameCircuit, seasonStatus,
} from "../js/calendarModel.js";

const at = (iso) => Date.parse(iso);
const event = (round, day, location = "X") => ({
  round, name: `GP ${round}`, location, date: `${day}T00:00:00`,
  sessionTimes: [
    { name: "Practice 1", startUtc: `${day}T08:00:00Z` },
    { name: "Qualifying", startUtc: `${day}T12:00:00Z` },
    { name: "Race", startUtc: `${day}T18:00:00Z` },
  ],
});
const events = [event(1, "2027-03-14", "Sakhir"), event(2, "2027-03-21")];

// Before the season.
const winter = at("2026-12-25T00:00:00Z");
assert.equal(seasonStatus(events, winter), "upcoming");
assert.equal(defaultEvent(events, winter).round, 1);
assert.equal(nextSession(events, winter).session.code, "FP1");

// Mid-weekend: practice has data, the race does not, so practice is what opens.
const friday = at("2027-03-14T10:00:00Z");
assert.equal(eventStatus(events[0], friday), "live");
assert.equal(seasonStatus(events, friday), "running");
assert.equal(defaultSession(events[0], friday).code, "FP1");
assert.equal(eventSessions(events[0], at("2027-03-14T18:30:00Z"))[2].status, "live");

// After round 1 the season opens on round 1's race, not on round 2.
const monday = at("2027-03-15T10:00:00Z");
assert.equal(defaultEvent(events, monday).round, 1);
assert.equal(defaultSession(events[0], monday).code, "R");
assert.equal(nextSession(events, monday).event.round, 2);
assert.equal(seasonStatus(events, at("2028-01-01T00:00:00Z")), "done");
assert.equal(nextSession(events, at("2028-01-01T00:00:00Z")), null);

// Old seasons may have no session times at all.
assert.equal(eventStatus({ date: "2018-03-25T00:00:00", sessions: ["Race"] }, winter), "done");

assert.equal(countdown(79 * 864e5 + 4 * 36e5), "79 days 4 h");
assert.equal(countdown(3 * 36e5 + 12 * 6e4), "3 h 12 min");
assert.equal(countdown(-1), null);

assert.equal(sameCircuit({ location: "Monte Carlo" }, [{ location: "Monaco", round: 6 }]).round, 6);
assert.equal(sameCircuit({ location: "Portimão" }, [{ location: "Monza" }]), null);
console.log("calendar model: ok");
