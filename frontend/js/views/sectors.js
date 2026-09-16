/* ==========================================================================
   SECTORES Y VELOCIDAD
   --------------------------------------------------------------------------
   Answers "where is the time going". The sector matrix localises the deficit,
   the ideal lap puts a ceiling on it, the timing table keeps observed values
   honest (one lap per row, or session bests clearly flagged as mixed), and the
   speed section separates a single 330 km/h reading from a car that lives
   there.
   ========================================================================== */

import { el, mount } from "../dom.js";
import { api } from "../api.js";
import { state, exportContext } from "../state.js";
import { withState, emptyState } from "../ui/states.js";
import { chartCard } from "../ui/card.js";
import { tableCard, dataTable, driverCell } from "../ui/table.js";
import { segmented, legend } from "../ui/controls.js";
import { createChart } from "../charts/engine.js";
import { spreadSpec } from "../charts/spread.js";
import { rankingSpec } from "../charts/ranking.js";
import { scatterSpec } from "../charts/scatter.js";
import { sectionBarsSpec } from "../charts/sectionBars.js";
import { dominanceMapSpec } from "../charts/dominanceMap.js";
import {
  FALLBACK_RESOLUTION_S, choiceFromSection, cornerChoices, cornerTargets, csvRows,
  highlightReadout, metricsFor, sectionCaption, sectionQuery, sectionTitle,
  segmentTypes, segmentsOfType, typeOfChoice,
} from "../sectionRanking.js";
import {
  FILTERS, WHY_THREE, contestedLabel, csvRows as dominanceCsvRows, driverTotals,
  filterSegments, geometryNotice, methodNote, rankingChoice, tableRow, totals,
} from "../dominance.js";
import { tipHtml, compoundPill, spreadLegend } from "./pace.js";
import {
  DASH, lapTime, delta, num, pct, isNum, readable,
  compoundColor, compoundLabel, compoundShort,
} from "../format.js";

export async function renderSectors(target, { trackChart }) {
  return withState(target, async () => {
    const [sectors, speed] = await Promise.all([
      api.sectors(state.base),
      api.speed(state.base).catch(() => null),
    ]);
    return build(sectors, speed, trackChart);
  }, { steps: ["Descargando sectores y velocidades", "Calculando matriz", "Construyendo distribuciones"] });
}

function build(data, speed, trackChart) {
  const root = el("div");

  root.append(el("div.section-head",
    el("div",
      el("h2", {}, "Sectores y velocidad"),
      el("p.lede", {}, "Dónde gana y pierde tiempo cada coche, y con qué perfil de velocidad lo hace.")),
    el("div.rule")));

  root.append(sectorMatrixCard(data));
  // Needs one lap of telemetry per driver, which is the slow part of a cold
  // session, so it loads into its own slot instead of holding up the view.
  const sectionSlot = el("div");
  root.append(sectionSlot);
  loadSegmentTools(sectionSlot, trackChart, data);
  root.append(sectorDistributionCard(data, trackChart).node);
  root.append(timingTableCard(data));

  if (speed) {
    root.append(el("div.section-head", el("div", el("h2", {}, "Velocidad")), el("div.rule")));
    root.append(speedRankingCard(speed, trackChart).node);
    root.append(speedConsistencyCard(speed, trackChart).node);
    const throttleSlot = el("div");
    root.append(throttleSlot);
    loadThrottle(throttleSlot, trackChart);
    // The speed profile needs the lap distance, which lives in the telemetry,
    // so it loads on its own rather than holding up the whole section.
    const profileSlot = el("div");
    root.append(profileSlot);
    loadSpeedProfile(profileSlot, trackChart);
  }

  return root;
}

/* ========================================================================== */
/* Sector performance matrix + ideal lap                                       */
/* ========================================================================== */
function sectorMatrixCard(data) {
  let mode = "delta";

  const maxDelta = {};
  for (const i of [1, 2, 3]) {
    maxDelta[i] = Math.max(0.001, ...data.rows.map((r) => r[`s${i}Delta`] || 0));
  }
  const bestIdeal = Math.min(...data.rows.map((r) => (r.ideal == null ? Infinity : r.ideal)));

  const head = [
    { label: "Piloto", sticky: true, align: "left" },
    { label: "S1" }, { label: "S2" }, { label: "S3" },
    { label: "Vuelta ideal", title: "Suma de los tres mejores sectores personales" },
    { label: "Vuelta rápida" },
    { label: "Potencial", title: "Diferencia entre la vuelta ideal y la vuelta rápida real" },
  ];

  const buildRows = () => data.rows.map((row) => [
    driverCell(row.driver, { color: row.color, team: row.team }),
    ...[1, 2, 3].map((i) => sectorCell(row, i, maxDelta[i], mode)),
    el("td", { class: row.ideal === bestIdeal ? "best" : "" },
      row.ideal == null ? el("span.none", {}, DASH) : lapTime(row.ideal)),
    el("td", {}, row.fastest == null ? el("span.none", {}, DASH) : lapTime(row.fastest)),
    el("td", {
      title: row.sameLap
        ? "Los tres mejores sectores son de la misma vuelta"
        : "Los mejores sectores proceden de vueltas distintas",
    }, row.potential == null
      ? el("span.none", {}, DASH)
      : (row.potential === 0 ? el("span.none", {}, "0.000") : num(row.potential, 3))),
  ]);

  const card = tableCard({
    id: "sector-matrix",
    title: "Matriz de sectores",
    filename: "matriz-sectores",
    methodology: data.methodology,
    context: () => exportContext(),
    head,
    rows: buildRows(),
    meta: [`${data.rows.length} pilotos`, "mejor sector personal de cada uno"],
    note: "La vuelta ideal suma los tres mejores sectores personales, que casi siempre proceden de vueltas distintas: es un techo teórico, no un resultado.",
    // Exports what the table is showing: the selected representation leads,
    // and the other one follows rather than being dropped.
    csv: () => data.rows.map((r) => ({
      modo: mode === "delta" ? "delta al mejor sector" : "tiempo absoluto",
      piloto: r.driver, equipo: r.team,
      ...(mode === "delta"
        ? {
          s1_delta_s: r.s1Delta, s2_delta_s: r.s2Delta, s3_delta_s: r.s3Delta,
          s1_s: r.s1, s2_s: r.s2, s3_s: r.s3,
        }
        : {
          s1_s: r.s1, s2_s: r.s2, s3_s: r.s3,
          s1_delta_s: r.s1Delta, s2_delta_s: r.s2Delta, s3_delta_s: r.s3Delta,
        }),
      s1_vuelta: r.s1Lap, s2_vuelta: r.s2Lap, s3_vuelta: r.s3Lap,
      vuelta_ideal_s: r.ideal, vuelta_rapida_s: r.fastest, potencial_s: r.potential,
      sectores_misma_vuelta: r.sameLap,
    })),
    exportRows: () => data.rows.map((r) => ({
      accent: r.color,
      cells: [
        { text: r.driver, bold: true },
        ...[1, 2, 3].map((i) => ({
          text: mode === "delta"
            ? (r[`s${i}Delta`] === 0 ? "0.000" : delta(r[`s${i}Delta`]))
            : num(r[`s${i}`], 3),
          bold: r[`s${i}Delta`] === 0,
          color: r[`s${i}Delta`] === 0 ? "#e10600" : null,
          dim: r[`s${i}`] == null,
        })),
        { text: lapTime(r.ideal), bold: r.ideal === bestIdeal },
        { text: lapTime(r.fastest) },
        { text: r.potential == null ? DASH : num(r.potential, 3), dim: r.potential === 0 },
      ],
    })),
  });

  card.setControls([
    segmented({
      label: "Valores",
      options: [
        { value: "delta", label: "Δ al mejor sector" },
        { value: "absolute", label: "Tiempo absoluto" },
      ],
      value: mode,
      onChange: (v) => { mode = v; card.refresh(head, buildRows()); },
    }),
  ]);
  return card.node;
}

