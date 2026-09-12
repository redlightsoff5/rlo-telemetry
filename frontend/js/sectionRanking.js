/* ==========================================================================
   RANKING POR SECCIÓN — the client half
   --------------------------------------------------------------------------
   The server measures; this module only decides how a measured section is
   named, which map points belong to it, how a selection becomes a request and
   how the bars are laid out. It imports nothing that touches the DOM, so every
   rule here is checked in node (frontend/tests/section-ranking.mjs) rather
   than by looking at a screenshot.

   The one thing it never does is compute a section time. That lives in
   backend/section_ranking.py, and a second implementation here would be a
   second chance for the bar and the table to disagree.
   ========================================================================== */

/* Used only if a payload arrives without its own resolution. The server's
   number is the measured one and always wins. */
export const FALLBACK_RESOLUTION_S = 0.1;

const round = (value) => Math.round(Number(value));

/** "Sección T20–T21", "Sector 2", "Sección 4120 m – 4635 m" — never invented. */
export function sectionTitle(section) {
  if (!section) return "Sección";
  if (section.title) return section.title;
  if (section.kind === "sector") return `Sector ${section.number}`;
  if (section.kind === "corners") {
    const span = section.from === section.to
      ? `T${section.from}` : `T${section.from}–T${section.to}`;
    return `Sección ${span}`;
  }
  return `Sección ${round(section.start)} m – ${round(section.end)} m`;
}

/** The corners a section contains, as the telemetry range bar writes them. */
export function cornersLabel(section) {
  const inside = section?.cornersInside || [];
  if (!inside.length) return null;
  return inside.length === 1 ? `T${inside[0]}` : `T${inside[0]}–T${inside[inside.length - 1]}`;
}

/** One line that says which metres, how long, and — for a bare range — what
    it contains. A range is named by its metres; the corners are a caption, not
    a name it did not earn. */
export function sectionCaption(section) {
  if (!section) return "";
  const parts = [`${round(section.start)}–${round(section.end)} m`, `${round(section.length)} m`];
  const corners = cornersLabel(section);
  if (section.kind === "range" && corners) parts.push(`contiene ${corners}`);
  if (section.kind === "named" && section.cornerLabel) parts.push(section.cornerLabel);
  return parts.join(" · ");
}

/** Is a reference-lap metre inside the section? Inclusive at both ends. */
export function inSection(metre, section) {
  const d = Number(metre);
  return Number.isFinite(d) && d >= Number(section.start) && d <= Number(section.end);
}

/**
 * First and last map point inside the section, on the SAME axis the section is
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

/* ---- selection ⇄ request -------------------------------------------------- */

/** What the section selector offers, from the server's catalogue. */
export function sectionChoices(catalogue) {
  const sectors = (catalogue?.sectors || []).map((item) => ({
    value: `sector:${item.number}`, label: item.label,
  }));
  const corners = (catalogue?.corners || []).map((item) => ({
    value: String(item.label), label: `T${item.label}`,
  }));
  const named = (catalogue?.named || []).map((item) => ({
    value: `named:${item.id}`, label: item.name,
  }));
  return { sectors, corners, named };
}

/** The query for a choice. Corners take a from and a to; a single corner is
    both. Returns null for a choice that is not a request (a malformed value). */
export function sectionQuery(choice) {
  if (!choice) return {};
  if (choice.kind === "sector") return { sector: choice.number };
  if (choice.kind === "named") return { named: choice.id };
  if (choice.kind === "corners") return { from: choice.from, to: choice.to ?? choice.from };
  if (choice.kind === "range") {
    const start = Number(choice.start);
    const end = Number(choice.end);
    if (!Number.isFinite(start) || !Number.isFinite(end)) return null;
    return {
      start: Math.round(start * 10) / 10,
      end: Math.round(end * 10) / 10,
      domain: Number.isFinite(Number(choice.domain)) ? Math.round(Number(choice.domain) * 10) / 10 : undefined,
    };
  }
  return null;
}

/** The choice a returned section corresponds to, so the controls show what the
    server actually answered — the default included. */
export function choiceFromSection(section) {
  if (!section) return null;
  if (section.kind === "sector") return { kind: "sector", number: section.number };
  if (section.kind === "named") return { kind: "named", id: String(section.id).replace(/^n:/, "") };
  if (section.kind === "corners") return { kind: "corners", from: section.from, to: section.to };
  const requested = section.requested || {};
  return { kind: "range", start: requested.start ?? section.start, end: requested.end ?? section.end,
    domain: requested.domain };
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

/** Everything on screen, and everyone left off it with the reason. */
export function csvRows(payload) {
  const section = payload?.section || {};
  const common = {
    seccion: sectionTitle(section),
    inicio_m: section.start ?? "",
    fin_m: section.end ?? "",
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
    tiempo_seccion_s: row.seconds,
    delta_s: row.delta,
    indistinguible_de_p1: row.withinResolution ? "si" : "no",
    entrada_kmh: row.entrySpeed ?? "",
    minima_kmh: row.minSpeed ?? "",
    salida_kmh: row.exitSpeed ?? "",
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
    tiempo_seccion_s: "",
    delta_s: "",
    indistinguible_de_p1: "",
    entrada_kmh: "",
    minima_kmh: "",
    salida_kmh: "",
    fuente_tiempo: "",
    alineacion: "",
    motivo_exclusion: item.reason,
  }));
  return [...ranked, ...left];
}
