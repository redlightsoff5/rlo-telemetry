/* ==========================================================================
   DOMINIO DEL CIRCUITO — the client half
   --------------------------------------------------------------------------
   Two questions over the same canonical partition the segment ranking uses:

   * with two or three drivers, WHO owns each piece of track — and the honest
     answer is a winner only where the margin clears that segment's own
     uncertainty. Everywhere else the map says so;
   * with the whole field, WHERE the field separates at all. Measured on the
     cache, a full grid resolves a winner on 12 % of segments, so a winner map
     of twenty-two cars would be a picture of noise. What IS well measured
     everywhere is how many drivers are crowded inside the leader's band, and
     that is what the field map draws.

   Nothing here computes a time, an uncertainty or a verdict. The server does
   all three; this module decides what colour they are, how they add up under a
   filter, and how they leave as a CSV. It touches no DOM, so every rule is
   checked in node (frontend/tests/dominance.mjs).
   ========================================================================== */

/* The three things a segment can be, and they are never merged. "Equally fast"
   and "not measured" are different sentences and get different colours. */
export const STATUS = {
  resolved: { key: "resolved", label: "Ganado", short: "resuelto" },
  tie: { key: "tie", label: "Empate técnico", short: "empate" },
  unavailable: { key: "unavailable", label: "Sin datos", short: "sin datos" },
};

/* Neutral greys, deliberately not a driver colour and deliberately not each
   other: a tie is drawn solid because it IS a measurement, and an unmeasured
   piece is drawn broken because it is not. */
export const TIE_COLOR = "#6b7280";
export const UNAVAILABLE_COLOR = "#3a3f47";
export const UNAVAILABLE_DASH = [5, 5];

/**
 * How compressed the field is, as a colour. One hue ramp, light to dark, so it
 * reads in greyscale and in print and cannot be mistaken for a driver colour.
 * Low = the leader stands alone and the segment separates the field; high =
 * most of the grid is inside the uncertainty.
 */
export const CONTESTED_SCALE = [
  { at: 0.0, color: "#7ce8d6", label: "el líder se separa" },
  { at: 0.25, color: "#4bb8c9" },
  { at: 0.5, color: "#3d81b0" },
  { at: 0.75, color: "#3b5391" },
  { at: 1.0, color: "#2f2f6b", label: "casi toda la parrilla empatada" },
];

const numberOf = (value) => (value === null || value === undefined || value === "" ? NaN : Number(value));
const round = (value) => Math.round(Number(value));

/** A colour off the contestedness ramp, interpolated between its stops. */
export function contestedColor(fraction) {
  const f = numberOf(fraction);
  if (!Number.isFinite(f)) return UNAVAILABLE_COLOR;
  const x = Math.min(1, Math.max(0, f));
  let lower = CONTESTED_SCALE[0];
  let upper = CONTESTED_SCALE[CONTESTED_SCALE.length - 1];
  for (let i = 0; i < CONTESTED_SCALE.length - 1; i += 1) {
    if (x >= CONTESTED_SCALE[i].at && x <= CONTESTED_SCALE[i + 1].at) {
      lower = CONTESTED_SCALE[i];
      upper = CONTESTED_SCALE[i + 1];
      break;
    }
  }
  const span = upper.at - lower.at;
  const t = span > 0 ? (x - lower.at) / span : 0;
  return mixHex(lower.color, upper.color, t);
}

function mixHex(a, b, t) {
  const parse = (hex) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
  const [r1, g1, b1] = parse(a);
  const [r2, g2, b2] = parse(b);
  const mix = (x, y) => Math.round(x + (y - x) * Math.min(1, Math.max(0, t)));
  return `#${[mix(r1, r2), mix(g1, g2), mix(b1, b2)]
    .map((v) => v.toString(16).padStart(2, "0")).join("")}`;
}

/**
 * The colour and line style a segment is drawn with.
 *
 * In `selected` mode a driver's colour appears ONLY on a resolved segment. A
 * nominal fastest is never coloured: that is exactly the claim the uncertainty
 * says cannot be made, and colouring it would make the map say it anyway.
 */