function sectorCell(row, index, maxDelta, mode) {
  const value = row[`s${index}`];
  const d = row[`s${index}Delta`];
  if (value == null) return el("td.none", {}, DASH);
  const intensity = isNum(d) && maxDelta > 0 ? Math.min(1, d / maxDelta) : 0;
  const isBest = d === 0;
  return el("td.heat", { title: `Mejor S${index} en la vuelta ${row[`s${index}Lap`] ?? DASH}` },
    // A restrained tint: readable at every level, and the best sector marked in
    // brand red rather than by an aggressive full-saturation heatmap.
    el("span.fill", {
      style: {
        background: isBest
          ? "rgba(225,6,0,0.20)"
          : `rgba(152,161,173,${(intensity * 0.20).toFixed(3)})`,
      },
    }),
    el("span.txt", { class: isBest ? "best" : "" },
      mode === "delta" ? (isBest ? "0.000" : delta(d)) : num(value, 3)));
}

/* ========================================================================== */
/* Ranking por sección — who is quickest through one piece of the circuit      */
/* ========================================================================== */
const RULE_OPTIONS = [
  { value: "fastest", label: "Vuelta rápida", title: "La vuelta rápida válida de cada piloto" },
  { value: "representative", label: "Representativa",
    title: "La mejor vuelta que pasa el filtro canónico de vueltas limpias" },
];

const ALIGNMENT_TEXT = {
  reference: "vuelta de referencia",
  anchored: "anclada en las líneas de sector",
  fraction: "como fracción de vuelta (sin anclaje)",
};

/**
 * One segment of the circuit, the whole field, one lap each. Every number comes
 * from /api/v2/sectionranking; this card chooses the question and draws the
 * answer. WHICH segments exist is the server's catalogue, never a list here.
 */
async function loadSectionRanking(slot, trackChart) {
  const ui = { rule: "fastest", choice: null, payload: null };
  let token = 0;
  let chart = null;

  /* A stretch handed over from the telemetry range bar wins over the default,
     once — but only for the session it was drawn on. */
  const handoff = state.sectionRange;
  if (handoff) {
    state.sectionRange = null;
    const same = handoff.session
      && handoff.session.year === state.year && handoff.session.round === state.round
      && handoff.session.session === state.session;
    if (same) ui.choice = { type: "range", start: handoff.start, end: handoff.end, domain: handoff.domain };
  }

  const card = chartCard({
    id: "section-ranking",
    title: "Ranking por tramo",
    filename: "ranking-tramo",
    context: () => exportContext(),
    methodology: {
      source: "Telemetría FastF1 de una vuelta por piloto.",
      calculation: "Se carga con los datos del tramo elegido.",
    },
    csv: () => (ui.payload ? csvRows(ui.payload) : []),
  });
  const status = el("div.section-status");
  const box = el("div.chart");
  const tableSlot = el("div.section-ranking-table");
  const excludedSlot = el("div");
  card.setBody(el("div.skeleton", { style: { height: "360px" } }));
  mount(slot, card.node);
  await load({ scroll: !!ui.choice });

  async function load({ scroll = false } = {}) {
    const mine = ++token;
    if (ui.payload) card.setMeta([...(card.meta || []).filter((m) => m !== "cargando…"), "cargando…"]);
    let payload;
    try {
      payload = await api.sectionRanking(state.base, sectionQuery(ui.choice) || {}, ui.rule);
    } catch (error) {
      if (mine !== token) return;
      // A refused segment (a corner shorter than its own boundary error, say)
      // keeps the controls, so the reader can pick another one.
      if (ui.payload) {
        mount(status, emptyState("Ese tramo no se puede medir", error.message));
        card.setMeta((card.meta || []).filter((m) => m !== "cargando…"));
      } else {
        card.setBody(emptyState("Ranking por tramo no disponible", error.message));
      }
      return;
    }
    if (mine !== token) return;
    ui.payload = payload;
    ui.choice = choiceFromSection(payload.section);
    mount(status);
    render();
    if (scroll) slot.scrollIntoView({ block: "start" });
  }

  function render() {
    const data = ui.payload;
    const section = data.section;
    const title = sectionTitle(section);
    const resolution = Number.isFinite(data.resolution) ? data.resolution : FALLBACK_RESOLUTION_S;
    card.setTitle(`Ranking por tramo · ${title}`);
    // The image carries the segment's own name, the way the catalogue writes it.
    card.opts.exportTitle = title.toUpperCase();
    card.opts.methodology = data.methodology;
    card.setControls([
      ...sectionPicker(data, ui.choice, (next) => { ui.choice = next; load(); }),
      segmented({
        label: "Vuelta", options: RULE_OPTIONS, value: ui.rule,
        onChange: (value) => { ui.rule = value; load(); },
      }),
    ]);
    card.setMeta([
      `${data.counts.ranked} de ${data.counts.drivers} pilotos`,
      sectionCaption(section),
      section.timeSource === "timing" ? "tiempo oficial de sector" : "tiempo de telemetría",
      `resolución ±${resolution.toFixed(1)} s`,
    ]);
    const anchored = data.alignment?.anchored ?? 0;
    const others = (data.rows || []).filter((row) => row.alignment !== "reference").length;
    // Where the segment comes from is part of the answer: a reader who cannot
    // see how its edges were placed cannot judge a two-hundredth of a second.
    card.setNote((geometryNotice(data) ? `${geometryNotice(data)} ` : "")
      + `${title}: ${section.provenance}. `
      + `Referencia: ${data.reference.driver} V${data.reference.lap} (${data.reference.lapTime}); `
      + `sus metros definen el tramo. ${anchored} de ${others} vueltas ancladas en las líneas de sector. `
      + `Una diferencia menor que ±${resolution.toFixed(1)} s no distingue a dos pilotos con telemetría pública.`);

    if (!chart) {
      card.setBody(status, box, tableSlot, excludedSlot);
      chart = trackChart(createChart(box, spec()));
      card.setChart(chart, spec);
    } else {
      chart.update(spec());
    }
    mount(tableSlot, rankingTable(data));
    mount(excludedSlot, excludedList(data));
  }

  function spec() {
    const data = ui.payload;
    const resolution = Number.isFinite(data.resolution) ? data.resolution : FALLBACK_RESOLUTION_S;
    const ruleShort = ui.rule === "fastest" ? "vuelta rápida" : "vuelta representativa";
    const metrics = metricsFor(data.section);
    return sectionBarsSpec({
      rows: (data.rows || []).map((row) => ({
        id: row.driver, label: row.driver, color: row.color, styleIndex: row.styleIndex,
        value: row.seconds, delta: row.delta, withinResolution: row.withinResolution, payload: row,
      })),
      section: data.section,
      map: data.map,
      corners: data.corners,
      resolution,
      title: sectionTitle(data.section),
      caption: `${sectionCaption(data.section)} · ${ruleShort}`,
      highlight: highlightReadout(data),
      bandNote: `Banda gris: resolución ±${resolution.toFixed(1)} s. Dentro, indistinguible de P1.`,
      format: (value) => value.toFixed(3),
      tooltip: (row) => {
        const r = row.payload;
        const speed = (v) => (isNum(v) ? String(Math.round(v)) : DASH);
        return tipHtml(`${r.name || r.driver}`, r.color, [
          ["Posición", `P${r.rank}`],
          ["Tiempo en el tramo", `${r.seconds.toFixed(3)} s`],
          ["Δ al más rápido", r.rank === 1 ? DASH
            : `+${r.delta.toFixed(3)} s${r.withinResolution ? " · ≈ P1" : ""}`],
          // The speeds this KIND of segment is read for, in the server's order.
          ...metrics.map((m) => [m.label, `${speed(r[m.key])} ${m.unit || ""}`.trim()]),
          ["Vuelta", `V${r.lap ?? DASH} · ${r.lapTime || DASH}`],
        ], [r.team, ALIGNMENT_TEXT[r.alignment]].filter(Boolean).join(" · "));
      },
    });
  }

  /* The dominance map opens a segment here, by the SAME id the catalogue
     published, so the two features cannot end up on different metres. */
  return {
    open(choice) {
      if (!choice) return;
      ui.choice = choice;
      load({ scroll: true });
    },
  };
}

/* ==========================================================================
   Three ways of asking the same question about the same partition. One slot,
   one at a time, each loaded the first time it is opened — the full field
   costs a telemetry pass for twenty-two cars and must not be paid for by
   someone who only wanted the ranking.
   ========================================================================== */
