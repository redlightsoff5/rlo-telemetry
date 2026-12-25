/* API client.
 *
 * Two layers of caching sit between the UI and FastF1:
 *   - the backend keeps loaded sessions and computed payloads in memory;
 *   - this module keeps the parsed JSON per URL, so switching sections back and
 *     forth is instant and a filter change never hits the network.
 */

/* Bounded LRU. Session payloads are large — a telemetry comparison is 600
   points per channel per series — so an unbounded map is a slow memory leak
   over a long browsing session. The cap holds roughly four sessions' worth of
   endpoints plus the comparisons made against them; anything evicted is still
   held by the backend's own payload cache, so a miss here is a fast round trip
   rather than a re-analysis. */
const CACHE_MAX = 60;
const cache = new Map();
const inflight = new Map();

function cacheGet(key) {
  if (!cache.has(key)) return undefined;
  const value = cache.get(key);
  // Re-insert so the most recently used entry is the last to be evicted.
  cache.delete(key);
  cache.set(key, value);
  return value;
}

function cacheSet(key, value) {
  cache.delete(key);
  cache.set(key, value);
  while (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value);
}

/* "This session has no long runs" is an answer, and re-asking for it on every
   visit to Ritmo is a round trip that cannot tell you anything new. Only
   client-side refusals are remembered — a 5xx or a dropped connection is a
   failure to answer, and retrying that is the right thing to do.
   The TTL exists because a session that is still running can legitimately turn
   a 404 into data once F1 publishes more of it. */
const NEGATIVE_TTL_MS = 60_000;
const NEGATIVE_STATUS = new Set([404, 422]);
const negative = new Map();

function negativeGet(key) {
  const hit = negative.get(key);
  if (!hit) return null;
  if (Date.now() - hit.at > NEGATIVE_TTL_MS) { negative.delete(key); return null; }
  return hit.error;
}

function negativeSet(key, error) {
  if (!NEGATIVE_STATUS.has(error?.status)) return;
  negative.delete(key);
  negative.set(key, { at: Date.now(), error });
  while (negative.size > CACHE_MAX) negative.delete(negative.keys().next().value);
}

export class ApiError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status;
  }
}

/* A dropped connection or a proxy answering for a server that is restarting is
   not the app's answer, and both usually pass within seconds. A JSON error IS
   the app's answer, so it is never retried here. */
const RETRY_WAITS_MS = [1200, 4000];
const TRANSIENT = new Set([429, 502, 503, 504]);
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function fetchPatiently(path, options, waits) {
  for (let attempt = 0; ; attempt++) {
    const last = attempt >= waits.length;
    try {
      const response = await fetch(path, options);
      const json = response.headers?.get?.("content-type")?.includes("json") ?? true;
      if (last || json || !TRANSIENT.has(response.status)) return response;
    } catch (error) {
      if (last || error?.name === "AbortError") throw error;
    }
    await pause(waits[attempt]);
  }
}

async function request(path, { waits = RETRY_WAITS_MS, ...options } = {}) {
  let response = null;
  let data = null;
  for (let attempt = 0; ; attempt++) {
    response = await fetchPatiently(path, {
      ...options,
      headers: { Accept: "application/json", ...(options.headers || {}) },
    }, waits);
    try {
      data = await response.json();
      break;
    } catch (error) {
      if (error?.name === "AbortError") throw error;
      // A success whose body was cut off on the way: the answer exists, ask again.
      if (!response.ok || attempt >= waits.length) {
        throw new ApiError("The server returned a response that could not be read.", response.status);
      }
      await pause(waits[attempt]);
    }
  }
  if (!response.ok) throw new ApiError(data?.error || `Error ${response.status}`, response.status);
  return data;
}

/** GET with de-duplication and memoisation. */
export function get(path, { fresh = false, waits } = {}) {
  if (!fresh && cache.has(path)) return Promise.resolve(cacheGet(path));
  if (!fresh) {
    const refused = negativeGet(path);
    if (refused) return Promise.reject(refused);
  }
  if (inflight.has(path)) return inflight.get(path);
  const promise = request(path, { waits })
    .then((data) => {
      cacheSet(path, data);
      inflight.delete(path);
      return data;
    })
    .catch((error) => {
      inflight.delete(path);
      negativeSet(path, error);
      throw error;
    });
  inflight.set(path, promise);
  return promise;
}
/** POST JSON with de-duplication and memoisation by the complete request body. */
export function post(path, body, { fresh = false } = {}) {
  const encoded = JSON.stringify(body);
  const key = `POST ${path}\n${encoded}`;
  if (!fresh && cache.has(key)) return Promise.resolve(cacheGet(key));
  if (inflight.has(key)) return inflight.get(key);
  const promise = request(path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: encoded,
  })
    .then((data) => {
      cacheSet(key, data);
      inflight.delete(key);
      return data;
    })
    .catch((error) => {
      inflight.delete(key);
      throw error;
    });
  inflight.set(key, promise);
  return promise;
}


/**
 * The Space sleeps after a period of inactivity and every deploy restarts it,
 * so the very first request of a visit can fail while it wakes up. Retry with a
 * visible explanation instead of showing a dead end.
 */
export async function getWithWake(path, { tries = 6, waitMs = 5000, onWait } = {}) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await get(path, { waits: [] });   // this loop does the waiting
    } catch (error) {
      if (attempt >= tries) throw error;
      onWait?.(attempt, tries - 1);
      await new Promise((resolve) => setTimeout(resolve, waitMs));
    }
  }
}

