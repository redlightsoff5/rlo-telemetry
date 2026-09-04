/* ==========================================================================
   NEUMÁTICOS / ESTRATEGIA
   --------------------------------------------------------------------------
   Sub-sections rather than one long scroll: the tyre plan, the real running
   stints, how pace decays with tyre age, what every stop actually cost, and a
   lab for asking what a different plan would have been worth.

   The lab only ever publishes a DIFFERENCE. Its model is fitted on lap times
   demeaned per driver, so an absolute total would be meaningless.
   ========================================================================== */

import { el, mount } from "../dom.js";
import { api } from "../api.js";
import { state, exportContext } from "../state.js";
import { withState, emptyState } from "../ui/states.js";
import { chartCard } from "../ui/card.js";
import { segmented, driverSelector, legend } from "../ui/controls.js";
import { createChart } from "../charts/engine.js";
import { stintTimelineSpec } from "../charts/stintTimeline.js";
import { stintTraceSpec } from "../charts/stintTrace.js";
import { spreadSpec } from "../charts/spread.js";
import { linesSpec } from "../charts/lines.js";
import { rankingSpec } from "../charts/ranking.js";
import { dataTable, driverCell, textCell } from "../ui/table.js";
import { stats as computeStats } from "../stats.js";
import { observedPlan, validatePlan } from "../strategy/rules.js";
import { tipHtml } from "./pace.js";
import {
  DASH, lapTime, delta, num, isNum,
  compoundColor, compoundLabel, compoundShort, COMPOUND_ORDER,
} from "../format.js";

export async function renderTyres(target, ctx) {
  return renderSection(target, ctx, false);
}

export async function renderStrategy(target, ctx) {
  return renderSection(target, ctx, true);
}

async function renderSection(target, { trackChart }, isRace) {
  return withState(target, async () => {
    const [stints, degradation, longruns, pits, sim] = await Promise.all([
      api.stints(state.base),
      api.degradationV2(state.base).catch(() => null),
      api.longruns(state.base).catch(() => null),
      isRace ? api.pitAnalysis(state.base).catch(() => null) : Promise.resolve(null),
      isRace ? api.stratsim(state.base).catch(() => null) : Promise.resolve(null),
    ]);

    const root = el("div");
    root.append(el("div.section-head",
      el("div",
        el("h2", {}, isRace ? "Estrategia" : "Neumáticos"),
        el("p.lede", {}, isRace
          ? "Plan de neumáticos, tandas reales, degradación, coste de cada parada y qué habría pasado con otro plan."
          : "Qué compuesto llevaba cada coche, cómo rodó cada tanda y cómo se degradó el rendimiento.")),
      el("div.rule")));

    const tabs = [
      { id: "plan", label: "Estrategia", build: () => strategyCard(stints, trackChart).node },
      longruns && longruns.stints && longruns.stints.length
        ? { id: "stints", label: "Tandas", build: () => stintsCard(longruns, trackChart) }
        : null,
      degradation
        ? { id: "deg", label: "Degradación", build: () => degradationCard(degradation, trackChart).node }
        : null,
      pits ? { id: "pits", label: "Paradas", build: () => pitAnalysisBlock(pits, trackChart) } : null,
      sim ? { id: "lab", label: "Strategy Lab", build: () => strategyLab(sim, trackChart) } : null,
    ].filter(Boolean);

    const body = el("div");
    const nav = el("div.subtabs", { role: "tablist" }, tabs.map((tab) => el("button", {
      type: "button", role: "tab", dataset: { tab: tab.id },
      "aria-selected": String(tab.id === tabs[0].id),
      onclick: () => select(tab.id),
    }, tab.label)));
    root.append(nav, body);
    select(tabs[0].id);
    return root;

    function select(id) {
      for (const button of nav.children) {
        button.setAttribute("aria-selected", String(button.dataset.tab === id));
      }
      mount(body, tabs.find((t) => t.id === id).build());
    }
  }, { steps: ["Descargando tandas y paradas", "Ajustando el modelo", "Construyendo la vista"] });
}

/* ========================================================================== */
/* Tyre plan                                                                   */
/* ========================================================================== */
function strategyCard(data, trackChart) {
  const rows = data.drivers.map((d) => ({
    id: d.driver, label: d.driver, color: d.color, team: d.team, stints: d.stints,
  }));
  const totalLaps = Math.max(1, ...rows.flatMap((r) => r.stints.map((s) => s.endLap || 0)));

  const card = chartCard({
    id: "tyre-strategy",
    title: "Plan de neumáticos",
    filename: "estrategia-neumaticos",
    methodology: {
      source: "Datos de neumáticos del timing oficial (compuesto, tanda, vida) vía FastF1.",
      filtering: "Todas las tandas registradas, incluidas las de una sola vuelta.",
      calculation: "Cada barra va de la primera a la última vuelta de la tanda; el color es el compuesto y la anchura, las vueltas.",
      assumptions: "El cambio de tanda se toma tal cual lo publica el timing.",
      limitations: "En libres una tanda puede ser un programa de pruebas y no una estrategia.",
    },
    context: () => exportContext(),
    csv: () => data.drivers.flatMap((d) => d.stints.map((s) => ({
      piloto: d.driver, tanda: s.stint, compuesto: s.compound,
      vueltaInicio: s.startLap, vueltaFin: s.endLap, vueltas: s.laps,
    }))),
  });

  const box = el("div.chart");
  card.setBody(box, legend(COMPOUND_ORDER
    .filter((c) => rows.some((r) => r.stints.some((s) => String(s.compound).toUpperCase() === c)))
    .map((c) => ({ color: compoundColor(c), label: compoundLabel(c) }))));

  const spec = () => stintTimelineSpec({
    rows, totalLaps,
    tooltip: ({ row, stint }) => tipHtml(row.label, compoundColor(stint.compound), [
      ["Compuesto", compoundLabel(stint.compound)],
      ["Vueltas", `${stint.startLap} – ${stint.endLap}`],
      ["Duración", `${stint.laps} vueltas`],
      ["Tanda", stint.stint == null ? DASH : stint.stint],
    ]),
  });
  card.setChart(trackChart(createChart(box, spec())), spec);
  card.setMeta([`${rows.length} pilotos`, `${totalLaps} vueltas`]);
  return card;
}

