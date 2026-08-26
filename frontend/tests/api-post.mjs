import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const source = await readFile(new URL("../js/api.js", import.meta.url), "utf8");
const client = await import(`data:text/javascript;base64,${Buffer.from(source).toString("base64")}`);

const calls = [];
globalThis.fetch = async (path, options) => {
  calls.push({ path, options });
  return {
    ok: true,
    status: 200,
    json: async () => ({ referenceSeriesId: "2026:zandvoort:r5:Q:ALO:1" }),
  };
};

const payload = {
  reference: {
    year: 2026, eventKey: "zandvoort", round: 5, session: "Q",
    driver: "ALO", selectionRule: "fastest",
  },
  comparisons: [{
    year: 2025, eventKey: "zandvoort", round: 15, session: "Q",
    driver: "ALO", selectionRule: "fastest",
  }],
};

const first = await client.api.telemetryComparison(payload);
const second = await client.api.telemetryComparison(payload);
assert.equal(first.referenceSeriesId, "2026:zandvoort:r5:Q:ALO:1");
assert.deepEqual(second, first);
assert.equal(calls.length, 1);
assert.equal(calls[0].path, "/api/v2/telemetry/compare");
assert.equal(calls[0].options.method, "POST");
assert.equal(calls[0].options.headers.Accept, "application/json");
assert.equal(calls[0].options.headers["Content-Type"], "application/json");
assert.deepEqual(JSON.parse(calls[0].options.body), payload);

console.log("api post: 8 checks passed");