export function segmentStyle(row, { mode = "selected", colors = {} } = {}) {
  if (!row || row.status === "unavailable") {
    return { color: UNAVAILABLE_COLOR, dash: UNAVAILABLE_DASH, status: "unavailable" };
  }
  if (mode === "field") {
    // A segment nobody could be compared on has no place on the scale. Painting
    // it at one end or the other would be an answer, and there isn't one.
    if (!Number.isFinite(numberOf(row.contested))) {
      return { color: UNAVAILABLE_COLOR, dash: UNAVAILABLE_DASH, status: "unavailable" };
    }
    return { color: contestedColor(row.contested), dash: null, status: row.status };
  }
  if (row.status === "resolved" && row.winner) {
    return { color: colors[row.winner] || TIE_COLOR, dash: null, status: "resolved" };
  }
  return { color: TIE_COLOR, dash: null, status: "tie" };
}

/* ---- filters --------------------------------------------------------------- */

export const FILTERS = [
  { value: "all", label: "Todo el circuito" },
  { value: "corner", label: "Sólo curvas" },
  { value: "straight", label: "Sólo tramos" },
];

/** The segments a filter selects, in lap order. "all" is the whole canonical
    partition and must stay that way — it is the thing that sums to a lap. */
export function filterSegments(segments, filter = "all") {
  const list = (segments || []).slice().sort((a, b) => a.start - b.start);
  return filter === "all" ? list : list.filter((row) => row.type === filter);
}

/* ---- what the filtered map adds up to -------------------------------------- */

/**
 * Metres and counts for whatever is on screen. Every segment lands in exactly
 * one of won / tied / unavailable, so the three always add back to the metres
 * the filter selected — and with "all" that is the lap.
 */
export function totals(segments, { lapDistance = null } = {}) {
  const list = segments || [];
  const out = {
    segments: list.length, resolved: 0, tie: 0, unavailable: 0,
    metres: 0, wonMetres: 0, tieMetres: 0, unavailableMetres: 0,
  };
  for (const row of list) {
    const length = numberOf(row.length);
    if (Number.isFinite(length)) out.metres += length;
    if (row.status === "resolved") {
      out.resolved += 1;
      out.wonMetres += Number.isFinite(length) ? length : 0;
    } else if (row.status === "tie") {
      out.tie += 1;
      out.tieMetres += Number.isFinite(length) ? length : 0;
    } else {
      out.unavailable += 1;
      out.unavailableMetres += Number.isFinite(length) ? length : 0;
    }
  }
  const base = numberOf(lapDistance);
  out.lapDistance = Number.isFinite(base) ? base : out.metres;
  out.resolvedShare = out.metres > 0 ? (100 * out.wonMetres) / out.metres : 0;
  out.tieShare = out.metres > 0 ? (100 * out.tieMetres) / out.metres : 0;
  return out;
}

/**
 * Per-driver dominance over the segments on screen. Recomputed from the rows
 * rather than read from the payload's own summary, because a filter changes
 * the answer and two numbers for one question is one too many.
 */
export function driverTotals(segments, drivers, { lapDistance = null } = {}) {
  const rows = new Map();
  for (const driver of drivers || []) {
    rows.set(driver.driver, {
      ...driver, segments: 0, corners: 0, straights: 0, metres: 0, gain: 0,
    });
  }
  let scale = 0;
  for (const row of segments || []) {
    const length = numberOf(row.length);
    if (Number.isFinite(length)) scale += length;
    if (row.status !== "resolved" || !row.winner) continue;
    const hit = rows.get(row.winner);
    if (!hit) continue;
    hit.segments += 1;
    hit[row.type === "corner" ? "corners" : "straights"] += 1;
    hit.metres += Number.isFinite(length) ? length : 0;
    hit.gain += numberOf(row.margin) || 0;
  }
  const base = numberOf(lapDistance);
  const denominator = Number.isFinite(base) && base > 0 ? base : scale;
  return [...rows.values()]
    .map((item) => ({
      ...item,
      share: denominator > 0 ? (100 * item.metres) / denominator : 0,
      gain: Math.round(item.gain * 1000) / 1000,
    }))
    .sort((a, b) => b.metres - a.metres || b.segments - a.segments
      || String(a.driver).localeCompare(String(b.driver)));
}

/* ---- rows on screen --------------------------------------------------------- */

const DASH = "—";
const seconds = (value) => (Number.isFinite(numberOf(value)) ? numberOf(value).toFixed(3) : DASH);

/** One line of the segment table. The winner and the nominal fastest are
    separate columns on purpose: one is a claim, the other is a fact. */
export function tableRow(row) {
  return {
    id: row.id,
    name: row.name,
    label: row.label,
    type: row.type,
    status: row.status,
    winner: row.status === "resolved" ? row.winner : null,
    nominal: row.nominal || null,
    nominalSeconds: seconds(row.seconds),
    margin: row.status === "unavailable" ? DASH : seconds(row.margin),
    uncertainty: Number.isFinite(numberOf(row.uncertainty))
      ? numberOf(row.uncertainty).toFixed(3) : DASH,
    statusLabel: (STATUS[row.status] || STATUS.unavailable).label,
    reason: row.reason || null,
  };
}