function loadSegmentTools(root, trackChart, data) {
  const panes = { ranking: el("div"), selected: el("div"), field: el("div") };
  const started = {};
  let ranking = null;

  /* The grid in pace order, with its colours, straight off the timing table
     that is already on screen. It seeds the picker and picks the opening pair,
     so the dominance card never has to ask the server who is in the session —
     and never has to ask for "everybody" just to find out. */
  const seed = (data?.timing?.fastestLap || []).map((row) => ({
    driver: row.driver, color: row.color, team: row.team, styleIndex: row.styleIndex,
  }));

  const bar = segmented({
    label: "Vista",
    options: [
      { value: "ranking", label: "Ranking de tramo" },
      { value: "selected", label: "Dominio 2–3 pilotos", title: WHY_THREE },
      { value: "field", label: "Parrilla completa",
        title: "Dónde se separa la parrilla y dónde va todo el mundo igual" },
    ],
    value: "ranking",
    onChange: (mode) => show(mode),
  });
  root.append(el("div.segment-modes", bar), panes.ranking, panes.selected, panes.field);
  show("ranking");

  function show(mode) {
    for (const [key, pane] of Object.entries(panes)) {
      pane.classList.toggle("hidden", key !== mode);
    }
    // A chart that was display:none while the window changed size kept the
    // width it last saw, so a phone that switched panes got a desktop-sized
    // map. Nudging the size the charts already listen for re-measures the one
    // that just appeared, and costs nothing for the ones that did not move.
    setTimeout(() => window.dispatchEvent(new Event("resize")), 0);
    if (started[mode]) return;
    started[mode] = true;
    if (mode === "ranking") ranking = loadSectionRanking(panes.ranking, trackChart);
    else loadDominance(panes[mode], trackChart, mode, openRanking, seed);
  }

  /* A segment on the dominance map and a segment in the ranking are the same
     id, so opening one from the other cannot land on different metres. */
  async function openRanking(choice) {
    if (!choice) return;
    show("ranking");
    bar.setValue?.("ranking");
    if (!ranking) return;
    const controller = await ranking;
    controller?.open?.(choice);
  }
}

/**
 * The circuit painted by who owns it (two or three drivers) or by how tied the
 * field is (everyone). One request draws the whole map.
 */
async function loadDominance(slot, trackChart, mode, openRanking, seed = []) {
  const field = mode === "field";
  // Two drivers, chosen before the first request: asking with none would ask
  // the whole grid, which is the other card's question and forty seconds of
  // telemetry nobody asked for.
  const ui = {
    drivers: field ? [] : seed.slice(0, 2).map((item) => item.driver),
    filter: "all",
    payload: null,
  };
  let token = 0;
  let chart = null;

  const card = chartCard({
    id: field ? "field-contested" : "segment-dominance",
    title: field ? "Parrilla completa · dónde se separa" : "Dominio del circuito",
    filename: field ? "parrilla-disputa" : "dominio-circuito",
    context: () => exportContext(),
    methodology: {
      source: "Telemetría FastF1 de varias vueltas limpias por piloto.",
      calculation: "Se carga con los tramos del circuito.",
    },
    csv: () => (ui.payload ? dominanceCsvRows(ui.payload, visible()) : []),
  });
  const status = el("div.section-status");
  const noticeSlot = el("div");
  const box = el("div.chart");
  const summarySlot = el("div");
  const tableSlot = el("div.section-ranking-table");
  const excludedSlot = el("div");
  card.setBody(el("div.skeleton", { style: { height: "420px" } }));
  mount(slot, card.node);
  await load();

  function visible() {
    return filterSegments(ui.payload?.segments, ui.filter);
  }

  async function load() {
    const mine = ++token;
    if (ui.payload) card.setMeta([...(card.meta || []).filter((m) => m !== "cargando…"), "cargando…"]);
    let payload;
    try {
      payload = await api.segmentDominance(state.base, field ? [] : ui.drivers);
    } catch (error) {
      if (mine !== token) return;
      if (ui.payload) {
        mount(status, emptyState("No se pudo calcular", error.message));
        card.setMeta((card.meta || []).filter((m) => m !== "cargando…"));
      } else {
        card.setBody(emptyState(field ? "Parrilla completa no disponible"
          : "Dominio del circuito no disponible", error.message));
      }
      return;
    }
    if (mine !== token) return;
    ui.payload = payload;
    // The server decides who was actually compared; the picker shows that and
    // not what was asked for. In field mode the summary is only the winners,
    // so the asked-for list is left alone.
    if (!field) ui.drivers = (payload.summary || []).map((item) => item.driver);
    mount(status);
    render();
  }

  function render() {
    const data = ui.payload;
    const rows = visible();
    const sums = totals(rows, { lapDistance: data.metres.lap });
    card.opts.methodology = data.methodology;
    card.opts.exportTitle = (field ? "PARRILLA COMPLETA" : "DOMINIO DEL CIRCUITO");
    card.setControls([
      ...(field ? []
        : [driverPicker(seed.length ? seed : data.roster, ui.drivers,
          (next) => { ui.drivers = next; load(); })]),
      segmented({
        label: "Tramos", options: FILTERS, value: ui.filter,
        onChange: (value) => { ui.filter = value; render(); },
      }),
    ]);
    card.setMeta([
      field ? `${data.counts.drivers} pilotos` : ui.drivers.join(" vs "),
      `${sums.resolved} de ${sums.segments} tramos con ganador`,
      `${Math.round(sums.wonMetres)} m de ${Math.round(sums.metres)} adjudicados`,
      data.trend.applied ? "evolución de pista corregida" : null,
    ].filter(Boolean));
    card.setNote(field
      ? `${methodNote(data)} Con la parrilla completa casi ningún tramo tiene un ganador `
        + `distinguible, así que el mapa no pinta ganadores: pinta cuánta gente cabe dentro de la `
        + `incertidumbre del más rápido. Referencia: ${data.reference.driver} `
        + `V${data.reference.lap} (${data.reference.lapTime}); sus metros definen los tramos.`
      : `${methodNote(data)} ${WHY_THREE} Un empate técnico no dice que vayan igual de rápido: `
        + `dice que esta medida no puede distinguirlos.`);
    mount(noticeSlot, geometryNotice(data)
      ? el("div.geometry-notice", {}, geometryNotice(data)) : null);

    if (!chart) {
      card.setBody(status, noticeSlot, box, summarySlot, tableSlot, excludedSlot);
      chart = trackChart(createChart(box, spec()));
      card.setChart(chart, spec);
    } else {
      chart.update(spec());
    }
    mount(summarySlot, summaryBlock(data, rows, sums));
    mount(tableSlot, segmentTable(rows, openRanking));
    mount(excludedSlot, excludedList(data));
  }

  function spec() {
    const data = ui.payload;
    const rows = visible();
    const sums = totals(rows, { lapDistance: data.metres.lap });
    const colors = Object.fromEntries((data.summary || []).map((item) => [item.driver, item.color]));
    return dominanceMapSpec({
      segments: rows,
      mode,
      colors,
      map: data.map,
      legend: field ? [] : driverTotals(rows, data.summary, { lapDistance: sums.metres }),
      title: field ? "Parrilla completa" : `Dominio · ${ui.drivers.join(" vs ")}`,
      // The provenance travels inside the chart so an exported PNG keeps it.
      caption: (field
        ? `${data.counts.drivers} pilotos · ${sums.segments} tramos · `
          + `${sums.resolved} con ganador distinguible`
        : `${sums.resolved} de ${sums.segments} tramos adjudicados · `
          + `${Math.round(sums.tieMetres)} m en empate técnico`)
        + (data.segmentGeometry?.source === "derived" ? " · geometría derivada" : ""),
      onSelect: (row) => openRanking?.(rankingChoice(row)),
      tooltip: (row) => {
        const line = tableRow(row);
        return tipHtml(row.name, row.status === "resolved"
          ? (colors[row.winner] || null) : null, [
          ["Estado", line.statusLabel],
          ["Más rápido (nominal)", `${line.nominal || DASH} ${line.nominalSeconds} s`],
          ["Segundo", row.runnerUp ? `${row.runnerUp} ${line.margin} s` : DASH],
          ["Incertidumbre (1σ)", `${line.uncertainty} s`],
          field ? ["Indistinguibles de P1", contestedLabel(row)] : null,
          ["Longitud", `${Math.round(row.length)} m`],
        ].filter(Boolean), row.reason || "Pulsa para ver el ranking completo del tramo");
      },
    });
  }
}