/* ========================================================================== */
/* Stints — trace or distribution                                              */
/* ========================================================================== */
function stintsCard(data, trackChart) {
  const allDrivers = [...new Set(data.stints.map((s) => s.driver))];
  const ui = {
    mode: "trace", pace: "raw", compound: "ALL",
    drivers: new Set(data.stints.slice(0, 6).map((s) => s.driver)),
  };
  const compounds = [...new Set(data.stints.map((s) => s.compound).filter(Boolean))];

  const card = chartCard({
    id: "long-runs",
    title: "Tandas largas",
    filename: "tandas-largas",
    methodology: data.methodology,
    context: () => exportContext(),
    csv: () => visible().flatMap((s) => pointsFor(s).map((p) => ({
      piloto: s.driver, equipo: s.team, tanda: s.stint, compuesto: s.compound,
      vuelta: p.lap, vidaNeumatico: p.age, tiempo: p.seconds,
      modo: ui.pace === "fuel" ? "corregido por combustible" : "bruto",
    }))),
  });

  const box = el("div.chart");
  card.setBody(box);
  const chart = trackChart(createChart(box, spec()));
  card.setChart(chart, spec);
  card.setControls([
    segmented({
      label: "Vista",
      options: [{ value: "trace", label: "Trazado" }, { value: "dist", label: "Distribución" }],
      value: ui.mode,
      onChange: (v) => { ui.mode = v; chart.update(spec()); },
    }),
    segmented({
      label: "Ritmo",
      options: [
        { value: "raw", label: "Bruto", title: "Tiempos observados" },
        { value: "fuel", label: "Corregido", title: "Estimación modelada sin el efecto del combustible" },
      ],
      value: ui.pace,
      onChange: (v) => { ui.pace = v; chart.update(spec()); },
    }),
    compounds.length > 1 ? segmented({
      label: "Compuesto",
      options: [{ value: "ALL", label: "Todos" },
        ...compounds.map((c) => ({ value: c, label: compoundShort(c), title: compoundLabel(c) }))],
      value: ui.compound,
      onChange: (v) => { ui.compound = v; chart.update(spec()); },
    }) : null,
    driverSelector({
      drivers: allDrivers.map((d) => {
        const stint = data.stints.find((s) => s.driver === d);
        return { driver: d, team: stint && stint.team, color: stint && stint.color, styleIndex: stint && stint.styleIndex };
      }),
      selected: [...ui.drivers],
      onChange: (list) => { ui.drivers = new Set(list); chart.update(spec()); },
    }),
  ]);

  return el("div", card.node, stintTable(data));

  function visible() {
    return data.stints.filter((s) =>
      (ui.compound === "ALL" || s.compound === ui.compound)
      && (!ui.drivers.size || ui.drivers.has(s.driver)));
  }
  function pointsFor(s) { return ui.pace === "fuel" ? s.pointsFuelCorrected : s.points; }
  function statsFor(s) { return ui.pace === "fuel" ? s.statsFuelCorrected : s.stats; }

  function spec() {
    const stints = visible();
    card.setMeta([
      `${stints.length} tandas`, `mín. ${data.minLaps} vueltas`,
      ui.pace === "fuel" ? "corregido (modelado)" : "observado",
    ]);
    card.setNote(ui.pace === "fuel"
      ? `Modelado: se elimina el efecto del combustible suponiendo ${num(data.fuel.coefficient, 3)} s por vuelta de carga (${data.fuel.source}). No es un tiempo observado.`
      : "Cada punto es una vuelta real. La línea discontinua es la tendencia ajustada; nunca sustituye a los datos.");

    if (!stints.length) {
      return {
        height: () => 180,
        draw(g) {
          g.frame();
          g.text("Sin tandas con este filtro", g.width / 2, g.height / 2, { align: "center", color: g.t.text3 });
        },
      };
    }

    if (ui.mode === "dist") {
      const rows = stints.map((s) => {
        const pts = pointsFor(s);
        const values = pts.map((pt) => pt.seconds);
        const st = statsFor(s) || computeStats(values);
        return {
          id: `${s.driver}-${s.stint}`, label: s.driver,
          sublabel: `${compoundShort(s.compound)} · ${s.laps} v · deg ${s.degradation != null ? delta(s.degradation, 3) : DASH}`,
          color: s.color, styleIndex: s.styleIndex,
          median: st.median, best: st.min, p25: st.q1, p75: st.q3, n: st.n, stats: st,
          points: pts.map((pt) => ({ value: pt.seconds, color: s.compoundColor, payload: { ...pt, stint: s } })),
          value: lapTime(st.median),
        };
      }).sort((a, b) => a.median - b.median);
      const bestMedian = Math.min(...rows.map((r) => r.median));
      for (const row of rows) row.delta = +(row.median - bestMedian).toFixed(3);

      return spreadSpec({
        rows,
        showPoints: true,
        valueLabel: "Tiempo por vuelta en la tanda",
        format: (v) => lapTime(v, 1),
        deltaFormat: (v) => (v === 0 ? DASH : delta(v)),
        tooltip: (payload) => (payload.kind === "lap"
          ? tipHtml(payload.row.label, payload.row.color, [
            ["Vuelta", payload.point.payload.lap],
            ["Vida neumático", `${payload.point.payload.age}`],
            ["Tiempo", lapTime(payload.point.value)],
          ], payload.row.sublabel)
          : tipHtml(payload.row.label, payload.row.color, [
            ["Mediana", lapTime(payload.row.median)],
            ["Mejor", lapTime(payload.row.best)],
            ["50 % central", `${lapTime(payload.row.p25, 3)} – ${lapTime(payload.row.p75, 3)}`],
            ["Variación central", `${num(payload.row.stats.q3 - payload.row.stats.q1, 3)} s`],
            ["Vueltas", payload.row.n],
          ], payload.row.sublabel)),
      });
    }

    return stintTraceSpec({
      showTrend: true,
      stints: stints.map((s) => {
        const pts = pointsFor(s);
        const ages = pts.map((p) => p.age);
        const fit = s.degradation != null && ui.pace === "raw"
          ? { slope: s.degradation, intercept: s.degIntercept }
          : linearFallback(ages, pts.map((p) => p.seconds));
        return {
          id: `${s.driver}-${s.stint}`,
          label: `${s.driver} ${compoundShort(s.compound)}`,
          color: s.color, styleIndex: s.styleIndex, compoundColor: s.compoundColor,
          points: pts.map((p) => ({ x: p.age, value: p.seconds, payload: { ...p, stint: s } })),
          trend: fit ? {
            from: { x: Math.min(...ages), value: fit.intercept + fit.slope * Math.min(...ages) },
            to: { x: Math.max(...ages), value: fit.intercept + fit.slope * Math.max(...ages) },
          } : null,
        };
      }),
      xLabel: "Vida del neumático (vueltas)",
      yLabel: "Tiempo por vuelta",
      format: (v) => lapTime(v, 1),
      xFormat: (v) => String(Math.round(v)),
      tooltip: ({ point }) => {
        const s = point.payload.stint;
        return tipHtml(`${s.driver} · tanda ${s.stint}`, s.color, [
          ["Vuelta", point.payload.lap],
          ["Vida neumático", `${point.payload.age}`],
          ["Tiempo", lapTime(point.value)],
          ["Compuesto", compoundLabel(s.compound)],
          ["Degradación", s.degradation != null ? `${delta(s.degradation, 3)} s/vuelta` : DASH],
          ["Muestras", s.laps],
        ], ui.pace === "fuel" ? "Corregido por combustible (modelado)" : null);
      },
    });
  }
}