/** How many of the field cannot be told apart from the leader, in words the
    reader can check against the number beside it. */
export function contestedLabel(row) {
  if (!row || row.status === "unavailable") return DASH;
  const count = numberOf(row.indistinguishable);
  const drivers = numberOf(row.comparable ?? row.drivers);
  if (!Number.isFinite(count) || !Number.isFinite(drivers) || drivers < 2) return DASH;
  if (count === 0) return `${row.nominal} solo`;
  return `${count + 1} de ${drivers} indistinguibles`;
}

/* ---- the handoff to the segment ranking ------------------------------------ */

/**
 * The query the existing ranking needs to open THIS segment — its own id, so
 * the two features cannot end up looking at different metres of the same
 * circuit. Returns null for a segment that the ranking cannot show.
 */
export function rankingChoice(row) {
  if (!row || !row.id) return null;
  if (row.status === "unavailable" && !row.nominal) {
    // A piece too short for the ranking's own minimum length: it is in the
    // partition because the lap has to be covered, not because it can be read.
    return null;
  }
  return { type: "segment", id: row.id };
}

/* ---- data out ---------------------------------------------------------------- */

/** Everything the map and the table are drawn from, in one file. */
export function csvRows(payload, segments) {
  const list = segments || payload?.segments || [];
  const common = {
    modo: payload?.mode === "field" ? "parrilla completa" : "pilotos seleccionados",
    pilotos: (payload?.summary || []).map((item) => item.driver).join(" ") || "",
    vuelta_m: payload?.metres?.lap ?? "",
    sigmas: payload?.sigmas ?? "",
    tendencia_quitada: payload?.trend?.applied ? "si" : "no",
    geometria: payload?.segmentGeometry?.source === "derived"
      ? "derived_geometry" : (payload?.segmentGeometry?.source || ""),
  };
  return list.map((row) => ({
    ...common,
    tramo: row.name,
    id_tramo: row.id,
    tipo: row.type,
    inicio_m: row.start,
    fin_m: row.end,
    longitud_m: row.length,
    estado: (STATUS[row.status] || STATUS.unavailable).short,
    ganador: row.status === "resolved" ? row.winner : "",
    nominal_p1: row.nominal || "",
    tiempo_p1_s: row.seconds ?? "",
    segundo: row.runnerUp || "",
    tiempo_p2_s: row.runnerUpSeconds ?? "",
    margen_s: row.margin ?? "",
    incertidumbre_s: row.uncertainty ?? "",
    umbral_2u_s: row.threshold ?? "",
    suelo_alineacion_s: row.alignmentFloor ?? "",
    indistinguibles: row.indistinguishable ?? "",
    pilotos_validos: row.drivers ?? "",
    fraccion_disputada: row.contested ?? "",
    vueltas_p1: row.laps ?? "",
    motivo: row.reason || "",
  }));
}

/** Where the corners on this map came from, when they are not the circuit's
    own. A derived partition is usable — it is measured off the reference lap —
    but it is not the published one and the page has to say so. */
export function geometryNotice(payload) {
  const geometry = payload?.segmentGeometry;
  if (!geometry || geometry.source !== "derived") return null;
  return `Geometría derivada · confianza baja. Este circuito no publica tabla de curvas, así `
    + `que las ${geometry.corners} curvas están deducidas de la curvatura de la vuelta de `
    + "referencia. Se llaman «curva derivada N» y no llevan número oficial: son los giros de "
    + "esta vuelta, no las curvas del trazado, y sus límites no coinciden con los de una tabla "
    + "oficial. Por eso el dominio por pilotos no se ofrece aquí.";
}

/** The one-line explanation of why the comparison stops at three. */
export const WHY_THREE = "El mapa limita la comparación a 3 pilotos porque, con más, "
  + "la mayoría de tramos queda dentro de la incertidumbre.";

/** The short version of the method, for the card note. */
export function methodNote(payload) {
  const trend = payload?.trend?.applied
    ? "corregida la evolución de pista"
    : "sin corrección de tendencia";
  const sigmas = payload?.sigmas ?? 2;
  return `Mediana de las vueltas limpias de cada piloto (${trend}); gana el tramo quien saque al `
    + `segundo más de ${sigmas}× la incertidumbre de esa comparación.`;
}

export { round as roundMetre };