/* Two or three, never four: past three the map is mostly grey and the number
   on the card would be a promise the measurement cannot keep. */
function driverPicker(roster, chosen, onPick) {
  const picked = new Set(chosen);
  const box = el("div.driver-chips");
  const render = () => {
    mount(box, roster.map((item) => {
      const on = picked.has(item.driver);
      const chip = el("button.chip", {
        type: "button",
        class: on ? "chip on" : "chip",
        style: on ? { borderColor: item.color, color: readable(item.color) } : {},
        title: on ? "Quitar del mapa" : "Añadir al mapa",
        "aria-pressed": on ? "true" : "false",
      }, item.driver);
      chip.addEventListener("click", () => {
        if (on) picked.delete(item.driver);
        else if (picked.size >= 3) return;
        else picked.add(item.driver);
        render();
        if (picked.size >= 2) onPick([...picked]);
      });
      return chip;
    }));
    box.classList.toggle("at-limit", picked.size >= 3);
  };
  render();
  return el("div.control-group",
    el("span.micro", { title: WHY_THREE }, "Pilotos"), box);
}

function summaryBlock(data, rows, sums) {
  const perDriver = driverTotals(rows, data.summary, { lapDistance: sums.metres });
  const pill = (label, value, hint) => el("div.dom-stat", { title: hint || "" },
    el("b", {}, value), el("span", {}, label));
  const head = el("div.dom-stats",
    pill("tramos con ganador", String(sums.resolved)),
    pill("empates técnicos", String(sums.tie)),
    pill("sin datos", String(sums.unavailable)),
    pill("adjudicado", `${sums.resolvedShare.toFixed(0)} %`,
      "Metros con ganador sobre los metros que muestra el filtro"),
    pill("metros en empate", `${Math.round(sums.tieMetres)} m`));
  if (data.mode === "field") {
    return el("div", head, el("p.micro.dom-note", {},
      `${data.counts.withoutSegments ?? 0} pilotos no ganan ningún tramo de forma distinguible. `
      + "El mapa colorea cuánta parrilla cabe dentro de la incertidumbre del más rápido, "
      + "no quién gana."));
  }
  return el("div", head, dataTable({
    head: [
      { label: "Piloto", sticky: true, align: "left" },
      { label: "Tramos" }, { label: "Curvas" }, { label: "Tramos rectos" },
      { label: "Metros" }, { label: "% vuelta" }, { label: "Gana (s)" },
    ],
    rows: perDriver.map((item) => [
      driverCell(item.driver, { color: item.color, team: item.team }),
      el("td", { class: item.segments ? "best" : "" }, String(item.segments)),
      String(item.corners), String(item.straights),
      `${Math.round(item.metres)}`,
      `${item.share.toFixed(1)} %`,
      item.gain ? item.gain.toFixed(3) : el("td.none", {}, DASH),
    ]),
  }));
}

function segmentTable(rows, onOpen) {
  const node = dataTable({
    head: [
      { label: "Tramo", sticky: true, align: "left" },
      { label: "Ganador", title: "Sólo si el margen supera la incertidumbre" },
      { label: "Más rápido", title: "El número más bajo, que no es lo mismo que un ganador" },
      { label: "Margen (s)" },
      { label: "Incert. (s)", title: "1σ de esta comparación en este tramo" },
      { label: "Estado" },
    ],
    rows: rows.map((row) => {
      const line = tableRow(row);
      return [
        el("td", { title: `${Math.round(row.start)}–${Math.round(row.end)} m` }, line.name),
        line.winner
          ? el("td", { class: "best" }, line.winner)
          : el("td.none", {}, DASH),
        el("td", { title: line.nominal ? `${line.nominalSeconds} s` : "" },
          line.nominal ? `${line.nominal} ${line.nominalSeconds}` : DASH),
        line.margin,
        line.uncertainty,
        el("td", { class: `dom-${row.status}`, title: line.reason || "" }, line.statusLabel),
      ];
    }),
  });
  // A row opens THAT segment in the ranking, by the id the catalogue gave it.
  // A segment the ranking cannot show does not pretend to be clickable.
  const bodyRows = [...node.querySelectorAll("tbody tr")];
  rows.forEach((row, index) => {
    const target = bodyRows[index];
    const choice = rankingChoice(row);
    if (!target || !choice) return;
    target.classList.add("dom-row");
    target.tabIndex = 0;
    target.setAttribute("role", "button");
    target.title = `Ver el ranking completo de ${row.name}`;
    const go = () => onOpen?.(choice);
    target.addEventListener("click", go);
    target.addEventListener("keydown", (event) => {
      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        go();
      }
    });
  });
  return node;
}

/* Type first, then the segment. The lists come from the server's catalogue, so
   a segment this circuit does not have cannot be asked for; a combination is
   the one thing built here, from two corners, and its "hasta" list starts
   after the chosen corner so a backwards pair cannot be built either. */
function sectionPicker(data, choice, onPick) {
  const catalogue = data.catalogue || {};
  const types = segmentTypes(catalogue);
  const corners = cornerChoices(catalogue);
  const current = choice || {};
  const activeType = typeOfChoice(current);

  const typeSelect = el("select", { "aria-label": "Tipo de tramo" }, types.map((item) =>
    el("option", { value: item.value }, item.count ? `${item.label} (${item.count})` : item.label)));
  if (types.some((item) => item.value === activeType)) typeSelect.value = activeType;

  const segSelect = el("select", { "aria-label": "Tramo" });
  const from = el("select", { "aria-label": "Desde la curva" },
    corners.map((o) => el("option", { value: o.value }, o.label)));
  const to = el("select", { "aria-label": "Hasta la curva" });
  const segGroup = el("div.control-group", el("span.micro", {}, "Tramo"), segSelect);
  const fromGroup = el("div.control-group", el("span.micro", {}, "Desde"), from);
  const toGroup = el("div.control-group", el("span.micro", {}, "hasta"), to);
  // A hand-drawn range has no list to pick from: it was drawn in Telemetría.
  const rangeGroup = el("div.control-group", el("span.micro", {}, "Rango"),
    el("span.control-static", {}, sectionCaption(data.section)));
  if (current.type === "group") {
    from.value = String(current.from);
  }

  const fillSegments = () => {
    const options = segmentsOfType(catalogue, typeSelect.value);
    mount(segSelect, options.map((o) => el("option", { value: o.value, title: o.detail },
      o.detail ? `${o.label} · ${o.detail}` : o.label)));
    if (current.type === "segment" && options.some((o) => o.value === current.id)) {
      segSelect.value = current.id;
    }
  };
  const fillTo = () => {
    const keep = current.type === "group" && String(current.from) === from.value
      ? String(current.to) : to.value;
    // A single corner is a corner, not a combination of itself, so the corner
    // chosen as the start is not offered as the end.
    const options = cornerTargets(corners, from.value).filter((o) => o.value !== from.value);
    mount(to, options.map((o) => el("option", { value: o.value }, o.label)));
    to.value = options.some((o) => o.value === keep) ? keep : (options[0]?.value || "");
  };
  const refresh = () => {
    const type = typeSelect.value;
    segGroup.classList.toggle("hidden", type === "group" || type === "range");
    fromGroup.classList.toggle("hidden", type !== "group");
    toGroup.classList.toggle("hidden", type !== "group");
    rangeGroup.classList.toggle("hidden", type !== "range");
    if (type === "group") fillTo();
    else if (type !== "range") fillSegments();
  };
  const pick = () => {
    const type = typeSelect.value;
    if (type === "group") {
      if (to.value) onPick({ type: "group", from: from.value, to: to.value });
    } else if (type === "range") {
      if (current.type === "range") onPick(current);
    } else if (segSelect.value) {
      onPick({ type: "segment", id: segSelect.value });
    }
  };
  typeSelect.addEventListener("change", () => { refresh(); pick(); });
  segSelect.addEventListener("change", pick);
  from.addEventListener("change", () => { fillTo(); pick(); });
  to.addEventListener("change", pick);
  refresh();
  return [el("div.control-group", el("span.micro", {}, "Tipo"), typeSelect),
    segGroup, fromGroup, toGroup, rangeGroup];
}

/* The columns are the ones the server publishes for this KIND of segment: a
   corner is read entry / minimum / exit, a straight entry / Vmax / before the
   next braking zone / gain. Nothing here decides which. */
