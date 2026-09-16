/* ==========================================================================
   RANKING POR TRAMO — the client half
   --------------------------------------------------------------------------
   The server measures and the server decides what a segment IS: the catalogue
   of sectors, corners, tramos and named sections arrives whole, with the
   metres, the name, the provenance and the speeds worth reading in each kind.
   This module only decides how that answer is turned into a selection, a
   title, a set of bars and a CSV. It imports nothing that touches the DOM, so
   every rule here is checked in node (frontend/tests/section-ranking.mjs)
   rather than by looking at a screenshot.

   Two things it never does: compute a segment time, and invent a segment. A
   second implementation of either would be a second chance for the bar, the
   table and the map to disagree.
   ========================================================================== */

/* Used only if a payload arrives without its own resolution. The server's
   number is the measured one and always wins. */
export const FALLBACK_RESOLUTION_S = 0.1;

/* The speeds a row can carry, when the server does not say which ones this
   kind of segment is read for (an older payload). */
const DEFAULT_METRICS = [
  { key: "entrySpeed", label: "Entrada", unit: "km/h" },
  { key: "minSpeed", label: "Mínima", unit: "km/h" },
  { key: "maxSpeed", label: "Vmax", unit: "km/h" },
  { key: "exitSpeed", label: "Salida", unit: "km/h" },
];

const round = (value) => Math.round(Number(value));
/* Number(null) is 0, and a missing speed drawn as "0 km/h" is a lie the header
   would tell in large type. Absent stays absent. */
const numberOf = (value) => (value === null || value === undefined || value === "" ? NaN : Number(value));

/** "Curva T20", "Tramo T3 → T4", "Sector 2" — always the server's own name. */
export function sectionTitle(section) {
  if (!section) return "Tramo";
  if (section.title) return section.title;
  if (section.name) return section.name;
  if (section.type === "sector") return `Sector ${section.number}`;
  if (section.type === "corner") return `Curva T${section.corner}`;
  if (section.type === "group") return `Sección T${section.from}–T${section.to}`;
  return `Sección ${round(section.start)} m – ${round(section.end)} m`;
}

/** The corners a segment contains, as the telemetry range bar writes them. */
export function cornersLabel(section) {
  const inside = section?.cornersInside || [];
  if (!inside.length) return null;
  return inside.length === 1 ? `T${inside[0]}` : `T${inside[0]}–T${inside[inside.length - 1]}`;
}

/** One line that says which metres, how long, and — when the name does not
    already say it — what the segment contains. A hand-drawn range is named by
    its metres; the corners inside it are a caption, not a name it earned. */
export function sectionCaption(section) {
  if (!section) return "";
  const parts = [`${round(section.start)}–${round(section.end)} m`, `${round(section.length)} m`];
  const corners = cornersLabel(section);
  if (section.type === "range" && corners) parts.push(`contiene ${corners}`);
  if (section.type === "named" && section.cornerLabel) parts.push(section.cornerLabel);
  // Carried into the chart caption, so a PNG saved on its own still says it.
  if (section.derived) parts.push("geometría derivada");
  // A piece between two corners is named for those corners, never for how
  // straight it is — the name has to be as stable as their numbers. The
  // measurement goes here instead, where a number belongs.
  const straightness = numberOf(section.straightness);
  if (section.type === "straight" && Number.isFinite(straightness)) {
    parts.push(`rectitud ${straightness.toFixed(2)}`);
  }
  return parts.join(" · ");
}

/** Is a reference-lap metre inside the segment? Inclusive at both ends. */
export function inSection(metre, section) {
  const d = Number(metre);
  return Number.isFinite(d) && d >= Number(section.start) && d <= Number(section.end);
}

/**
 * First and last map point inside the segment, on the SAME axis the segment is
 * defined on (the reference lap's metres). The map is highlighted from this and
 * from nothing else, so the red on the circuit and the metres in the title are
 * one fact read twice.
 */
export function sectionIndexRange(distance, section) {
  const list = distance || [];
  let first = -1;
  let last = -1;
  for (let i = 0; i < list.length; i += 1) {
    if (!inSection(list[i], section)) continue;
    if (first < 0) first = i;
    last = i;
  }
  return first < 0 ? null : [first, last];
}

/* ---- the catalogue ⇄ the selector ------------------------------------------ */

/** The types this session can offer, in the server's order. A combination is
    built from two corners rather than picked, so it has no segment list. */
export function segmentTypes(catalogue) {
  return (catalogue?.types || []).map((item) => ({
    value: String(item.type), label: String(item.label), count: item.count ?? null,
  }));
}

