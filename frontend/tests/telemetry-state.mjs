import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const moduleUrl = new URL("../js/telemetryState.js", import.meta.url);
const source = await readFile(moduleUrl, "utf8");
const telemetryState = await import(`data:text/javascript;base64,${Buffer.from(source).toString("base64")}`);

const comparison = telemetryState.canonicalTelemetryComparison({
  reference: {
    year: 2026, eventKey: "Zandvoort", round: 5, session: "Qualifying",
    driver: "alo", selectionRule: "fastest",
  },
  comparisons: [{
    sessionRef: { year: 2025, eventKey: "Zandvoort", round: 15, session: "Q" },
    driver: "ALO", selectionRule: "manual", lapNumber: 24,
  }],
});

assert.equal(comparison.reference.sessionRef.eventKey, "zandvoort");
assert.equal(comparison.reference.sessionRef.session, "Q");
assert.equal(comparison.comparisons[0].lapNumber, 24);
assert.ok(telemetryState.comparisonAnchoredToSession(comparison, {
  year: 2026, round: 5, session: "Q",
}));

const encoded = telemetryState.serializeTelemetryComparison(comparison);
assert.deepEqual(telemetryState.deserializeTelemetryComparison(encoded), comparison);
assert.equal(telemetryState.deserializeTelemetryComparison("not-json"), null);
assert.throws(() => telemetryState.canonicalLapRef({
  year: 2026, eventKey: "zandvoort", round: 5, session: "Q",
  driver: "ALO", selectionRule: "manual",
}));

console.log("telemetry state: 8 checks passed");