function rankingTable(data) {
  const metrics = metricsFor(data.section);
  const speed = (v) => (isNum(v) ? String(Math.round(v)) : el("td.none", {}, DASH));
  return dataTable({
    head: [
      { label: "Pos.", align: "right", sticky: false },
      { label: "Piloto", sticky: true, align: "left" },
      { label: "Tramo (s)", title: "Tiempo en el tramo" },
      { label: "Δ (s)", title: "Diferencia con el más rápido. ≈ = dentro de la resolución de la medida" },
      ...metrics.map((m) => ({ label: m.label, title: m.title || `${m.label} (${m.unit || ""})`.trim() })),
      { label: "Vuelta" },
    ],
    rows: (data.rows || []).map((row) => [
      el("td", {}, `P${row.rank}`),
      driverCell(row.driver, { color: row.color, team: row.team }),
      el("td", { class: row.rank === 1 ? "best" : "" }, row.seconds.toFixed(3)),
      row.rank === 1
        ? el("td.none", {}, DASH)
        : el("td", {
          class: row.withinResolution ? "within-resolution" : "",
          title: row.withinResolution
            ? "Dentro de la resolución de la medida: no se distingue de P1 con telemetría pública"
            : "",
        }, `${row.withinResolution ? "≈ " : ""}+${row.delta.toFixed(3)}`),
      ...metrics.map((m) => speed(row[m.key])),
      el("td", { title: row.lapTime || "" }, row.lap != null ? `V${row.lap}` : DASH),
    ]),
  });
}

/* Everyone left out, with the reason in words. An absent driver without a
   reason reads as a driver who was slow. */
function excludedList(data) {
  const out = data.excluded || [];
  if (!out.length) return null;
  return el("div.section-excluded",
    el("b", {}, `Fuera del ranking (${out.length})`),
    el("ul", {}, out.map((item) => el("li", {},
      el("span.abbr", {}, item.driver), ` — ${item.reason}`))));
}

/* ========================================================================== */
/* Sector distribution                                                         */
/* ========================================================================== */
function sectorDistributionCard(data, trackChart) {
  const ui = { sector: "1", laps: false };

  const card = chartCard({
    id: "sector-distribution",
    title: "Consistencia por sector",
    filename: "consistencia-sectores",
    methodology: {
      ...data.methodology,
      calculation: "Se toman los tiempos del sector elegido en las vueltas representativas de cada piloto y se leen el mejor, la mediana y el 50 % central (percentil 25 a percentil 75). El listado se ordena por la mediana del sector seleccionado.",
    },
    context: () => exportContext(),
    csv: () => (ui.laps
      ? (data.distributions[ui.sector] || []).flatMap((row) => row.samples.map((sample) => ({
        piloto: row.driver, equipo: row.team, sector: `S${ui.sector}`,
        vuelta: sample.lap, tiempo_s: sample.seconds,
        compuesto: sample.compound || "", vida_neumatico_vueltas: sample.tyreAge ?? "",
      })))
      : summaryRows().map((row) => ({
        piloto: row.label, equipo: row.team, sector: `S${ui.sector}`,
        mejor_s: row.best, mediana_s: row.median,
        delta_vs_mejor_mediana_s: row.delta,
        percentil25_s: row.p25, percentil75_s: row.p75,
        variacion_central_s: row.spread, muestras: row.n,
      }))),
  });

  const box = el("div.chart");
  const legendBox = el("div");
  card.setBody(box, legendBox);
  const chart = trackChart(createChart(box, spec()));
  card.setChart(chart, spec);

  card.setControls([
    segmented({
      label: "Sector",
      options: [{ value: "1", label: "S1" }, { value: "2", label: "S2" }, { value: "3", label: "S3" }],
      value: ui.sector,
      onChange: (v) => { ui.sector = v; chart.update(spec()); },
    }),
    segmented({
      label: "Sectores individuales",
      options: [
        { value: "off", label: "Ocultar" },
        { value: "on", label: "Mostrar", title: "Cada sector cronometrado como un punto" },
      ],
      value: "off",
      onChange: (v) => { ui.laps = v === "on"; chart.update(spec()); },
    }),
  ]);
  return card;

  function summaryRows() {
    const rows = (data.distributions[ui.sector] || []).map((r) => ({
      id: r.driver,
      label: r.driver,
      team: r.team,
      color: r.color,
      styleIndex: r.styleIndex,
      median: r.stats.median,
      best: r.stats.min,
      p25: r.stats.q1,
      p75: r.stats.q3,
      spread: +(r.stats.q3 - r.stats.q1).toFixed(3),
      n: r.stats.n,
      points: (r.samples || []).filter((sample) => isNum(sample.seconds)).map((sample) => ({
        value: sample.seconds, color: sample.compoundColor, payload: sample,
      })),
    })).sort((a, b) => a.median - b.median);
    if (rows.length) {
      const bestMedian = Math.min(...rows.map((r) => r.median));
      for (const row of rows) row.delta = +(row.median - bestMedian).toFixed(3);
    }
    return rows;
  }

  function spec() {
    const rows = summaryRows();
    const best = data.bestSector[ui.sector];
    card.setMeta([`Sector ${ui.sector}`, `${rows.reduce((a, r) => a + r.n, 0)} sectores válidos`,
      best != null ? `mejor ${num(best, 3)} s` : null]);
    card.setNote("Ordenado por la mediana del sector seleccionado. La matriz de sectores de arriba localiza el déficit; esto dice si es repetible.");
    mount(legendBox, spreadLegend({ bestLabel: "mejor sector", spreadLabel: "50 % central de los sectores" }));

    if (!rows.length) {
      return { height: () => 180, draw(g) { g.frame(); g.text("Sin datos de este sector", g.width / 2, g.height / 2, { align: "center", color: g.t.text3 }); } };
    }
    return spreadSpec({
      rows: rows.map((r) => ({ ...r, sublabel: `${r.n} vueltas`, value: num(r.median, 3) })),
      showPoints: ui.laps,
      valueLabel: `Tiempo del sector ${ui.sector} (s)`,
      format: (v) => num(v, 2),
      deltaFormat: (v) => (v === 0 ? DASH : delta(v)),
      reference: best != null ? { value: best, label: "mejor" } : null,
      tooltip: (payload) => (payload.kind === "lap"
        ? tipHtml(payload.row.label, payload.row.color, [
          ["Vuelta", payload.point.payload.lap ?? DASH],
          [`Sector ${ui.sector}`, `${num(payload.point.value, 3)} s`],
          ["Δ al mejor", best != null ? delta(payload.point.value - best) : DASH],
          ["Compuesto", payload.point.payload.compound ? compoundLabel(payload.point.payload.compound) : DASH],
        ])
        : tipHtml(payload.row.label, payload.row.color, [
          ["Mejor", `${num(payload.row.best, 3)} s`],
          ["Mediana", `${num(payload.row.median, 3)} s`],
          ["Δ vs mejor mediana", payload.row.delta === 0 ? "referencia" : delta(payload.row.delta)],
          ["50 % central", `${num(payload.row.p25, 3)} – ${num(payload.row.p75, 3)} s`],
          ["Variación central", `${num(payload.row.spread, 3)} s`],
          ["Muestras", payload.row.n],
        ], payload.row.team)),
    });
  }
}