function stintTable(data) {
  const head = ["Piloto", "Equipo", "Comp.", "Vueltas", "Vida", "Mediana", "Media", "Variación central", "Deg. s/v", "n"]
    .map((label, i) => ({ label, sticky: i === 0, align: i <= 2 ? "left" : "right" }));
  const rows = data.stints.map((s) => [
    driverCell(s.driver, { color: s.color }),
    textCell(s.team),
    el("td", { style: { textAlign: "left" } }, compoundPill(s.compound)),
    `${s.startLap}–${s.endLap}`,
    `${num(s.ageStart, 0)}–${num(s.ageEnd, 0)}`,
    lapTime(s.stats && s.stats.median),
    lapTime(s.stats && s.stats.mean),
    num(s.stats && s.stats.iqr, 3),
    s.degradation == null ? el("td.none", {}, DASH) : delta(s.degradation, 3),
    String(s.laps),
  ]);

  const card = chartCard({
    id: "stint-detail",
    title: "Detalle de tandas",
    filename: "detalle-tandas",
    methodology: data.methodology,
    context: () => exportContext(),
    csv: () => data.stints.map((s) => ({
      piloto: s.driver, equipo: s.team, compuesto: s.compound,
      inicio: s.startLap, fin: s.endLap, vueltas: s.laps,
      vidaInicio: s.ageStart, vidaFin: s.ageEnd,
      mediana: s.stats && s.stats.median, media: s.stats && s.stats.mean,
      percentil25_s: s.stats && s.stats.q1,
      percentil75_s: s.stats && s.stats.q3,
      variacion_central_s: s.stats && s.stats.iqr,
      degradacion: s.degradation, muestrasAjuste: s.degSamples,
    })),
  });
  card.setBody(dataTable({ head, rows }));
  card.setMeta([`${data.stints.length} tandas`, `mín. ${data.minLaps} vueltas limpias`]);
  card.setTableExport(() => ({
    head: head.map((h, i) => ({ label: h.label, align: i <= 2 ? "left" : "right", width: i === 0 ? 1.1 : 1 })),
    rows: data.stints.map((s) => ({
      accent: s.color,
      cells: [
        { text: s.driver, bold: true },
        { text: s.team || DASH, mono: false, dim: true },
        { text: compoundShort(s.compound) || DASH, pill: compoundColor(s.compound) },
        { text: `${s.startLap}–${s.endLap}` },
        { text: `${num(s.ageStart, 0)}–${num(s.ageEnd, 0)}` },
        { text: lapTime(s.stats && s.stats.median) },
        { text: lapTime(s.stats && s.stats.mean) },
        { text: num(s.stats && s.stats.iqr, 3) },
        { text: s.degradation == null ? DASH : delta(s.degradation, 3) },
        { text: String(s.laps) },
      ],
    })),
  }));
  return card.node;
}

function compoundPill(compound) {
  if (!compound) return el("span.none", {}, DASH);
  return el("span.compound-pill", {
    style: { background: compoundColor(compound) }, title: compoundLabel(compound),
  }, compoundShort(compound));
}

function linearFallback(xs, ys) {
  const n = xs.length;
  if (n < 4) return null;
  const sx = xs.reduce((a, b) => a + b, 0);
  const sy = ys.reduce((a, b) => a + b, 0);
  const sxx = xs.reduce((a, b) => a + b * b, 0);
  const sxy = xs.reduce((a, x, i) => a + x * ys[i], 0);
  const denom = n * sxx - sx * sx;
  if (!denom) return null;
  const slope = (n * sxy - sx * sy) / denom;
  return { slope, intercept: (sy - slope * sx) / n };
}

/* ========================================================================== */
/* Degradation — raw or fuel corrected                                         */
/* ========================================================================== */
function degradationCard(data, trackChart) {
  const ui = { mode: "raw" };
  const compounds = Object.keys(data.compounds);

  const card = chartCard({
    id: "degradation",
    title: "Degradación por vida del neumático",
    filename: "degradacion",
    methodology: data.methodology,
    context: () => exportContext(),
    csv: () => Object.values(data.compounds).flatMap((g) => g.points.map((p) => ({
      compuesto: g.compound, piloto: p.driver, vuelta: p.lap,
      vidaNeumatico: p.age, bruto: p.raw, corregido: p.corrected,
    }))),
  });

  const box = el("div.chart");
  card.setBody(box, legend(compounds.map((c) => ({
    color: compoundColor(c), label: compoundLabel(c), round: true,
  }))));
  const chart = trackChart(createChart(box, spec()));
  card.setChart(chart, spec);
  card.setControls([
    segmented({
      label: "Ritmo",
      options: [
        { value: "raw", label: "Bruto", title: "Tiempos observados" },
        { value: "corrected", label: "Corregido combustible", title: "Estimación modelada" },
      ],
      value: ui.mode,
      onChange: (v) => { ui.mode = v; chart.update(spec()); },
    }),
  ]);
  return card;

  function spec() {
    const key = ui.mode;
    const groups = compounds.map((c) => {
      const g = data.compounds[c];
      const fit = g[key];
      const points = g.points
        .filter((p) => p[key] != null)
        .map((p) => ({ x: p.age, value: p[key], payload: { ...p, compound: c } }));
      const ages = points.map((p) => p.x);
      return {
        id: c, label: compoundShort(c), color: g.color, compoundColor: g.color,
        points, slope: fit.slope, n: fit.n,
        trend: fit.slope != null && ages.length ? {
          from: { x: Math.min(...ages), value: fit.intercept + fit.slope * Math.min(...ages) },
          to: { x: Math.max(...ages), value: fit.intercept + fit.slope * Math.max(...ages) },
        } : null,
      };
    });

    card.setMeta([
      `${groups.length} compuestos`,
      `${groups.reduce((a, g) => a + g.points.length, 0)} vueltas`,
      ...groups.map((g) => `${g.label} ${g.slope != null ? delta(g.slope, 3) : DASH} s/v (n=${g.n})`),
    ]);
    card.setNote(ui.mode === "corrected"
      ? `Modelado: se resta ${num(data.fuel.coefficient, 3)} s por cada vuelta que quedaba (${data.fuel.source}). Sin esta corrección el coche aligerándose puede enmascarar la degradación real y hacer que la pendiente parezca negativa.`
      : "Ritmo observado. En carrera el coche se aligera mientras el neumático envejece, así que una pendiente plana o negativa no significa que no haya degradación: compárala con la versión corregida.");

    return stintTraceSpec({
      showTrend: true,
      connect: false,
      stints: groups,
      xLabel: "Vida del neumático (vueltas)",
      yLabel: ui.mode === "corrected" ? "Tiempo corregido por combustible" : "Tiempo por vuelta",
      format: (v) => lapTime(v, 1),
      xFormat: (v) => String(Math.round(v)),
      tooltip: ({ stint, point }) => tipHtml(compoundLabel(point.payload.compound), stint.color, [
        ["Piloto", point.payload.driver],
        ["Vuelta", point.payload.lap],
        ["Vida neumático", `${Math.round(point.x)} vueltas`],
        ["Tiempo", lapTime(point.value)],
        ["Pendiente", stint.slope != null ? `${delta(stint.slope, 3)} s/vuelta` : DASH],
        ["Muestras", stint.n],
      ], ui.mode === "corrected" ? "Corregido por combustible (modelado)" : null),
    });
  }
}