export function invalidate(prefix) {
  for (const key of [...cache.keys()]) {
    if (!prefix || key.startsWith(prefix)) cache.delete(key);
  }
  for (const key of [...negative.keys()]) {
    if (!prefix || key.startsWith(prefix)) negative.delete(key);
  }
}

export const qs = (params) =>
  Object.entries(params)
    .filter(([, v]) => v != null && v !== "")
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
    .join("&");

/* ---------------- Endpoints ---------------- */
export const api = {
  seasons: () => get("/api/seasons"),
  schedule: (year) => get(`/api/schedule?year=${year}`),

  // Session analysis (v2)
  overview: (base) => get(`/api/v2/overview?${base}`),
  pace: (base) => get(`/api/v2/pace?${base}`),
  sectors: (base) => get(`/api/v2/sectors?${base}`),
  speed: (base) => get(`/api/v2/speed?${base}`),
  speedProfile: (base) => get(`/api/v2/speedprofile?${base}`),
  throttle: (base, mode, basis) =>
    get(`/api/v2/throttle?${base}&mode=${mode || "fastest"}&basis=${basis || "time"}`),
  liftCoast: (base, drivers, basis) =>
    get(`/api/v2/liftcoast?${base}&drivers=${encodeURIComponent(drivers || "")}&basis=${basis || "time"}`),
  longruns: (base, minLaps) => get(`/api/v2/longruns?${base}${minLaps ? `&minLaps=${minLaps}` : ""}`),
  lapsCatalogue: (base) => get(`/api/v2/laps?${base}`),
  lapCompare: (base, drivers) => get(`/api/v2/lapcompare?${base}&drivers=${encodeURIComponent(drivers)}`),
  energy: (base, drivers, rule) =>
    get(`/api/v2/energy?${base}${drivers ? `&drivers=${encodeURIComponent(drivers)}` : ""}`
      + `${rule ? `&rule=${encodeURIComponent(rule)}` : ""}`),
  energyRules: () => get("/api/v2/energyrules"),
  /* Which drivers the model can analyse. A cheap input check, not a solve. */
  energyRoster: (base) => get(`/api/v2/energyroster?${base}`),
  energyRanking: (base) => get(`/api/v2/energyranking?${base}`),
  idealLap: (base) => get(`/api/v2/ideallap?${base}`),
  /* The whole race, lap by lap, from one session load. */
  raceTrace: (base) => get(`/api/v2/racetrace?${base}`),
  /* Fire-and-forget: starts the session's energy calibration server-side and
     returns at once. Deliberately NOT cached here — its answer is a status,
     not data, and a cached "building" would stop the next visit asking. */
  energyPrepare: (base) => fetch(`/api/v2/energy/prepare?${base}`).then((r) => r.json()),
  /* Driving, braking and corner metrics for explicit LapRefs, any season. */
  lapAnalysis: (body) => post("/api/v2/lapanalysis/compare", body),
  telemetryComparison: (payload) => post("/api/v2/telemetry/compare", payload),
  energyRace: (base, drivers, laps) =>
    get(`/api/v2/energyrace?${base}${drivers ? `&drivers=${encodeURIComponent(drivers)}` : ""}${laps ? `&laps=${laps}` : ""}`),
  dominance: (base, drivers, threshold) =>
    get(`/api/v2/dominance?${base}&drivers=${encodeURIComponent(drivers)}${threshold != null ? `&threshold=${threshold}` : ""}`),
  /* One lap per driver through one section. `section` is the query the section
     model builds (sector / from-to / start-end-domain); memoised per section, so
     going back to one already seen is instant. */
  sectionRanking: (base, section = {}, rule = "fastest") =>
    get(`/api/v2/sectionranking?${base}&${qs({ rule, ...section })}`),
  // No drivers means the whole field, which is a different question and a
  // slower one — the caller asks for it only when that pane is opened.
  segmentDominance: (base, drivers = []) =>
    get(`/api/v2/segmentdominance?${base}&${qs({ drivers: drivers.join(",") || undefined })}`),

  // Session extras that already existed and stay in service
  results: (base) => get(`/api/session?${base}`),
  positions: (base) => get(`/api/positions?${base}`),
  gaps: (base) => get(`/api/gaps?${base}`),
  keyMoments: (base) => get(`/api/keymoments?${base}`),
  stints: (base) => get(`/api/stints?${base}`),
  degradation: (base) => get(`/api/degradation?${base}`),
  degradationV2: (base) => get(`/api/v2/degradation?${base}`),
  pitAnalysis: (base) => get(`/api/v2/pitanalysis?${base}`),
  pitstops: (base) => get(`/api/pitstops?${base}`),
  stratsim: (base) => get(`/api/stratsim?${base}`),
  weather: (base) => get(`/api/weather?${base}`),
  briefing: (base) => get(`/api/briefing?${base}`),
  truePace: (base) => get(`/api/truepace?${base}`),
  braking: (base, drivers) => get(`/api/braking?${base}${drivers ? `&drivers=${encodeURIComponent(drivers)}` : ""}`),
  trackmap: (base, driver) => get(`/api/trackmap?${base}${driver ? `&driver=${driver}` : ""}`),
  live: (base) => get(`/api/live?${base}`, { fresh: true }),

  // Season
  standings: (year) => get(`/api/standings?year=${year}`),
  season: (year) => get(`/api/season?year=${year}`),
  championship: (year) => get(`/api/championship?year=${year}`),
  development: (year) => get(`/api/development?year=${year}`),
  ranking: (year) => get(`/api/driver-ranking?year=${year}`),
  h2h: (year, d1, d2) => get(`/api/h2h?${qs({ year, d1, d2 })}`),
};