/* ========================================================================== */
/* Timing table — two modes, never mixed by accident                           */
/* ========================================================================== */
function timingTableCard(data) {
  let mode = "fastestLap";

  const card = tableCard({
    id: "timing-table",
    title: "Tabla de tiempos",
    filename: "tabla-tiempos",
    methodology: data.methodology,
    context: () => exportContext(),
    head: headFor(),
    rows: rowsFor(),
    meta: ["vuelta rápida o mejores de sesión"],
    // The CSV is whichever mode is on screen — the two are deliberately
    // different statistics and must never be mixed in one file.
    csv: () => (mode === "fastestLap"
      ? data.timing.fastestLap.map((r) => ({
        modo: "vuelta rapida (una sola vuelta por fila)",
        piloto: r.driver, equipo: r.team, vuelta: r.lap,
        tiempo_s: r.seconds, tiempo_texto: lapTime(r.seconds), gap_s: r.gap,
        s1_s: r.s1, s2_s: r.s2, s3_s: r.s3,
        speed_i1_kmh: r.speedI1, speed_i2_kmh: r.speedI2,
        speed_meta_kmh: r.speedFL, speed_trap_kmh: r.speedST,
        compuesto: r.compound, vida_neumatico_vueltas: r.tyreAge,
      }))
      : data.timing.sessionBest.map((r) => ({
        modo: "mejores de sesion (cada valor puede venir de una vuelta distinta)",
        piloto: r.driver, equipo: r.team,
        mejor_vuelta_s: r.best, mejor_vuelta_texto: lapTime(r.best),
        mejor_s1_s: r.s1, mejor_s2_s: r.s2, mejor_s3_s: r.s3,
        max_i1_kmh: r.speedI1, max_i2_kmh: r.speedI2,
        max_meta_kmh: r.speedFL, max_trap_kmh: r.speedST,
      }))),
    exportRows: () => exportRowsFor(),
  });

  card.setControls([
    segmented({
      label: "Modo",
      options: [
        { value: "fastestLap", label: "Vuelta rápida", title: "Todos los valores de una fila provienen de la MISMA vuelta" },
        { value: "sessionBest", label: "Mejores de sesión", title: "Cada valor es el mejor del piloto, aunque venga de vueltas distintas" },
      ],
      value: mode,
      onChange: (v) => { mode = v; card.refresh(headFor(), rowsFor()); applyNote(); },
    }),
  ]);
  applyNote();
  return card.node;

  function applyNote() {
    card.setNote(mode === "fastestLap"
      ? "Instantánea de la vuelta rápida: cada fila procede de una sola vuelta, así que sectores y velocidades son internamente coherentes."
      : "Mejores valores de la sesión — cada columna puede proceder de una vuelta distinta. No los combines para reconstruir una vuelta real.");
  }

  function headFor() {
    return (mode === "fastestLap"
      ? ["Piloto", "Vuelta", "Tiempo", "Δ", "S1", "S2", "S3", "I1", "I2", "Meta", "Trap", "Comp.", "Vida"]
      : ["Piloto", "Mejor vuelta", "Mejor S1", "Mejor S2", "Mejor S3", "Máx I1", "Máx I2", "Máx meta", "Máx trap"]
    ).map((label, i) => ({ label, sticky: i === 0, align: i === 0 ? "left" : "right" }));
  }

  function rowsFor() {
    if (mode === "fastestLap") {
      return data.timing.fastestLap.map((r, i) => [
        driverCell(r.driver, { color: r.color, team: r.team }),
        r.lap == null ? el("td.none", {}, DASH) : String(r.lap),
        el("td", { class: i === 0 ? "best" : "" }, lapTime(r.seconds)),
        el("td", {}, i === 0 ? "—" : delta(r.gap)),
        num(r.s1, 3), num(r.s2, 3), num(r.s3, 3),
        speedCell(r.speedI1), speedCell(r.speedI2), speedCell(r.speedFL), speedCell(r.speedST),
        el("td", {}, compoundPill(r.compound)),
        isNum(r.tyreAge) ? String(Math.round(r.tyreAge)) : el("td.none", {}, DASH),
      ]);
    }
    const rows = data.timing.sessionBest;
    const best = {
      s1: minOf(rows, "s1"), s2: minOf(rows, "s2"), s3: minOf(rows, "s3"),
      speedI1: maxOf(rows, "speedI1"), speedI2: maxOf(rows, "speedI2"),
      speedFL: maxOf(rows, "speedFL"), speedST: maxOf(rows, "speedST"),
    };
    return rows.map((r, i) => [
      driverCell(r.driver, { color: r.color, team: r.team }),
      el("td", { class: i === 0 ? "best" : "" }, lapTime(r.best)),
      numCell2(r.s1, best.s1, 3), numCell2(r.s2, best.s2, 3), numCell2(r.s3, best.s3, 3),
      numCell2(r.speedI1, best.speedI1, 0), numCell2(r.speedI2, best.speedI2, 0),
      numCell2(r.speedFL, best.speedFL, 0), numCell2(r.speedST, best.speedST, 0),
    ]);
  }

  function exportRowsFor() {
    if (mode === "fastestLap") {
      return data.timing.fastestLap.map((r, i) => ({
        accent: r.color,
        cells: [
          { text: r.driver, bold: true },
          { text: r.lap == null ? DASH : `V${r.lap}` },
          { text: lapTime(r.seconds), bold: i === 0, color: i === 0 ? "#e10600" : null },
          { text: i === 0 ? "—" : delta(r.gap) },
          { text: num(r.s1, 3) }, { text: num(r.s2, 3) }, { text: num(r.s3, 3) },
          { text: num(r.speedI1, 0) }, { text: num(r.speedI2, 0) },
          { text: num(r.speedFL, 0) }, { text: num(r.speedST, 0) },
          { text: compoundShort(r.compound) || DASH, pill: r.compound ? compoundColor(r.compound) : null },
          { text: isNum(r.tyreAge) ? String(Math.round(r.tyreAge)) : DASH },
        ],
      }));
    }
    return data.timing.sessionBest.map((r, i) => ({
      accent: r.color,
      cells: [
        { text: r.driver, bold: true },
        { text: lapTime(r.best), bold: i === 0, color: i === 0 ? "#e10600" : null },
        { text: num(r.s1, 3) }, { text: num(r.s2, 3) }, { text: num(r.s3, 3) },
        { text: num(r.speedI1, 0) }, { text: num(r.speedI2, 0) },
        { text: num(r.speedFL, 0) }, { text: num(r.speedST, 0) },
      ],
    }));
  }
}

const minOf = (rows, key) => Math.min(...rows.map((r) => (isNum(r[key]) ? r[key] : Infinity)));
const maxOf = (rows, key) => Math.max(...rows.map((r) => (isNum(r[key]) ? r[key] : -Infinity)));

function speedCell(value) {
  return isNum(value) ? el("td", {}, String(Math.round(value))) : el("td.none", {}, DASH);
}

function numCell2(value, best, digits) {
  if (!isNum(value)) return el("td.none", {}, DASH);
  return el("td", { class: value === best ? "best" : "" }, num(value, digits));
}