/** The segments of one type that can actually be ranked, as options. A segment
    too short for its own boundary error stays in the catalogue — the partition
    has to cover the lap — but is never offered. */
export function segmentsOfType(catalogue, type) {
  return (catalogue?.segments || [])
    .filter((item) => item.type === type && item.rankable !== false)
    .map((item) => ({
      value: String(item.id),
      label: String(item.label ?? item.name ?? item.id),
      detail: Number.isFinite(Number(item.length)) ? `${round(item.length)} m` : "",
    }));
}

/** Which type filter a returned segment belongs under. */
export function typeOfChoice(choice) {
  if (!choice) return null;
  if (choice.type === "group" || choice.type === "range") return choice.type;
  return String(choice.id || "").split(":")[0] || null;
}

/** The query for a choice. Returns null for a choice that is not a request
    (a malformed range), so a bad selection asks for nothing at all. */
export function sectionQuery(choice) {
  if (!choice) return {};
  if (choice.type === "segment") return choice.id ? { segment: choice.id } : null;
  if (choice.type === "group") return { from: choice.from, to: choice.to ?? choice.from };
  if (choice.type === "range") {
    const start = Number(choice.start);
    const end = Number(choice.end);
    if (!Number.isFinite(start) || !Number.isFinite(end)) return null;
    return {
      start: Math.round(start * 10) / 10,
      end: Math.round(end * 10) / 10,
      domain: Number.isFinite(Number(choice.domain))
        ? Math.round(Number(choice.domain) * 10) / 10 : undefined,
    };
  }
  return null;
}

/** The choice a returned segment corresponds to, so the controls show what the
    server actually answered — the default included. */
export function choiceFromSection(section) {
  if (!section) return null;
  if (section.type === "group") return { type: "group", from: section.from, to: section.to };
  if (section.type === "range") {
    const requested = section.requested || {};
    return {
      type: "range",
      start: requested.start ?? section.start,
      end: requested.end ?? section.end,
      domain: requested.domain,
    };
  }
  return { type: "segment", id: section.id };
}

/**
 * The corners a from/to pair may legally combine: every corner from the chosen
 * start onwards. The "to" list is filtered rather than validated after the
 * fact, so a backwards pair cannot be built in the first place.
 */
export function cornerTargets(corners, fromLabel) {
  const list = corners || [];
  const index = list.findIndex((item) => String(item.value) === String(fromLabel));
  return index < 0 ? list : list.slice(index);
}

/** The corner windows as options for the combination picker. */
export function cornerChoices(catalogue) {
  return (catalogue?.corners || []).map((item) => ({
    value: String(item.label), label: `T${item.label}`,
  }));
}

/* ---- what each kind of segment is read for --------------------------------- */

/** The speed columns this segment is published with. The server decides; this
    only falls back when an older payload does not say. */
export function metricsFor(section) {
  const list = section?.metrics;
  return Array.isArray(list) && list.length ? list : DEFAULT_METRICS;
}

/** The one number worth showing large beside the winner — Vmax on a straight,
    the minimum in a corner, nothing on a mixed section. Read off the FASTEST
    car, because the header is about the car that won the segment, and the
    ranking is by time: the quickest car through a straight is not always the
    one with the highest Vmax, and saying whose number this is keeps that
    visible instead of implying they are the same thing. */
export function highlightReadout(payload) {
  const key = payload?.section?.highlight;
  const rows = payload?.rows || [];
  if (!key || !rows.length) return null;
  const metric = metricsFor(payload.section).find((item) => item.key === key);
  const value = numberOf(rows[0][key]);
  if (!metric || !Number.isFinite(value)) return null;
  // The highest figure in the field either way: the most speed carried through
  // a corner is the highest minimum, not the lowest.
  const best = rows.reduce((a, b) => {
    const x = numberOf(a[key]);
    const y = numberOf(b[key]);
    if (!Number.isFinite(y)) return a;
    if (!Number.isFinite(x)) return b;
    return y > x ? b : a;
  }, rows[0]);
  const bestValue = numberOf(best[key]);
  return {
    label: metric.label.toUpperCase(),
    unit: metric.unit || "",
    value: Math.round(value),
    driver: rows[0].driver,
    // Named only when someone else holds it: "VER 331 (LEC 334)".
    bestDriver: Number.isFinite(bestValue) && best.driver !== rows[0].driver ? best.driver : null,
    bestValue: Number.isFinite(bestValue) ? Math.round(bestValue) : null,
  };
}

/* ---- the bars --------------------------------------------------------------- */

