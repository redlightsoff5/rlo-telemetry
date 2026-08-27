/* API client.
 *
 * Two layers of caching sit between the UI and FastF1:
 *   - the backend keeps loaded sessions and computed payloads in memory;
 *   - this module keeps the parsed JSON per URL, so switching sections back and
 *     forth is instant and a filter change never hits the network.
 */

const cache = new Map();
const inflight = new Map();

export class ApiError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status;
  }
}

async function request(path, options = {}) {
  const response = await fetch(path, {
    ...options,
    headers: { Accept: "application/json", ...(options.headers || {}) },
  });
  let data = null;
  try {
    data = await response.json();
  } catch {
    throw new ApiError("El servidor devolvió una respuesta que no se pudo leer.", response.status);
  }
  if (!response.ok) throw new ApiError(data?.error || `Error ${response.status}`, response.status);
  return data;
}

/** GET with de-duplication and memoisation. */
export function get(path, { fresh = false } = {}) {
  if (!fresh && cache.has(path)) return Promise.resolve(cache.get(path));
  if (inflight.has(path)) return inflight.get(path);
  const promise = request(path)
    .then((data) => {
      cache.set(path, data);
      inflight.delete(path);
      return data;
    })
    .catch((error) => {
      inflight.delete(path);
      throw error;
    });
  inflight.set(path, promise);
  return promise;
}
/** POST JSON with de-duplication and memoisation by the complete request body. */
export function post(path, body, { fresh = false } = {}) {
  const encoded = JSON.stringify(body);
  const key = `POST ${path}\n${encoded}`;
  if (!fresh && cache.has(key)) return Promise.resolve(cache.get(key));
  if (inflight.has(key)) return inflight.get(key);
  const promise = request(path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: encoded,
  })
    .then((data) => {
      cache.set(key, data);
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
      return await get(path);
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
  /* Which drivers the model can analyse. A cheap input check, not a solve. */
  energyRoster: (base) => get(`/api/v2/energyroster?${base}`),
  energyRanking: (base) => get(`/api/v2/energyranking?${base}`),
  idealLap: (base) => get(`/api/v2/ideallap?${base}`),
  /* Driving, braking and corner metrics for explicit LapRefs, any season. */
  lapAnalysis: (body) => post("/api/v2/lapanalysis/compare", body),
  telemetryComparison: (payload) => post("/api/v2/telemetry/compare", payload),
  energyRace: (base, drivers, laps) =>
    get(`/api/v2/energyrace?${base}${drivers ? `&drivers=${encodeURIComponent(drivers)}` : ""}${laps ? `&laps=${laps}` : ""}`),
  dominance: (base, drivers, threshold) =>
    get(`/api/v2/dominance?${base}&drivers=${encodeURIComponent(drivers)}${threshold != null ? `&threshold=${threshold}` : ""}`),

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