/* ========================================================================== */
/* Speed distribution                                                          */
/* ========================================================================== */
function speedConsistencyCard(data, trackChart) {
  const channels = orderedChannels(data);
  const ui = { channel: data.defaultChannel || channels[0]?.[0], view: "drivers", samples: false };

  const card = chartCard({
    id: "speed-consistency",
    title: "Consistencia de velocidad",
    filename: "consistencia-velocidad",
    methodology: {
      ...data.methodology,
      calculation: "Por piloto (o equipo, agrupando las lecturas de ambos coches) se leen la mediana, el máximo y el 50 % central de las lecturas del punto de medición elegido: el tramo entre el percentil 25 y el percentil 75. El listado se ordena por mediana, que es lo que distingue un coche rápido en recta de un coche con una sola lectura alta.",
    },
    context: () => exportContext(),
    csv: () => (ui.samples
      ? (data.channels[ui.channel]?.drivers || []).flatMap((d) => d.samples.map((sample) => ({
        piloto: d.driver, equipo: d.team, punto_medicion: channelLabel(data, ui.channel),
        vuelta: sample.lap, velocidad_kmh: sample.speed, compuesto: sample.compound || "",
      })))
      : summaryRows().map((row) => ({
        grupo: row.label, equipo: row.team || "", punto_medicion: channelLabel(data, ui.channel),
        mediana_kmh: row.median, delta_vs_mejor_mediana_kmh: row.delta,
        maxima_kmh: row.best, percentil25_kmh: row.p25, percentil75_kmh: row.p75,
        variacion_central_kmh: row.spread, lecturas: row.n,
      }))),
  });

  const box = el("div.chart");
  const legendBox = el("div");
  card.setBody(box, legendBox);
  const chart = trackChart(createChart(box, spec()));
  card.setChart(chart, spec);

  card.setControls([
    segmented({
      label: "Punto de medición",
      options: channels.map(([key, ch]) => ({ value: key, label: CHANNEL_SHORT[key] || ch.label, title: ch.description })),
      value: ui.channel,
      onChange: (v) => { ui.channel = v; chart.update(spec()); },
    }),
    segmented({
      label: "Vista",
      options: [{ value: "drivers", label: "Pilotos" }, { value: "teams", label: "Equipos" }],
      value: ui.view,
      onChange: (v) => { ui.view = v; chart.update(spec()); },
    }),
    segmented({
      label: "Lecturas individuales",
      options: [
        { value: "off", label: "Ocultar" },
        { value: "on", label: "Mostrar", title: "Cada lectura de la sesión como un punto" },
      ],
      value: "off",
      onChange: (v) => { ui.samples = v === "on"; chart.update(spec()); },
    }),
  ]);
  return card;

  function summaryRows() {
    const ch = data.channels[ui.channel];
    if (!ch?.available) return [];
    const source = ui.view === "teams" ? ch.teams : ch.drivers;
    const rows = source.map((r) => ({
      id: r.driver || r.team,
      label: r.driver || r.team,
      team: r.team,
      color: r.color,
      styleIndex: r.styleIndex,
      teamMates: r.drivers ? r.drivers.join(" / ") : null,
      median: r.stats.median,
      best: r.stats.max,
      p25: r.stats.q1,
      p75: r.stats.q3,
      spread: +(r.stats.q3 - r.stats.q1).toFixed(1),
      n: r.stats.n,
      points: (r.samples || []).filter((sample) => isNum(sample.speed)).map((sample) => ({
        value: sample.speed, color: sample.compoundColor, payload: sample,
      })),
    // Fastest first: on a speed axis "best" is the largest number.
    })).sort((a, b) => b.median - a.median);
    if (rows.length) {
      const bestMedian = Math.max(...rows.map((r) => r.median));
      for (const row of rows) row.delta = +(row.median - bestMedian).toFixed(1);
    }
    return rows;
  }

  function spec() {
    const ch = data.channels[ui.channel];
    if (!ch?.available) {
      return { height: () => 180, draw(g) { g.frame(); g.text("Sin lecturas en este punto de medición", g.width / 2, g.height / 2, { align: "center", color: g.t.text3 }); } };
    }
    const rows = summaryRows();
    card.setMeta([ch.label, `${rows.reduce((a, r) => a + r.n, 0)} lecturas`,
      ui.view === "teams" ? "lecturas de ambos coches agrupadas" : null]);
    card.setNote(ui.channel === "ST"
      ? "SpeedST es la lectura del punto de medición del circuito. No es lo mismo que la punta máxima de telemetría, que se mide en otro sitio de la vuelta."
      : "Ordenado por mediana: una única lectura alta sube el máximo, no la mediana.");
    mount(legendBox, spreadLegend({ bestLabel: "máximo", spreadLabel: "50 % central de las lecturas" }));

    return spreadSpec({
      rows: rows.map((r) => ({
        ...r,
        sublabel: r.teamMates ? `${r.teamMates} · ${r.n}` : `${r.n} lecturas`,
        value: `${Math.round(r.median)}`,
      })),
      showPoints: ui.samples,
      valueLabel: `${ch.label} (km/h)`,
      format: (v) => String(Math.round(v)),
      deltaFormat: (v) => (v === 0 ? DASH : `${v > 0 ? "+" : "−"}${Math.abs(v).toFixed(1)}`),
      tooltip: (payload) => (payload.kind === "lap"
        ? tipHtml(payload.row.label, payload.row.color, [
          ["Vuelta", payload.point.payload.lap ?? DASH],
          ["Velocidad", `${Math.round(payload.point.value)} km/h`],
          ["Compuesto", payload.point.payload.compound ? compoundLabel(payload.point.payload.compound) : DASH],
        ])
        : tipHtml(payload.row.label, payload.row.color, [
          ["Mediana", `${Math.round(payload.row.median)} km/h`],
          ["Δ vs mejor mediana", payload.row.delta === 0 ? "referencia" : `${payload.row.delta.toFixed(1)} km/h`],
          ["Máxima", `${Math.round(payload.row.best)} km/h`],
          ["50 % central", `${Math.round(payload.row.p25)} – ${Math.round(payload.row.p75)} km/h`],
          ["Variación central", `${num(payload.row.spread, 1)} km/h`],
          ["Lecturas", payload.row.n],
        ], payload.row.teamMates || payload.row.team)),
    });
  }
}

/* Measurement points, in the order the lap meets them, with the short labels
   the controls use: Meta · I1 · I2 · Speed trap. */
const CHANNEL_SHORT = { FL: "Meta", I1: "I1", I2: "I2", ST: "Speed trap" };
const CHANNEL_ORDER = ["FL", "I1", "I2", "ST"];

function orderedChannels(data) {
  return CHANNEL_ORDER
    .filter((key) => data.channels[key]?.available)
    .map((key) => [key, data.channels[key]]);
}

function channelLabel(data, key) {
  return data.channels[key]?.label || key;
}

/* ========================================================================== */
/* Speed ranking — the quick read                                              */
/* ========================================================================== */
function speedRankingCard(data, trackChart) {
  const channels = orderedChannels(data);
  const ui = { channel: data.defaultChannel || channels[0]?.[0], stat: "max" };

  const card = chartCard({
    id: "speed-ranking",
    title: "Ranking de velocidad",
    filename: "ranking-velocidad",
    methodology: data.methodology,
    context: () => exportContext(),
    csv: () => rows().map((r) => ({
      piloto: r.label, equipo: r.team,
      punto_medicion: channelLabel(data, ui.channel),
      estadistico: ui.stat === "max" ? "maxima" : "mediana",
      velocidad_kmh: r.value,
      delta_vs_mejor_kmh: r.delta,
      maxima_kmh: r.stats.max, mediana_kmh: r.stats.median, lecturas: r.stats.n,
    })),
  });

  const box = el("div.chart");
  card.setBody(box);
  const chart = trackChart(createChart(box, spec()));
  card.setChart(chart, spec);

  card.setControls([
    segmented({
      label: "Punto de medición",
      options: channels.map(([key, ch]) => ({ value: key, label: CHANNEL_SHORT[key] || ch.label, title: ch.description })),
      value: ui.channel,
      onChange: (v) => { ui.channel = v; chart.update(spec()); },
    }),
    segmented({
      label: "Estadístico",
      options: [
        { value: "max", label: "Máxima", title: "La lectura más alta de la sesión" },
        { value: "median", label: "Mediana", title: "El valor típico, menos sensible a una única lectura" },
      ],
      value: ui.stat,
      onChange: (v) => { ui.stat = v; chart.update(spec()); },
    }),
  ]);
  return card;

  function rows() {
    const ch = data.channels[ui.channel];
    if (!ch?.available) return [];
    const list = ch.drivers.map((d) => ({
      id: d.driver, label: d.driver, team: d.team, color: d.color, styleIndex: d.styleIndex,
      value: d.stats[ui.stat], stats: d.stats,
    })).filter((r) => isNum(r.value)).sort((a, b) => b.value - a.value);
    const top = list[0]?.value;
    for (const r of list) r.delta = isNum(top) ? r.value - top : null;
    return list;
  }

  function spec() {
    const list = rows();
    const ch = data.channels[ui.channel];
    card.setMeta([ch?.label, ui.stat === "max" ? "lectura máxima" : "lectura mediana", `${list.length} pilotos`]);
    if (!list.length) {
      return { height: () => 160, draw(g) { g.frame(); g.text("Sin lecturas", g.width / 2, g.height / 2, { align: "center", color: g.t.text3 }); } };
    }
    return rankingSpec({
      rows: list,
      axisLabel: `${ch.label} (km/h)`,
      format: (v) => String(Math.round(v)),
      deltaFormat: (v) => (v === 0 ? "—" : `${Math.round(v)} km/h`),
      tooltip: (row) => tipHtml(row.label, row.color, [
        ["Máxima", `${Math.round(row.stats.max)} km/h`],
        ["Mediana", `${Math.round(row.stats.median)} km/h`],
        ["Muestras", row.stats.n],
      ], row.team),
    });
  }
}