/* ========================================================================== */
/* Pit analysis                                                                */
/* ========================================================================== */
function pitAnalysisBlock(data, trackChart) {
  const wrap = el("div");

  const rankCard = chartCard({
    id: "pit-teams",
    title: "Tránsito por el pit lane, por equipo",
    filename: "paradas-equipos",
    methodology: data.methodology,
    context: () => exportContext(),
    csv: () => data.teams.map((t) => ({
      equipo: t.team, paradas: t.stops, mediana: t.median, mejor: t.best, media: t.mean,
    })),
  });
  const rankBox = el("div.chart");
  rankCard.setBody(rankBox);
  const rankSpec = () => rankingSpec({
    rows: data.teams.map((t) => ({
      id: t.team, label: shortTeam(t.team), team: t.team, color: t.color,
      value: t.median, delta: t.best, payload: t,
    })),
    axisLabel: "Tránsito mediano por el pit lane (s)",
    format: (v) => `${v.toFixed(1)} s`,
    deltaFormat: (v) => `mejor ${v.toFixed(1)} s`,
    tooltip: (row) => tipHtml(row.team, row.color, [
      ["Mediana", `${num(row.payload.median, 1)} s`],
      ["Mejor", `${num(row.payload.best, 1)} s`],
      ["Media", `${num(row.payload.mean, 1)} s`],
      ["Paradas", row.payload.stops],
    ]),
  });
  rankCard.setChart(trackChart(createChart(rankBox, rankSpec())), rankSpec);
  rankCard.setMeta([`${data.stops.length} paradas`, `${data.teams.length} equipos`]);
  rankCard.setNote(data.unavailable.stationary);
  wrap.append(rankCard.node);

  const head = ["Vuelta", "Piloto", "Tránsito", "Coste neto", "Cambio", "Pos.", "Hueco al salir"]
    .map((label, i) => ({ label, sticky: i === 0, align: i === 1 || i === 4 ? "left" : "right" }));
  const rows = data.stops.map((s) => [
    el("td.col-driver", {}, `V${s.lap}`),
    driverCell(s.driver, { color: s.color, team: s.team, sticky: false }),
    isNum(s.transit) ? `${s.transit.toFixed(1)} s` : el("td.none", {}, DASH),
    isNum(s.netLoss) ? `${s.netLoss.toFixed(1)} s` : el("td.none", {}, DASH),
    el("td", { style: { textAlign: "left" } },
      compoundPill(s.fromCompound),
      el("span", { style: { margin: "0 4px", color: "var(--text-3)" } }, "→"),
      compoundPill(s.toCompound)),
    el("td", {}, `${s.posBefore ? `P${s.posBefore}` : DASH} → ${s.posAfter ? `P${s.posAfter}` : DASH}`),
    isNum(s.rejoinGapAhead) ? `${s.rejoinGapAhead.toFixed(1)} s` : el("td.none", {}, DASH),
  ]);
  const stopsCard = chartCard({
    id: "pit-stops",
    title: "Todas las paradas",
    filename: "paradas",
    methodology: data.methodology,
    context: () => exportContext(),
    csv: () => data.stops.map((s) => ({
      vuelta: s.lap, piloto: s.driver, equipo: s.team, transito: s.transit,
      costeNeto: s.netLoss, de: s.fromCompound, a: s.toCompound,
      vidaAlParar: s.tyreAgeAtStop, posAntes: s.posBefore, posDespues: s.posAfter,
      huecoAlSalir: s.rejoinGapAhead,
    })),
  });
  stopsCard.setBody(dataTable({ head, rows }));
  stopsCard.setMeta([`${data.stops.length} paradas`, "tránsito, coste y reincorporación"]);
  stopsCard.setTableExport(() => ({
    head: [
      { label: "Vuelta", width: 0.7 }, { label: "Piloto", width: 1.1, align: "left" },
      { label: "Tránsito" }, { label: "Coste neto" }, { label: "Cambio", align: "left" },
      { label: "Pos." }, { label: "Hueco" },
    ],
    rows: data.stops.map((s) => ({
      accent: s.color,
      cells: [
        { text: `V${s.lap}` }, { text: s.driver, bold: true },
        { text: isNum(s.transit) ? `${s.transit.toFixed(1)} s` : DASH },
        { text: isNum(s.netLoss) ? `${s.netLoss.toFixed(1)} s` : DASH, dim: !isNum(s.netLoss) },
        { text: `${s.fromCompoundShort || "?"}→${s.toCompoundShort || "?"}`, mono: false },
        { text: `${s.posBefore ? "P" + s.posBefore : DASH}→${s.posAfter ? "P" + s.posAfter : DASH}` },
        { text: isNum(s.rejoinGapAhead) ? `${s.rejoinGapAhead.toFixed(1)} s` : DASH, dim: !isNum(s.rejoinGapAhead) },
      ],
    })),
  }));
  stopsCard.setNote("Coste neto = vuelta de entrada + vuelta de salida menos dos vueltas al ritmo del propio piloto. Bajo Safety Car el coste real es mucho menor que el estimado aquí.");
  wrap.append(stopsCard.node);

  if (data.duels.length) {
    const dHead = ["Vuelta", "Piloto", "Rival", "Paró en", "Resultado", "Margen"]
      .map((label, i) => ({ label, sticky: i === 0, align: i >= 1 && i <= 4 ? "left" : "right" }));
    const dRows = data.duels.map((d) => [
      el("td.col-driver", {}, `V${d.stopLap}`),
      driverCell(d.driver, { color: d.color, sticky: false }),
      textCell(d.rival),
      el("td", { style: { textAlign: "left" } }, `V${d.rivalStopLap}`),
      textCell(d.outcome),
      el("td", { class: d.gained > 0 ? "best" : d.gained < 0 ? "none" : "" },
        `${d.gained > 0 ? "+" : ""}${d.gained}`),
    ]);
    const duelCard = chartCard({
      id: "pit-duels",
      title: "Undercut y overcut",
      filename: "undercut-overcut",
      methodology: {
        source: "Posiciones por vuelta y vueltas de parada del timing oficial.",
        filtering: "Solo pares de coches que iban en posiciones consecutivas justo antes de la primera de las dos paradas: sin eso no estaban peleando entre sí.",
        calculation: "Se compara el margen en posiciones antes de la primera parada con el margen dos vueltas después de la segunda. Si el orden se invierte a favor del que paró antes es un undercut; si se invierte a favor del que paró después, un overcut.",
        assumptions: "Dos vueltas bastan para que el coche que sale de boxes esté a ritmo normal.",
        limitations: "No distingue un undercut real de un adelantamiento en pista o del abandono del rival dentro de la ventana.",
      },
      context: () => exportContext(),
      csv: () => data.duels.map((d) => ({
        piloto: d.driver, rival: d.rival, paradaPiloto: d.stopLap, paradaRival: d.rivalStopLap,
        posAntes: d.posBefore, rivalAntes: d.rivalPosBefore,
        posDespues: d.posAfter, rivalDespues: d.rivalPosAfter,
        margenGanado: d.gained, resultado: d.outcome,
      })),
    });
    duelCard.setBody(dataTable({ head: dHead, rows: dRows }));
    duelCard.setMeta([`${data.duels.length} duelos detectados`]);
    duelCard.setTableExport(() => ({
      head: [
        { label: "Vuelta", width: 0.7 }, { label: "Piloto", align: "left" },
        { label: "Rival", align: "left" }, { label: "Paró en", width: 0.8 },
        { label: "Resultado", width: 1.8, align: "left" }, { label: "Margen", width: 0.8 },
      ],
      rows: data.duels.map((d) => ({
        accent: d.color,
        cells: [
          { text: `V${d.stopLap}` }, { text: d.driver, bold: true }, { text: d.rival },
          { text: `V${d.rivalStopLap}` },
          { text: d.outcome, mono: false },
          { text: `${d.gained > 0 ? "+" : ""}${d.gained}` },
        ],
      })),
    }));
    duelCard.setNote("Margen = posiciones ganadas o perdidas respecto al rival entre el momento de parar y dos vueltas después de que el rival parase.");
    wrap.append(duelCard.node);
  }

  return wrap;
}