/**
 * The value axis. Bars start below the fastest time rather than at zero — a
 * 7.2–7.9 s field drawn from zero is a wall of identical bars — and the axis
 * says where it starts. The resolution band above the fastest bar must fit too.
 */
export function barDomain(values, resolution = FALLBACK_RESOLUTION_S) {
  const finite = (values || []).map(Number).filter(Number.isFinite);
  if (!finite.length) return [0, 1];
  const lo = Math.min(...finite);
  const hi = Math.max(...finite, lo + resolution);
  const span = Math.max(hi - lo, resolution);
  return [lo - span * 0.45, hi + span * 0.06];
}

/**
 * Whether labels stand upright, turn on their side, or do not fit at all.
 *
 * The rule is geometric, not cosmetic: a label is upright only when its full
 * measured width fits in its bar's slot, rotated only when its LINE HEIGHT
 * does, and when neither is true the caller must use the horizontal layout
 * instead. There is no fourth option in which a label is cut.
 *
 * @param {object} o
 *   plotWidth   px available for the bars
 *   count       number of bars
 *   valueWidth  px of the widest value label ("7.412")
 *   labelWidth  px of the widest driver label ("VER ▲")
 *   lineHeight  px of one line of label text
 *   gap         px of air a label needs either side
 */
export function barLayout({ plotWidth, count, valueWidth, labelWidth, lineHeight, gap = 4 }) {
  const n = Math.max(1, Number(count) || 1);
  const slot = Math.max(0, Number(plotWidth) || 0) / n;
  const line = Math.max(1, Number(lineHeight) || 1);
  const fits = slot >= line + gap;
  const rotateValues = Number(valueWidth) + gap > slot;
  const rotateLabels = Number(labelWidth) + gap > slot;
  const barWidth = Math.max(2, Math.min(slot * 0.68, 64));
  return {
    slot,
    barWidth,
    fits,
    rotateValues,
    rotateLabels,
    // The bands these labels need, above the bars and below the axis.
    valueBand: (rotateValues ? Number(valueWidth) : line) + gap * 2,
    labelBand: (rotateLabels ? Number(labelWidth) : line) + gap * 2,
  };
}

/* ---- data out --------------------------------------------------------------- */

/** Everything on screen, and everyone left off it with the reason. Every speed
    is written whether or not this kind of segment shows it on screen: a CSV is
    read away from the page that chose the columns. */
export function csvRows(payload) {
  const section = payload?.section || {};
  const common = {
    tramo: sectionTitle(section),
    tipo_tramo: section.type || "",
    id_tramo: section.id || "",
    inicio_m: section.start ?? "",
    fin_m: section.end ?? "",
    longitud_m: section.length ?? "",
    procedencia: section.provenance || "",
    // "official" or "derived": a CSV read away from the page must still say
    // whether its corners are the circuit's or were deduced from one lap.
    geometria: payload?.segmentGeometry?.source === "derived"
      ? "derived_geometry" : (payload?.segmentGeometry?.source || ""),
    regla_vuelta: payload?.rule || "",
    resolucion_s: payload?.resolution ?? "",
  };
  const ranked = (payload?.rows || []).map((row) => ({
    ...common,
    posicion: row.rank,
    piloto: row.driver,
    nombre: row.name || row.driver,
    equipo: row.team || "",
    vuelta: row.lap ?? "",
    tiempo_vuelta: row.lapTime || "",
    tiempo_tramo_s: row.seconds,
    delta_s: row.delta,
    indistinguible_de_p1: row.withinResolution ? "si" : "no",
    entrada_kmh: row.entrySpeed ?? "",
    minima_kmh: row.minSpeed ?? "",
    maxima_kmh: row.maxSpeed ?? "",
    salida_kmh: row.exitSpeed ?? "",
    ganancia_kmh: row.speedGain ?? "",
    fuente_tiempo: row.timeSource === "timing" ? "timing oficial" : "telemetria",
    alineacion: row.alignment,
    motivo_exclusion: "",
  }));
  const left = (payload?.excluded || []).map((item) => ({
    ...common,
    posicion: "",
    piloto: item.driver,
    nombre: item.name || item.driver,
    equipo: item.team || "",
    vuelta: item.lap ?? "",
    tiempo_vuelta: "",
    tiempo_tramo_s: "",
    delta_s: "",
    indistinguible_de_p1: "",
    entrada_kmh: "",
    minima_kmh: "",
    maxima_kmh: "",
    salida_kmh: "",
    ganancia_kmh: "",
    fuente_tiempo: "",
    alineacion: "",
    motivo_exclusion: item.reason,
  }));
  return [...ranked, ...left];
}