/* ========================================================================== */
/* Full throttle (telemetry)                                                   */
/* ========================================================================== */
async function loadThrottle(slot, trackChart) {
  const holder = el("section.card",
    el("header.card-head", el("div.head-text",
      el("h3", {}, "Acelerador a fondo"),
      el("div.meta", el("span", {}, "cargando telemetría…")))),
    el("div.card-body", el("div.skeleton", { style: { height: "180px" } })));
  mount(slot, holder);

  let mode = "fastest";
  let data;
  try {
    data = await api.throttle(state.base, mode);
  } catch (error) {
    mount(slot, el("section.card",
      el("header.card-head", el("div.head-text", el("h3", {}, "Acelerador a fondo"))),
      el("div.card-body", emptyState("No disponible", error.message))));
    return;
  }

  const card = chartCard({
    id: "full-throttle",
    title: "Acelerador a fondo",
    filename: "acelerador-fondo",
    methodology: data.methodology,
    context: () => exportContext(),
    csv: () => data.rows.map((r) => ({
      piloto: r.driver, equipo: r.team, aFondo: r.full, parcial: r.partial,
      levantada: r.lift, freno: r.brake, vuelta: r.lap, tiempo: r.lapTime,
      compuesto: r.compound || "", puntaTelemetria: r.telemetryMax,
    })),
  });

  const box = el("div.chart");
  card.setBody(box, legend([{ color: "#46d5c8", label: "% del tiempo de vuelta con acelerador ≥ 99 %" }]));
  const chart = trackChart(createChart(box, spec()));
  card.setChart(chart, spec);
  card.setControls([
    segmented({
      label: "Vuelta usada",
      options: [
        { value: "fastest", label: "Vuelta rápida limpia" },
        { value: "median", label: "Vuelta mediana" },
      ],
      value: mode,
      onChange: async (v) => {
        mode = v;
        card.setMeta(["actualizando…"]);
        try {
          data = await api.throttle(state.base, mode);
          chart.update(spec());
        } catch (error) {
          card.setBody(emptyState("No disponible", error.message));
        }
      },
    }),
  ]);
  mount(slot, card.node);

  function spec() {
    card.setMeta([
      mode === "fastest" ? "vuelta rápida limpia de cada piloto" : "vuelta más cercana a su mediana",
      `${data.rows.length} pilotos`,
      "umbral ≥ 99 %",
    ]);
    card.setNote("Ponderado por el tiempo real entre muestras de telemetría, no por número de muestras.");
    return rankingSpec({
      rows: data.rows.map((r) => ({
        id: r.driver, label: r.driver, team: r.team, color: r.color, styleIndex: r.styleIndex,
        value: r.full, payload: r,
      })),
      zeroBased: true,
      axisLabel: "% del tiempo de vuelta a fondo",
      format: (v) => `${v.toFixed(1)} %`,
      tooltip: (row) => {
        const r = row.payload;
        return tipHtml(r.driver, r.color, [
          ["A fondo", pct(r.full)],
          ["Parcial", pct(r.partial)],
          ["Levantada", pct(r.lift)],
          ["Freno", pct(r.brake)],
          ["Vuelta", `${r.lap} · ${r.lapTime}`],
          ["Compuesto", r.compound ? compoundLabel(r.compound) : DASH],
          ["Punta telemetría", isNum(r.telemetryMax) ? `${Math.round(r.telemetryMax)} km/h` : DASH],
        ], r.team);
      },
    });
  }
}

/* ========================================================================== */
/* Speed profile — two real speeds, plotted against each other                 */
/* ========================================================================== */
async function loadSpeedProfile(slot, trackChart) {
  let data;
  try {
    data = await api.speedProfile(state.base);
  } catch {
    mount(slot, el("div"));                  // no speed trap, or too few teams
    return;
  }
  if (!data.rows?.length) { mount(slot, el("div")); return; }
  mount(slot, speedProfileCard(data, trackChart).node);
}

function speedProfileCard(data, trackChart) {
  // Real km/h is the default. The normalised view is still available, but it
  // is an Expert reading: a percentage against the grid median tells you the
  // ranking and nothing about the car.
  const hasReal = isNum(data.grid?.avgLapSpeed);
  const ui = { scale: hasReal ? "real" : "normalised" };

  const card = chartCard({
    id: "speed-profile",
    title: "Perfil de velocidad",
    filename: "perfil-velocidad",
    methodology: data.methodology,
    context: () => exportContext(),
    csv: () => data.rows.map((r) => ({
      equipo: r.team, pilotos: r.drivers.join(" "),
      velocidad_media_vuelta_kmh: r.avgLapSpeed,
      speed_trap_mediana_kmh: r.speedTrapMedian,
      speed_trap_maxima_kmh: r.speedTrapMax,
      speed_trap_p95_kmh: r.speedTrapP95,
      mediana_vuelta_s: r.lapSeconds,
      delta_velocidad_media_pct: r.avgSpeedDelta,
      delta_speed_trap_kmh: r.straightDelta,
      vueltas: r.n,
    })),
  });

  const box = el("div.chart.tall");
  card.setBody(box,
    el("div.card-note", { style: { border: 0, padding: "12px 0 0" } }, data.disclaimer));
  const chart = trackChart(createChart(box, spec()));
  card.setChart(chart, spec);

  if (hasReal) {
    card.setControls([
      segmented({
        label: "Escala",
        options: [
          { value: "real", label: "Valores reales", title: "km/h medidos" },
          { value: "normalised", label: "Normalizado a mediana", title: "Expert: diferencia respecto a la mediana de la parrilla" },
        ],
        value: ui.scale,
        onChange: (v) => { ui.scale = v; chart.update(spec()); },
      }),
    ]);
  }
  return card;

  function spec() {
    const real = ui.scale === "real";
    card.setMeta([
      `${data.rows.length} equipos`,
      real ? "km/h reales" : "diferencia respecto a la mediana de la parrilla",
      data.lapDistance ? `vuelta de ${Math.round(data.lapDistance)} m` : null,
    ]);
    card.setNote(real
      ? `Las líneas centrales son la mediana de la parrilla: ${Math.round(data.grid.avgLapSpeed)} km/h de media de vuelta y ${Math.round(data.grid.speedTrapMedian)} km/h de speed trap.`
      : "Vista Expert: cada eje es la diferencia respecto a la mediana de la parrilla, no una velocidad.");

    return scatterSpec({
      points: data.rows.map((r) => ({
        id: r.team, label: shortTeam(r.team), color: r.color,
        x: real ? r.avgLapSpeed : r.avgSpeedDelta,
        y: real ? r.speedTrapMedian : r.straightDelta,
        payload: r,
      })),
      xLabel: real ? data.axisLabels.x : data.axisLabels.xNormalised,
      yLabel: real ? data.axisLabels.y : data.axisLabels.yNormalised,
      xFormat: real ? (v) => String(Math.round(v)) : (v) => `${v > 0 ? "+" : ""}${v.toFixed(1)}`,
      yFormat: real ? (v) => String(Math.round(v)) : (v) => `${v > 0 ? "+" : ""}${v.toFixed(0)}`,
      // The two arrows answer "which way is better" before anyone reads a
      // number; the corner captions say what each quadrant means, in the words
      // a reader would use out loud.
      axisArrows: {
        y: "Mayor velocidad en recta",
        x: "Mayor velocidad media de vuelta",
      },
      quadrants: {
        x: real ? data.grid.avgLapSpeed : 0,
        y: real ? data.grid.speedTrapMedian : 0,
        corners: {
          topRight: "Rápido en vuelta + rápido en recta",
          bottomRight: "Rápido en vuelta + menor velocidad en recta",
          topLeft: "Menor ritmo + rápido en recta",
          bottomLeft: "Menor rendimiento en ambas métricas",
        },
      },
      tooltip: (point) => {
        const r = point.payload;
        return tipHtml(r.team, r.color, [
          ["Velocidad media", isNum(r.avgLapSpeed) ? `${num(r.avgLapSpeed, 1)} km/h` : DASH],
          ["Speed Trap mediana", `${num(r.speedTrapMedian, 1)} km/h`],
          ["Speed Trap máxima", `${num(r.speedTrapMax, 1)} km/h`],
          ["Mediana de vuelta", lapTime(r.lapSeconds)],
          ["n", `${r.n} vueltas`],
        ], `Indicador comparativo · ${r.drivers.join(" / ")}`);
      },
    });
  }
}

function shortTeam(name) {
  return String(name || "")
    .replace(/ F1 Team$/i, "").replace(/^Scuderia /i, "")
    .replace(/ Racing$/i, "").replace(/ Aramco.*$/i, "")
    .slice(0, 14);
}
