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
import { tableCard, driverCell } from "../ui/table.js";
import { segmented, legend } from "../ui/controls.js";
import { createChart } from "../charts/engine.js";
import { distributionSpec } from "../charts/distribution.js";
import { rankingSpec } from "../charts/ranking.js";
import { scatterSpec } from "../charts/scatter.js";
import { tipHtml, compoundPill } from "./pace.js";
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
  root.append(sectorDistributionCard(data, trackChart).node);
  root.append(timingTableCard(data));

  if (speed) {
    root.append(el("div.section-head", el("div", el("h2", {}, "Velocidad")), el("div.rule")));
    root.append(speedDistributionCard(speed, trackChart).node);
    root.append(speedRankingCard(speed, trackChart).node);
    const throttleSlot = el("div");
    root.append(throttleSlot);
    loadThrottle(throttleSlot, trackChart);
    if (speed.aeroProxy) root.append(aeroProxyCard(speed.aeroProxy, trackChart).node);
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
    csv: () => data.rows.map((r) => ({
      piloto: r.driver, equipo: r.team,
      s1: r.s1, s1Delta: r.s1Delta, s1Vuelta: r.s1Lap,
      s2: r.s2, s2Delta: r.s2Delta, s2Vuelta: r.s2Lap,
      s3: r.s3, s3Delta: r.s3Delta, s3Vuelta: r.s3Lap,
      vueltaIdeal: r.ideal, vueltaRapida: r.fastest, potencial: r.potential,
      sectoresMismaVuelta: r.sameLap,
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
/* Sector distribution                                                         */
/* ========================================================================== */
function sectorDistributionCard(data, trackChart) {
  let sector = "1";
  const card = chartCard({
    id: "sector-distribution",
    title: "Distribución por sector",
    filename: "distribucion-sectores",
    methodology: data.methodology,
    context: () => exportContext(),
    csv: () => (data.distributions[sector] || []).flatMap((row) => row.samples.map((s) => ({
      piloto: row.driver, equipo: row.team, sector: `S${sector}`,
      vuelta: s.lap, tiempo: s.seconds, compuesto: s.compound || "", vidaNeumatico: s.tyreAge ?? "",
    }))),
  });

  const box = el("div.chart");
  card.setBody(box, legend([
    { color: compoundColor("SOFT"), label: "Blando", round: true },
    { color: compoundColor("MEDIUM"), label: "Medio", round: true },
    { color: compoundColor("HARD"), label: "Duro", round: true },
    { color: "#eef0f3", label: "◆ mediana", round: true },
  ]));
  const chart = trackChart(createChart(box, spec()));
  card.setChart(chart, spec);

  card.setControls([
    segmented({
      label: "Sector",
      options: [{ value: "1", label: "S1" }, { value: "2", label: "S2" }, { value: "3", label: "S3" }],
      value: sector,
      onChange: (v) => { sector = v; chart.update(spec()); },
    }),
  ]);
  return card;

  function spec() {
    const rows = data.distributions[sector] || [];
    const best = data.bestSector[sector];
    card.setMeta([`Sector ${sector}`, `${rows.reduce((a, r) => a + r.stats.n, 0)} sectores válidos`,
      best != null ? `mejor ${num(best, 3)} s` : null]);
    if (!rows.length) {
      return { height: () => 180, draw(g) { g.frame(); g.text("Sin datos de este sector", g.width / 2, g.height / 2, { align: "center", color: g.t.text3 }); } };
    }
    return distributionSpec({
      rows: rows.map((r) => ({
        id: r.driver, label: r.driver, color: r.color, styleIndex: r.styleIndex, team: r.team,
        sublabel: `n=${r.stats.n}`,
        stats: r.stats,
        kde: r.kde,
        points: r.samples.filter((s) => isNum(s.seconds)).map((s) => ({
          value: s.seconds, color: s.compoundColor, payload: s,
        })),
        value: num(r.stats.median, 3),
      })),
      valueLabel: `Tiempo del sector ${sector} (s)`,
      format: (v) => num(v, 2),
      reference: best != null ? { value: best, label: "mejor" } : null,
      tooltip: (payload) => (payload.kind === "lap"
        ? tipHtml(payload.row.label, payload.row.color, [
          ["Vuelta", payload.point.payload.lap ?? DASH],
          [`Sector ${sector}`, `${num(payload.point.value, 3)} s`],
          ["Δ al mejor", best != null ? delta(payload.point.value - best) : DASH],
          ["Compuesto", payload.point.payload.compound ? compoundLabel(payload.point.payload.compound) : DASH],
        ])
        : tipHtml(payload.row.label, payload.row.color, [
          ["Mejor", `${num(payload.row.stats.min, 3)} s`],
          ["Mediana", `${num(payload.row.stats.median, 3)} s`],
          ["Q1–Q3", `${num(payload.row.stats.q3 - payload.row.stats.q1, 3)} s`],
          ["Muestras", payload.row.stats.n],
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
    csv: () => (mode === "fastestLap"
      ? data.timing.fastestLap.map((r) => ({
        piloto: r.driver, equipo: r.team, vuelta: r.lap, tiempo: r.seconds, gap: r.gap,
        s1: r.s1, s2: r.s2, s3: r.s3,
        speedI1: r.speedI1, speedI2: r.speedI2, speedFL: r.speedFL, speedST: r.speedST,
        compuesto: r.compound, vidaNeumatico: r.tyreAge,
      }))
      : data.timing.sessionBest.map((r) => ({
        piloto: r.driver, equipo: r.team, mejorVuelta: r.best,
        mejorS1: r.s1, mejorS2: r.s2, mejorS3: r.s3,
        maxI1: r.speedI1, maxI2: r.speedI2, maxMeta: r.speedFL, maxTrap: r.speedST,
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
function speedDistributionCard(data, trackChart) {
  const channels = Object.entries(data.channels).filter(([, c]) => c.available);
  const ui = { channel: data.defaultChannel || channels[0]?.[0], view: "drivers" };

  const card = chartCard({
    id: "speed-distribution",
    title: "Distribución de velocidad",
    filename: "distribucion-velocidad",
    methodology: data.methodology,
    context: () => exportContext(),
    csv: () => {
      const ch = data.channels[ui.channel];
      return (ch?.drivers || []).flatMap((d) => d.samples.map((s) => ({
        piloto: d.driver, equipo: d.team, canal: ui.channel,
        vuelta: s.lap, velocidad: s.speed, compuesto: s.compound || "",
      })));
    },
  });

  const box = el("div.chart");
  card.setBody(box, legend([
    { color: "#eef0f3", label: "◆ mediana", round: true },
    { color: "#98a1ad", label: "barra = Q1–Q3" },
  ]));
  const chart = trackChart(createChart(box, spec()));
  card.setChart(chart, spec);

  card.setControls([
    segmented({
      label: "Punto de medición",
      options: channels.map(([key, ch]) => ({ value: key, label: ch.label, title: ch.description })),
      value: ui.channel,
      onChange: (v) => { ui.channel = v; chart.update(spec()); },
    }),
    segmented({
      label: "Vista",
      options: [{ value: "drivers", label: "Pilotos" }, { value: "teams", label: "Equipos" }],
      value: ui.view,
      onChange: (v) => { ui.view = v; chart.update(spec()); },
    }),
  ]);
  return card;

  function spec() {
    const ch = data.channels[ui.channel];
    if (!ch?.available) {
      return { height: () => 180, draw(g) { g.frame(); g.text("Sin lecturas en este punto de medición", g.width / 2, g.height / 2, { align: "center", color: g.t.text3 }); } };
    }
    const source = ui.view === "teams" ? ch.teams : ch.drivers;
    card.setMeta([ch.label, `${source.reduce((a, r) => a + r.stats.n, 0)} lecturas`,
      ui.view === "teams" ? "vueltas de ambos coches agrupadas" : null]);
    card.setNote(ui.channel === "ST"
      ? "SpeedST es la lectura del punto de medición del circuito. No es lo mismo que la punta máxima de telemetría, que se mide en otro sitio de la vuelta."
      : null);

    return distributionSpec({
      rows: source.map((r) => ({
        id: r.driver || r.team,
        label: r.driver || r.team,
        sublabel: r.drivers ? `${r.drivers.join(" / ")} · n=${r.stats.n}` : `n=${r.stats.n}`,
        color: r.color, styleIndex: r.styleIndex, team: r.team,
        stats: r.stats,
        kde: r.kde,
        points: (r.samples || []).filter((s) => isNum(s.speed)).map((s) => ({
          value: s.speed, color: s.compoundColor, payload: s,
        })),
        value: `${Math.round(r.stats.max)}`,
      })),
      valueLabel: `${ch.label} (km/h)`,
      format: (v) => String(Math.round(v)),
      tooltip: (payload) => (payload.kind === "lap"
        ? tipHtml(payload.row.label, payload.row.color, [
          ["Vuelta", payload.point.payload.lap ?? DASH],
          ["Velocidad", `${Math.round(payload.point.value)} km/h`],
          ["Compuesto", payload.point.payload.compound ? compoundLabel(payload.point.payload.compound) : DASH],
        ])
        : tipHtml(payload.row.label, payload.row.color, [
          ["Máxima", `${Math.round(payload.row.stats.max)} km/h`],
          ["Mediana", `${Math.round(payload.row.stats.median)} km/h`],
          ["Q1–Q3", `${num(payload.row.stats.q3 - payload.row.stats.q1, 1)} km/h`],
          ["P95", payload.row.stats.p95 != null ? `${Math.round(payload.row.stats.p95)} km/h` : DASH],
          ["Muestras", payload.row.stats.n],
        ], payload.row.sublabel)),
    });
  }
}

/* ========================================================================== */
/* Speed ranking — the quick read                                              */
/* ========================================================================== */
function speedRankingCard(data, trackChart) {
  const channels = Object.entries(data.channels).filter(([, c]) => c.available);
  const ui = { channel: data.defaultChannel || channels[0]?.[0], stat: "max" };

  const card = chartCard({
    id: "speed-ranking",
    title: "Ranking de velocidad",
    filename: "ranking-velocidad",
    methodology: data.methodology,
    context: () => exportContext(),
    csv: () => rows().map((r) => ({ piloto: r.label, equipo: r.team, valor: r.value, delta: r.delta })),
  });

  const box = el("div.chart");
  card.setBody(box);
  const chart = trackChart(createChart(box, spec()));
  card.setChart(chart, spec);

  card.setControls([
    segmented({
      label: "Punto",
      options: channels.map(([key, ch]) => ({ value: key, label: ch.label })),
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
/* Aero / speed performance proxy                                              */
/* ========================================================================== */
function aeroProxyCard(proxy, trackChart) {
  const card = chartCard({
    id: "aero-proxy",
    title: "Perfil de velocidad — indicador comparativo",
    filename: "perfil-velocidad",
    methodology: proxy.methodology,
    context: () => exportContext(),
    csv: () => proxy.rows.map((r) => ({
      equipo: r.team, pilotos: r.drivers.join(" "), medianaVuelta: r.lapSeconds,
      rectaP95: r.straightLine, rectaMax: r.straightLineMax,
      deltaVelocidadMedia: r.avgSpeedDelta, deltaRecta: r.straightDelta, muestras: r.n,
    })),
  });

  const box = el("div.chart");
  card.setBody(box,
    el("div.card-note", { style: { border: 0, padding: "12px 0 0" } }, proxy.disclaimer));
  const chart = trackChart(createChart(box, spec()));
  card.setChart(chart, spec);
  card.setMeta([`${proxy.rows.length} equipos`, "normalizado a la mediana de la parrilla"]);
  return card;

  function spec() {
    return scatterSpec({
      points: proxy.rows.map((r) => ({
        id: r.team, label: shortTeam(r.team), color: r.color,
        x: r.avgSpeedDelta, y: r.straightDelta, payload: r,
      })),
      xLabel: proxy.axisLabels.x,
      yLabel: proxy.axisLabels.y,
      xFormat: (v) => `${v > 0 ? "+" : ""}${v.toFixed(1)}`,
      yFormat: (v) => `${v > 0 ? "+" : ""}${v.toFixed(0)}`,
      quadrants: {
        x: 0, y: 0,
        labels: {
          xPos: proxy.quadrants.xPositive,
          xNeg: proxy.quadrants.xNegative,
          yPos: proxy.quadrants.yPositive,
          yNeg: proxy.quadrants.yNegative,
        },
      },
      tooltip: (point) => {
        const r = point.payload;
        return tipHtml(r.team, r.color, [
          ["Δ velocidad media", `${r.avgSpeedDelta > 0 ? "+" : ""}${num(r.avgSpeedDelta, 2)} %`],
          ["Δ velocidad recta", `${r.straightDelta > 0 ? "+" : ""}${num(r.straightDelta, 1)} km/h`],
          ["Mediana de vuelta", lapTime(r.lapSeconds)],
          ["Recta P95", `${Math.round(r.straightLine)} km/h`],
          ["Recta máx", `${Math.round(r.straightLineMax)} km/h`],
          ["Muestras", r.n],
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