function shortTeam(name) {
  return String(name || "").replace(/ F1 Team$/i, "").replace(/^Scuderia /i, "").slice(0, 14);
}

/* ========================================================================== */
/* Strategy Lab                                                                */
/* ========================================================================== */
/* A race where no compound's degradation was measurable — a drying track, say.
   The honest answer is to say so; the alternative is a simulator pricing plans
   against tyres it has no evidence about. */
function cannotPrice(model, unpriceable) {
  const card = chartCard({
    id: "strategy-lab",
    title: "Strategy Lab",
    filename: "strategy-lab",
    methodology: {
      source: "Vueltas limpias reales de esta carrera (FastF1).",
      filtering: "Filtrado canónico de la aplicación más las 2 primeras vueltas de cada tanda.",
      calculation: "No se publicó ninguna pendiente de degradación para esta carrera.",
      assumptions: "Ninguna: no se simuló nada.",
      limitations: "Una carrera en la que el ritmo no depende de forma medible de la vida del neumático (pista secándose, cambio de condiciones) no permite comparar estrategias sin inventar el desgaste.",
    },
    context: () => exportContext(),
  });
  card.setBody(emptyState(
    "No se puede simular esta carrera",
    `No hay evidencia medible de degradación para ${(unpriceable || []).map(compoundShort).join(", ") || "ningún compuesto"}. `
    + "Publicar esto como degradación cero haría que una tanda de 40 vueltas costara lo mismo que una de 10."));
  return card.node;
}

/* What the pit-loss number is, and what it is not.
   The editable cost is the median of this race's GREEN-flag stops; the Safety
   Car and VSC states are estimated separately and almost never have the four
   same-state samples they would need, so they are shown as what they are —
   unavailable — rather than folded into the green number. */
function pitLossDetail(model) {
  const pit = model.diagnostics?.pitLoss;
  if (!pit) return null;
  const regimeLabel = {
    measured: `${pit.samples} paradas en verde`,
    historical: "sin paradas verdes suficientes · mediana histórica del circuito",
    low_confidence: "paradas verdes insuficientes · valor por defecto",
    default: "sin paradas verdes utilizables · valor por defecto",
  }[pit.status] || `${pit.samples ?? 0} paradas`;

  const state = (key, name) => {
    const r = pit.regimes?.[key];
    if (!r) return null;
    return el("span.pit-regime", { class: r.status === "measured" ? "is-on" : "" },
      `${name}: ${r.status === "measured" ? `${num(r.seconds, 1)} s (${r.samples})` : "no disponible"}`);
  };

  return el("div.pit-loss-detail",
    el("span.micro", {}, regimeLabel),
    isNum(pit.spread) ? el("span.micro", {}, `dispersión ${num(pit.spread, 1)} s`) : null,
    el("span.pit-regimes",
      state("green", "Verde"), state("sc", "SC"), state("vsc", "VSC")));
}

/* What a plan's problems look like on screen. Errors, blockers and warnings are
   three different things and are shown as three different things: a plan that
   could not have happened, a plan this race has no evidence to price, and a
   plan that is priced with a caveat. The old Lab had one response to all three
   — quietly change the plan until it worked. */
function planIssues(check) {
  if (!check) return null;
  // One line per distinct reason. A three-stint plan on a compound with no
  // measured degradation raises the same objection three times, and printing
  // it three times makes it read like three problems.
  const unique = (items) => [...new Map(items.map((i) => [i.message, i])).values()];
  const block = (kind, title, items) => (items.length
    ? el(`div.plan-issue.${kind}`,
      el("span.plan-issue-title", {}, title),
      el("ul", {}, unique(items).map((i) => el("li", {}, i.message))))
    : null);
  const parts = [
    block("is-error", "Reglas incumplidas", check.errors),
    block("is-blocked", "Sin evidencia para valorarlo", check.blockers),
    block("is-warn", "Con reservas", check.warnings),
  ].filter(Boolean);
  return parts.length ? el("div.plan-issues", parts) : null;
}

function strategyLab(model, trackChart) {
  /* A compound whose degradation could not be measured in this race carries no
     slope at all. It used to carry a zero, which told the simulator the tyre
     never wore out and made a 40-lap stint cost what a 10-lap one did. */
  const published = (model.rules && model.rules.compounds) || {};
  const usable = Object.keys(model.compounds).filter((c) => isNum(model.compounds[c].slope)
    && (!published[c] || published[c].status !== "unsupported"));
  const unpriceable = Object.keys(model.compounds).filter((c) => !usable.includes(c));
  const compounds = usable;
  const drivers = model.strategies;
  /* The comparison opens on the best-placed car whose REAL strategy this race
     can price. The winner is the obvious default and often the wrong one: in
     Silverstone 2026 nineteen of twenty-two cars finished on a soft that left
     eight clean laps in one stint, far too little to measure, so opening on
     the winner would open on a refusal. Choosing a car the model can actually
     compare is a choice of subject, not a repair of anyone's plan — every
     driver stays selectable and every refusal still says why. */
  const canPrice = (d) => !d || !d.validation || d.validation.priceable !== false;
  const ui = {
    driver: (drivers.find(canPrice) || drivers[0] || {}).driver,
    pitLoss: model.pitLoss,
    plan: null,
  };
  if (!compounds.length) return cannotPrice(model, unpriceable);
  resetPlan();

  const editor = el("div.stint-editor");
  const verdict = el("div.verdict");
  const chartBox = el("div.chart");
  const realRow = el("div.chip-row");

  const card = chartCard({
    id: "strategy-lab",
    title: "Strategy Lab",
    filename: "strategy-lab",
    methodology: {
      source: "Vueltas limpias reales de esta carrera (FastF1).",
      filtering: `Vueltas representativas según el filtrado canónico de la aplicación (sin vueltas de entrada/salida de boxes, borradas, bajo SC/VSC/bandera roja, amarilla, ni fuera de ritmo) y sin las 2 primeras vueltas de cada tanda, que son calentamiento del neumático y no desgaste. Quedan ${model.diagnostics?.laps ?? DASH} vueltas en ${model.diagnostics?.stints ?? DASH} tandas.`,
      calculation: `Mínimos cuadrados sobre vueltas demediadas por piloto: tiempo = desplazamiento(compuesto) + degradación(compuesto) × vida del neumático. El coeficiente por número de vuelta es un parámetro molesto ACOTADO al rango físico del modelo, no un resultado: mezcla combustible, evolución de pista y condiciones, y los datos públicos no pueden separarlos. Coste de parada ${num(model.pitLoss, 1)} s (±${num(model.pitLossSigma, 1)} s): mediana de las paradas EN VERDE, cada una medida contra las vueltas de su alrededor en el mismo estado de carrera, no contra el ritmo medio del piloto. Las paradas bajo SC o VSC se estiman aparte y sólo si hay muestras suficientes; casi nunca las hay, así que se marcan como no disponibles en vez de mezclarse. Editable.`,
      assumptions: "El modelo es RELATIVO al ritmo de cada piloto, así que solo compara dos estrategias para el mismo coche. No predice un tiempo total de carrera. Cada tanda de la estrategia real arranca con la vida que el neumático tenía de verdad, nueva o usada; una tanda inventada se supone con juego nuevo, porque los datos públicos dicen si un juego era nuevo pero no qué juegos le quedaban al piloto.",
      limitations: `El error medido fuera de muestra es de ${num(model.stintSigma, 1)} s por tanda, así que una diferencia menor que la banda no distingue dos estrategias por mucho que el número tenga tres decimales. Cada compuesto solo se valora hasta la vida de neumático que esta carrera llegó a medir; entre 1 y ${(model.rules?.extrapolation?.limitLaps) ?? 10} vueltas por encima se valora con la banda ampliada (×1,25 y ×1,64, medido), y más allá no se valora. No incluye tráfico, Safety Car ni adelantamientos.`,
      validation: `Un plan pasa por una única capa de validación antes de valorarse: distancia cubierta, tandas positivas y sin solapes, secuencia de paradas, vida de neumático posible, compuestos disponibles, soporte del modelo y ${model.rules?.tyreRule?.applies ? "la regla de dos compuestos de seco (esta carrera la lleva)" : "la regla de dos compuestos (aquí no aplica)"}. Un plan inválido se explica; nunca se corrige por su cuenta.`,
    },
    context: () => exportContext(),
    csv: () => cumulative().map((v, i) => ({ vuelta: i + 1, deltaAcumulado: v })),
  });

  card.setControls([
    segmented({
      label: "Comparar contra",
      options: drivers.slice(0, 8).map((d) => ({
        value: d.driver, label: `${d.driver}${d.position ? ` P${d.position}` : ""}`,
        title: canPrice(d)
          ? undefined
          : `Esta carrera no puede valorar la estrategia real de ${d.driver}`,
      })),
      value: ui.driver,
      onChange: (v) => { ui.driver = v; resetPlan(); render(); },
    }),
  ]);

  card.setBody(
    el("div", { style: { display: "flex", flexDirection: "column", gap: "var(--s-4)" } },
      el("div",
        el("div.micro", { style: { marginBottom: "var(--s-2)" } }, "Estrategia real"),
        realRow),
      el("div",
        el("div.micro", { style: { marginBottom: "var(--s-2)" } }, "Tu estrategia alternativa"),
        editor,
        el("div", {
          style: {
            display: "flex", gap: "var(--s-2)", marginTop: "var(--s-2)",
            flexWrap: "wrap", alignItems: "center",
          },
        },
          el("button.btn.btn-ghost", { type: "button", onclick: addStop }, "+ parada"),
          el("button.btn.btn-ghost", { type: "button", onclick: removeStop }, "− parada"),
          el("label", {
            style: { display: "flex", gap: "6px", alignItems: "center", marginLeft: "auto" },
          },
            el("span.micro", {}, "Coste de parada"),
            el("input", {
              type: "number", step: "0.5", min: "10", max: "45", value: String(ui.pitLoss),
              style: {
                width: "70px", background: "var(--surface-3)",
                border: "1px solid var(--border)", borderRadius: "3px", padding: "4px",
              },
              onchange: (e) => {
                const v = parseFloat(e.target.value);
                if (v >= 10 && v <= 45) { ui.pitLoss = v; render(); }
              },
            }),
            el("span.micro", {}, "s")),
          pitLossDetail(model))),
      verdict,
      chartBox));

  const chart = trackChart(createChart(chartBox, deltaSpec()));
  card.setChart(chart, deltaSpec);
  render();
  return card.node;

  function selected() {
    return drivers.find((d) => d.driver === ui.driver) || drivers[0];
  }

  /* The distance the comparison runs over is the SELECTED CAR's, not the
     winner's. A lapped car ran a complete strategy over fewer laps — 90 of 253
     classified finishers in the sample were lapped — and holding it to the
     winner's lap count would call every one of those strategies invalid. */
  function distance() {
    const driver = selected();
    return (driver && driver.lastLap) || model.laps;
  }

  function rulesFor() {
    const driver = selected();
    return {
      ...(model.rules || {}),
      raceLaps: distance(),
      complete: driver ? driver.complete !== false : true,
    };
  }

  /* The real strategy, exactly as it was run. It used to be rewritten on the
     way in: a compound the model could not price was silently swapped for the
     first one it could, and every stint after the first was assumed to be a
     fresh set. Both are gone — the compound stays, and every stint keeps the
     tyre age it really started on (17 % of later stints started used). */
  function realPlan() {
    return observedPlan((selected() || {}).stints || []);
  }

  function resetPlan() {
    ui.plan = realPlan().map((s) => ({ ...s }));
  }

  /* Modelled lap times for a plan, plus the laps it stops on. Editing by END
     LAP is what keeps a plan always covering the whole race — asking for a
     count of laps per stint lets it drift out of sync with the distance. */
  /* Modelled lap times for a plan, plus the laps it stops on.

     No lap-number term: it is a bounded nuisance parameter of the FIT, and it
     appeared identically in both profiles, so it cancelled from the answer
     while still being printed in the methodology as "fuel". */
  /* No endLap clamp any more. Squeezing a stint back inside the race was a
     silent repair: the plan being priced stopped being the plan on screen.
     A plan that does not cover the distance is now reported, not fixed. */
  function profile(plan) {
    const laps = distance();
    const rel = [];
    const stopLaps = [];
    let lap = 1;
    plan.forEach((stint, i) => {
      const end = i === plan.length - 1 ? laps : stint.endLap;
      const spec = model.compounds[stint.compound];
      if (!spec || !isNum(spec.slope) || !isNum(end)) return;
      // Every stint from the age it really starts on, first or not.
      const from = isNum(stint.startAge) ? stint.startAge : 1;
      for (let life = from; lap <= end && lap <= laps; lap++, life++) {
        rel.push(spec.offset + spec.slope * life);
      }
      if (i < plan.length - 1) stopLaps.push(end);
    });
    while (rel.length < laps) rel.push(rel.length ? rel[rel.length - 1] : 0);
    return { rel, stopLaps, stints: plan.length };
  }

  function cumulative() {
    const laps = distance();
    const real = profile(realPlan());
    const alt = profile(ui.plan);
    let cum = 0;
    const out = [];
    for (let lap = 1; lap <= laps; lap++) {
      cum += alt.rel[lap - 1] - real.rel[lap - 1];
      if (alt.stopLaps.includes(lap)) cum += ui.pitLoss;
      if (real.stopLaps.includes(lap)) cum -= ui.pitLoss;
      out.push(+cum.toFixed(3));
    }
    return out;
  }

  /* Which stints of the alternative differ from the real plan. A stint the two
     share contributes no error to the DIFFERENCE, so counting every stint
     would widen the band for a change that was never made.

     A stint is the same only when its compound, its FIRST lap and its last lap
     all match. Comparing the last lap alone missed the obvious case: move an
     earlier stop and the final stint runs twenty laps longer while still
     ending on the same lap. It was counted as unchanged, so a plan whose last
     stint had been stretched past its evidence kept the band of one that had
     not — the widening was computed and then applied to nothing. */
  function differingStints(alt, real) {
    const starts = (plan) => plan.map((s, i) => (i ? plan[i - 1].endLap + 1 : 1));
    const altStart = starts(alt);
    const realStart = starts(real);
    const out = [];
    const most = Math.max(alt.length, real.length);
    for (let i = 0; i < most; i += 1) {
      const a = alt[i];
      const b = real[i];
      if (!a || !b || a.compound !== b.compound
        || a.endLap !== b.endLap || altStart[i] !== realStart[i]) out.push(i);
    }
    return out;
  }

  /* One sigma on the modelled difference.

     Held-out stint error is what the backtest measured, and those errors do
     not cancel across a race, so they add in quadrature over the stints that
     actually changed. The pit term only appears when the plans stop a
     different number of times — an equal number of identical stops cancels.

     New in Phase 3: a stint asked to run past the oldest tyre this race
     actually measured carries a wider error than one inside that range, so its
     term is multiplied by the measured extrapolation factor. Every factor is
     1 for a plan inside support, which leaves the composition exactly as it
     was. */
  function sigma(check) {
    const alt = ui.plan;
    const real = realPlan();
    const changed = differingStints(alt, real);
    if (!changed.length || !isNum(model.stintSigma)) return null;
    const factors = (check && check.sigmaFactors) || [];
    const pace = changed.reduce((sum, i) => {
      const factor = isNum(factors[i]) ? factors[i] : 1;
      return sum + (model.stintSigma * factor) ** 2;
    }, 0);
    const stops = Math.abs(alt.length - real.length);
    const pit = isNum(model.pitLossSigma) ? (model.pitLossSigma * stops) ** 2 : 0;
    return Math.sqrt(pace + pit);
  }

  function breakdown(check) {
    const real = profile(realPlan());
    const alt = profile(ui.plan);
    const pace = alt.rel.reduce((a, v, i) => a + (v - real.rel[i]), 0);
    const pit = (alt.stopLaps.length - real.stopLaps.length) * ui.pitLoss;
    const total = pace + pit;
    const s = sigma(check);
    const band = isNum(s) ? s * (model.verdictSigmas || 2) : null;
    /* Three outcomes, not two. The old rule switched verdict at 0.05 s against
       a measured race-scale error of several seconds. */
    const call = band === null ? "unknown"
      : total < -band ? "faster"
        : total > band ? "slower" : "similar";
    return {
      pace, pit, total, sigma: s, band, call,
      stops: alt.stopLaps.length, realStops: real.stopLaps.length,
    };
  }

  function addStop() {
    if (ui.plan.length >= 4) return;
    const laps = distance();
    const previousEnd = ui.plan.length > 1 ? ui.plan[ui.plan.length - 2].endLap : 1;
    const mid = Math.floor((previousEnd + laps) / 2);
    if (mid <= previousEnd + 1) return;
    ui.plan[ui.plan.length - 1].endLap = mid;
    ui.plan[ui.plan.length - 1].observed = false;
    // A stint nobody ran is a new set, because that is the only set anyone can
    // assume: public data says whether a set was new, never which sets a
    // driver still had. validatePlan says so out loud.
    ui.plan.push({ compound: compounds[0], endLap: laps, startAge: 1, observed: false });
    render();
  }

  function removeStop() {
    if (ui.plan.length <= 2) return;
    ui.plan.splice(ui.plan.length - 2, 1);
    ui.plan[ui.plan.length - 1].endLap = distance();
    ui.plan[ui.plan.length - 1].observed = false;
    render();
  }

  function render() {
    const laps = distance();
    const rules = rulesFor();
    const driver = selected();
    const real = realPlan();
    const realCheck = validatePlan(real, rules);
    const check = validatePlan(ui.plan, rules);

    mount(realRow, real.map((s, i) => {
      const from = i === 0 ? 1 : real[i - 1].endLap + 1;
      const used = isNum(s.startAge) && s.startAge > 1;
      return el("span.chip", { "aria-pressed": "true",
        title: used ? `Juego usado: empezó con ${num(s.startAge, 0)} vueltas de vida` : "Juego nuevo" },
        el("span.swatch", { style: { background: compoundColor(s.compound) } }),
        `${compoundShort(s.compound)} · V${from}–${s.endLap}${used ? ` · usado (${num(s.startAge, 0)}v)` : ""}`);
    }));

    /* The end lap is no longer clamped and the stints after it are no longer
       pushed along to keep the plan legal. min/max stay on the input as an
       affordance; what the user types is what gets validated. */
    mount(editor, ui.plan.map((stint, i) => {
      const isLast = i === ui.plan.length - 1;
      const min = i === 0 ? 2 : ui.plan[i - 1].endLap + 1;
      const bad = check.errors.concat(check.blockers).some((e) => e.stint === i);
      return el("div.stint-row", { class: bad ? "is-invalid" : "" },
        el("span.idx", { style: { borderLeftColor: compoundColor(stint.compound) } }, `Tanda ${i + 1}`),
        el("select", {
          onchange: (e) => {
            stint.compound = e.target.value;
            // A different compound is necessarily a different set, and nobody
            // can say which one, so it starts new and the plan says so.
            stint.startAge = 1;
            stint.observed = false;
            render();
          },
        }, compounds.map((c) => el("option", { value: c, selected: c === stint.compound }, compoundLabel(c)))),
        el("span.micro", {}, "hasta la vuelta"),
        el("input", {
          type: "number", value: String(isLast ? laps : stint.endLap),
          min: String(min), max: String(laps), disabled: isLast,
          onchange: (e) => {
            const v = Number(e.target.value);
            if (!Number.isFinite(v)) { render(); return; }
            stint.endLap = Math.trunc(v);
            stint.observed = false;
            render();
          },
        }));
    }));

    const priced = check.valid && check.priceable;
    const b = priced ? breakdown(check) : null;
    /* The verdict states which of three things the model can support, and the
       modelled difference is shown beside it rather than as the headline. A
       number that reads "+0.18 s" is not a finding when the band is seconds
       wide. */
    const VERDICT = {
      faster: ["good", "tu estrategia habría sido más rápida"],
      slower: ["bad", "tu estrategia habría sido más lenta"],
      similar: ["", "igual dentro de la incertidumbre del modelo"],
      unknown: ["", "sin cambios respecto a la estrategia real"],
    };
    const [tone, claim] = priced
      ? VERDICT[b.call]
      : [check.valid ? "" : "bad",
        check.valid
          ? "esta carrera no tiene datos para valorar este plan"
          : "esta estrategia no habría sido posible"];
    verdict.className = `verdict ${tone}`;
    const final = b ? b.total : null;
    mount(verdict,
      el("div", {}, el("b", {}, claim)),
      priced
        ? el("div.filter-summary", { style: { marginTop: "var(--s-2)" } },
          el("span", {}, ["diferencia modelada: ",
            el("b", {}, `${final > 0 ? "+" : "−"}${Math.abs(final).toFixed(1)} s`)]),
          isNum(b.band)
            ? el("span", {}, ["banda del modelo: ", el("b", {}, `±${b.band.toFixed(1)} s`)])
            : null,
          el("span", {}, ["ritmo: ", el("b", {}, `${b.pace > 0 ? "+" : "−"}${Math.abs(b.pace).toFixed(1)} s`)]),
          el("span", {}, ["paradas: ", el("b", {}, `${b.pit > 0 ? "+" : "−"}${Math.abs(b.pit).toFixed(1)} s`)]),
          el("span", {}, `${b.stops} vs ${b.realStops} paradas`),
          el("span", {}, `coste ${ui.pitLoss} s`),
          check.status === "extrapolated"
            ? el("span", {}, `banda ampliada ×${Math.max(...check.sigmaFactors).toFixed(2)}`)
            : null)
        : null,
      planIssues(check),
      /* The real strategy is the thing everything is measured against, so when
         IT cannot be priced the Lab says so instead of comparing against a
         silently substituted plan. */
      realCheck.priceable ? null : el("div.plan-issue.is-blocked",
        el("span.plan-issue-title", {},
          `La estrategia real de ${driver ? driver.driver : ""} tampoco se puede valorar`),
        el("ul", {}, realCheck.blockers.map((i) => el("li", {}, i.message)))),
      unpriceable.length
        ? el("div.micro", { style: { marginTop: "var(--s-2)" } },
          `Sin datos de degradación medibles para ${unpriceable.map(compoundShort).join(", ")} en esta carrera: no se ofrecen como opción.`)
        : null,
      el("span.badge-derived", { style: { marginTop: "var(--s-2)", display: "inline-block" } }, "modelado"));

    chart.update(deltaSpec());
    const priceableDrivers = drivers.filter(canPrice).length;
    card.setMeta([
      `${laps} vueltas`,
      driver && driver.complete === false ? "el coche no acabó la carrera" : null,
      priceableDrivers < drivers.length
        ? `${priceableDrivers} de ${drivers.length} estrategias reales valorables`
        : null,
      `parada ${ui.pitLoss} ± ${num(model.pitLossSigma, 1)} s`,
      isNum(model.stintSigma) ? `error ${num(model.stintSigma, 1)} s/tanda` : null,
      ...compounds.map((c) => {
        const spec = model.compounds[c];
        const mark = spec.fallbackUsed ? " ~" : "";
        const reach = published[c] && published[c].maxSupportedAge;
        return `${compoundShort(c)} ${delta(spec.slope, 3)} s/v${mark}`
          + (isNum(reach) ? ` · hasta ${num(reach, 0)}v` : "");
      }),
    ].filter(Boolean));
  }

  function deltaSpec() {
    const rules = rulesFor();
    const check = validatePlan(ui.plan, rules);
    if (!check.valid || !check.priceable) {
      return {
        height: () => 180,
        draw(g) {
          g.frame();
          g.text(check.valid ? "Sin datos para valorar este plan" : "Plan no válido",
            g.width / 2, g.height / 2, { align: "center", color: g.t.text3 });
        },
      };
    }
    const values = cumulative();
    const final = values[values.length - 1];
    return linesSpec({
      series: [{
        id: "delta", label: "Δ acumulado", highlight: true,
        color: final <= 0 ? "#46c46a" : "#e2544a",
        points: values.map((y, i) => ({ x: i + 1, y })),
      }],
      yLabel: "Δ acumulado vs estrategia real (s)",
      xLabel: "Vuelta",
      yFormat: (v) => `${v > 0 ? "+" : ""}${v.toFixed(0)}`,
      xFormat: (v) => String(Math.round(v)),
      zeroLine: true,
      tooltip: ({ x }) => tipHtml(`Vuelta ${x}`, final <= 0 ? "#46c46a" : "#e2544a", [
        ["Δ acumulado", `${values[x - 1] > 0 ? "+" : ""}${num(values[x - 1], 2)} s`],
        ["Interpretación", values[x - 1] < 0 ? "tu plan va ganando" : "tu plan va perdiendo"],
      ], "Modelado"),
    });
  }
}
