/* ==========================================================================
   RITMO
   --------------------------------------------------------------------------
   Answers "who is actually fast". The distribution comes first because a single
   best lap is the least informative number in a session; the consistency
   scatter, the lap progression and the long runs then explain the shape of it.
   ========================================================================== */

import { el, mount } from "../dom.js";
import { api } from "../api.js";
import { state, exportContext } from "../state.js";
import { withState, emptyState } from "../ui/states.js";
import { chartCard } from "../ui/card.js";
import { tableCard, driverCell, textCell } from "../ui/table.js";
import { segmented, compoundFilter, driverSelector, legend } from "../ui/controls.js";
import { createChart } from "../charts/engine.js";
import { spreadSpec } from "../charts/spread.js";
import { scatterSpec } from "../charts/scatter.js";
import { rankingSpec } from "../charts/ranking.js";
import { progressionSpec, CATEGORY_STYLE } from "../charts/progression.js";
import { stintTraceSpec } from "../charts/stintTrace.js";
import { stats as computeStats } from "../stats.js";
import { DASH, lapTime, delta, num, pct, isNum, readable, compoundColor, compoundLabel, compoundShort } from "../format.js";

export async function renderPace(target, { trackChart }) {
  return withState(target, async () => {
    const data = await api.pace(state.base);
    return build(data, trackChart);
  }, { steps: ["Descargando vueltas", "Filtrando vueltas representativas", "Calculando distribuciones"] });
}

function build(data, trackChart) {
  const root = el("div");
  root.append(el("div.section-head",
    el("div",
      el("h2", {}, "Ritmo"),
      el("p.lede", {}, "No solo quién dio la vuelta más rápida, sino cómo se comporta cada coche vuelta tras vuelta.")),
    el("div.rule")));

  root.append(paceDistributionCard(data, trackChart).node);
  root.append(consistencyCard(data, trackChart).node);
  root.append(progressionCard(data, trackChart).node);

  // A race gets the fuel-corrected pace ranking: over a full race the fuel
  // effect dominates the raw median, so removing it is what makes two cars
  // comparable.
  if (state.kind === "race") {
    const truePaceSlot = el("div");
    root.append(truePaceSlot);
    loadTruePace(truePaceSlot, trackChart);
  }

  // Long runs load on demand: they are a second request and not every session
  // has them, so the section only appears when there is something to show.
  const longRunSlot = el("div");
  root.append(longRunSlot);
  loadLongRuns(longRunSlot, trackChart);

  return root;
}

/* ========================================================================== */
/* 1 · Pace distribution                                                       */
/* ========================================================================== */
function paceDistributionCard(data, trackChart) {
  const driverMeta = new Map(data.drivers.map((d) => [d.driver, d]));
  const allLaps = new Map((data.progression || []).map((d) => [d.driver, d.laps]));
  const available = data.compoundsUsed?.length ? data.compoundsUsed : ["SOFT", "MEDIUM", "HARD"];

  const ui = {
    view: "drivers",
    axis: "absolute",
    sort: "median",
    scope: "clean",
    laps: false,
    compounds: [...available],
  };

  const card = chartCard({
    id: "pace-distribution",
    title: "Distribución de ritmo",
    filename: "distribucion-ritmo",
    methodology: {
      ...data.methodology,
      calculation: "Por piloto (o equipo, agrupando las vueltas de ambos coches) se ordena la muestra de vueltas representativas y se leen la mediana, la mejor vuelta y el 50 % central: el tramo entre el percentil 25 y el percentil 75. El listado se ordena por mediana y la diferencia se mide contra la mejor mediana de la sesión, no contra la vuelta más rápida.",
      assumptions: "La mediana describe el ritmo típico y es insensible a una vuelta arruinada; el 50 % central describe lo repetible que es ese ritmo.",
    },
    context: () => exportContext(),
    // The CSV is the view, not a fixed dump: the ranking when the ranking is on
    // screen, every lap when the laps are.
    csv: () => (ui.laps
      ? currentRows().flatMap((row) => row.points.map((pt) => ({
        grupo: row.label,
        equipo: row.team || "",
        vuelta: pt.payload.lap,
        tiempo_s: pt.payload.seconds,
        delta_mejor_sesion_s: isNum(pt.payload.seconds) ? +(pt.payload.seconds - data.sessionBest).toFixed(3) : "",
        compuesto: pt.payload.compound || "",
        vida_neumatico_vueltas: pt.payload.tyreAge ?? "",
        categoria: pt.payload.category || "representativa",
      })))
      : summaryRows().map((row) => ({
        grupo: row.label,
        equipo: row.team || "",
        mediana_s: row.median,
        mediana_texto: lapTime(row.median),
        delta_vs_mejor_mediana_s: row.deltaMedian,
        mejor_vuelta_s: row.best,
        mejor_vuelta_texto: lapTime(row.best),
        percentil25_s: row.p25,
        percentil75_s: row.p75,
        variacion_central_s: row.spread,
        vueltas: row.n,
      }))),
  });

  const chartBox = el("div.chart");
  const legendBox = el("div");
  card.setBody(chartBox, legendBox);

  const chart = trackChart(createChart(chartBox, buildSpec()));
  card.setChart(chart, buildSpec);

  card.setControls([
    segmented({
      label: "Vista",
      options: [{ value: "drivers", label: "Pilotos" }, { value: "teams", label: "Equipos" }],
      value: ui.view,
      onChange: (v) => { ui.view = v; refresh(); },
    }),
    segmented({
      label: "Eje",
      options: [
        { value: "absolute", label: "Tiempo" },
        { value: "delta", label: "Δ a la mejor", title: "Diferencia respecto a la vuelta más rápida de la sesión" },
      ],
      value: ui.axis,
      onChange: (v) => { ui.axis = v; refresh(); },
    }),
    segmented({
      label: "Orden",
      options: [
        { value: "median", label: "Mediana" },
        { value: "best", label: "Mejor vuelta" },
        { value: "name", label: "Piloto" },
        { value: "team", label: "Equipo" },
      ],
      value: ui.sort,
      onChange: (v) => { ui.sort = v; refresh(); },
    }),
    segmented({
      label: "Vueltas",
      options: [
        { value: "clean", label: "Representativas", title: "Filtro estándar: sin box, anuladas, banderas ni vueltas fuera de ritmo" },
        { value: "all", label: "Todas" },
      ],
      value: ui.scope,
      onChange: (v) => { ui.scope = v; refresh(); },
    }),
    segmented({
      label: "Vueltas individuales",
      options: [
        { value: "off", label: "Ocultar" },
        { value: "on", label: "Mostrar", title: "Cada vuelta como un punto, coloreada por compuesto" },
      ],
      value: "off",
      onChange: (v) => { ui.laps = v === "on"; refresh(); },
    }),
    compoundFilter({
      available,
      selected: ui.compounds,
      onChange: (list) => { ui.compounds = list; refresh(); },
    }),
  ]);

  refresh();
  return card;

  /* ---- data shaping ---- */
  function lapsFor(driver) {
    if (ui.scope === "clean") return driverMeta.get(driver)?.laps || [];
    // "Todas" keeps every timed lap except pit in/out laps: a pit lap's time is
    // the pit lane, not the car's pace, so it would only distort the axis.
    return (allLaps.get(driver) || []).filter((l) => !l.pit);
  }

  function currentRows() {
    const compounds = new Set(ui.compounds);
    const keep = (lap) => !lap.compound || compounds.has(String(lap.compound).toUpperCase());

    let groups;
    if (ui.view === "teams") {
      const byTeam = new Map();
      for (const d of data.drivers) {
        if (!d.team) continue;
        const bucket = byTeam.get(d.team) || { id: d.team, label: d.team, team: d.team, color: d.color, drivers: [], laps: [] };
        bucket.drivers.push(d.driver);
        bucket.laps.push(...lapsFor(d.driver).filter(keep));
        byTeam.set(d.team, bucket);
      }
      groups = [...byTeam.values()].map((b) => ({ ...b, sublabel: b.drivers.join(" / ") }));
    } else {
      groups = data.drivers.map((d) => ({
        id: d.driver, label: d.driver, team: d.team, color: d.color,
        styleIndex: d.styleIndex, laps: lapsFor(d.driver).filter(keep),
      }));
    }

    const rows = [];
    for (const group of groups) {
      const values = group.laps.map((l) => l.seconds).filter(isNum);
      if (values.length < 1) continue;
      const s = computeStats(values);
      rows.push({
        ...group,
        stats: s,
        points: group.laps.filter((l) => isNum(l.seconds)).map((l) => ({
          value: l.seconds,
          color: l.compound ? compoundColor(l.compound) : null,
          payload: l,
        })),
      });
    }
    return rows;
  }

  /** The ranking itself: one row per driver or team, in display order. */
  function summaryRows() {
    const rows = currentRows().map((row) => ({
      id: row.id,
      label: row.label,
      team: row.team,
      color: row.color,
      styleIndex: row.styleIndex,
      teamMates: row.sublabel,
      median: row.stats.median,
      best: row.stats.min,
      p25: row.stats.q1,
      p75: row.stats.q3,
      spread: +(row.stats.q3 - row.stats.q1).toFixed(3),
      n: row.stats.n,
      points: row.points,
    }));
    rows.sort((a, b) => {
      if (ui.sort === "best") return a.best - b.best;
      if (ui.sort === "name") return a.label.localeCompare(b.label);
      if (ui.sort === "team") return (a.team || "").localeCompare(b.team || "") || a.label.localeCompare(b.label);
      return a.median - b.median;
    });
    // The reference is the best MEDIAN, not the best lap: the column says
    // "vs mejor mediana", so that is what it has to be measured against.
    const bestMedian = Math.min(...rows.map((r) => r.median));
    for (const row of rows) row.deltaMedian = +(row.median - bestMedian).toFixed(3);
    return rows;
  }

  function buildSpec() {
    const rows = summaryRows();
    const toAxis = (v) => (ui.axis === "delta" ? v - data.sessionBest : v);

    // With "Todas" the axis would be dominated by cool-down laps, so the visible
    // range is trimmed to the bulk of the data and the count left outside is
    // reported rather than silently dropped.
    let domain = null;
    let outside = 0;
    if (ui.scope === "all" && ui.laps) {
      const values = rows.flatMap((r) => r.points.map((pt) => pt.value)).sort((a, b) => a - b);
      if (values.length > 10) {
        const hi = values[Math.floor(values.length * 0.97)];
        outside = values.filter((v) => v > hi).length;
        domain = [toAxis(values[0]) - 0.2, toAxis(hi) + 0.2];
      }
    }

    const specRows = rows.map((row) => ({
      id: row.id,
      label: row.label,
      sublabel: ui.view === "teams" ? `${row.teamMates} · ${row.n} v` : `${row.n} vueltas`,
      color: row.color,
      styleIndex: row.styleIndex,
      team: row.team,
      median: toAxis(row.median),
      best: toAxis(row.best),
      p25: toAxis(row.p25),
      p75: toAxis(row.p75),
      n: row.n,
      points: row.points.map((pt) => ({ ...pt, value: toAxis(pt.value) })),
      value: lapTime(row.median),
      delta: row.deltaMedian,
      raw: row,
    }));

    card.setMeta([
      `${state.meta?.sessionLabel || state.session}`,
      `${rows.reduce((a, r) => a + r.n, 0)} vueltas`,
      ui.compounds.length === available.length ? "todos los compuestos" : ui.compounds.map(compoundShort).join("+"),
      ui.scope === "clean" ? "solo representativas" : "todas las vueltas",
    ]);
    card.setNote(outside
      ? `${outside} vueltas quedan fuera de la escala visible (más lentas que el percentil 97). Siguen contando en las estadísticas.`
      : (ui.view === "teams"
        ? "En vista por equipos se agrupan las vueltas de los dos coches en una única muestra; no es la media de dos medianas."
        : "Ordenado por mediana. La diferencia de la derecha se mide contra la mejor mediana de la sesión, no contra la vuelta más rápida."));

    mount(legendBox, spreadLegend({
      bestLabel: "mejor vuelta",
      compounds: ui.laps ? available : null,
    }));

    return spreadSpec({
      rows: specRows,
      domain,
      showPoints: ui.laps,
      valueLabel: ui.axis === "delta"
        ? `Δ respecto a la vuelta rápida de la sesión (${lapTime(data.sessionBest)})`
        : "Tiempo por vuelta",
      format: (v) => (ui.axis === "delta" ? (v === 0 ? "0" : delta(v, v % 1 === 0 ? 0 : 1)) : lapTime(v, 1)),
      deltaFormat: (v) => (v === 0 ? DASH : delta(v)),
      reference: ui.axis === "delta"
        ? { value: 0, label: "mejor vuelta" }
        : { value: data.sessionBest, label: "mejor vuelta" },
      tooltip: (payload) => (payload.kind === "lap" ? lapTooltip(payload) : rowTooltip(payload)),
    });
  }

  function refresh() {
    chart.update(buildSpec());
  }

  function lapTooltip({ row, point }) {
    const lap = point.payload;
    const rows = [
      ["Vuelta", lap.lap ?? DASH],
      ["Tiempo", lapTime(lap.seconds)],
      ["Δ mejor sesión", delta(lap.seconds - data.sessionBest)],
      ["Compuesto", lap.compound ? compoundLabel(lap.compound) : DASH],
      ["Vida neumático", isNum(lap.tyreAge) ? `${Math.round(lap.tyreAge)} vueltas` : DASH],
    ];
    if (lap.personalBest != null) rows.push(["Mejor personal", lap.personalBest ? "Sí" : "No"]);
    const flags = [];
    if (lap.neutral) flags.push("SC / VSC / roja");
    if (lap.yellow) flags.push("Bandera amarilla");
    if (lap.deleted) flags.push("Vuelta anulada");
    if (lap.category && lap.category !== "clean") flags.push(CATEGORY_STYLE[lap.category]?.label);
    return tipHtml(row.label, row.color, rows, flags.filter(Boolean).join(" · ") || "Pista verde");
  }

  function rowTooltip({ row }) {
    const r = row.raw;
    return tipHtml(row.label, row.color, [
      ["Mediana", lapTime(r.median)],
      ["Δ vs mejor mediana", r.deltaMedian === 0 ? "referencia" : delta(r.deltaMedian)],
      ["Mejor vuelta", lapTime(r.best)],
      ["50 % central", `${lapTime(r.p25, 3)} – ${lapTime(r.p75, 3)}`],
      ["Variación central", `${num(r.spread, 3)} s`],
      ["Vueltas", r.n],
    ], row.sublabel);
  }
}

/** The three marks, explained once, in the same words in every spread chart. */
export function spreadLegend({ bestLabel = "mejor", compounds = null, spreadLabel = "50 % central de las vueltas" } = {}) {
  return legend([
    { color: "#f2f5f8", label: "● mediana", round: true },
    { color: "#f2f5f8", label: `◆ ${bestLabel}` },
    { color: "#aab3c0", label: `— ${spreadLabel}`, line: true },
    ...(compounds || []).map((c) => ({ color: compoundColor(c), label: compoundLabel(c), round: true })),
  ]);
}

/* ========================================================================== */
/* 2 · Peak pace vs consistency                                                */
/* ========================================================================== */
function consistencyCard(data, trackChart) {
  const ui = { view: "drivers" };
  const card = chartCard({
    id: "consistency",
    title: "Ritmo punta frente a consistencia",
    filename: "ritmo-punta-consistencia",
    methodology: {
      source: "Vueltas representativas de la sesión.",
      filtering: "Mismo filtro que la distribución de ritmo. Se necesitan al menos 3 vueltas por piloto o equipo.",
      calculation: "Eje X — déficit de ritmo: cuánto se aleja la mejor vuelta del piloto de la más rápida de la sesión, en segundos. Eje Y — variación de ritmo: la anchura del 50 % central de sus vueltas, calculada como percentil 75 − percentil 25, una medida de dispersión robusta que no se destruye por una sola vuelta arruinada. Las líneas discontinuas marcan la mediana de la parrilla en cada eje y dividen el gráfico en cuatro cuadrantes.",
      assumptions: "La variación describe el conjunto de vueltas representativas de la sesión, no la consistencia del piloto en abstracto.",
      limitations: "En libres, un programa con muchas vueltas de alta carga de combustible aumenta la dispersión sin que el coche sea menos consistente.",
    },
    context: () => exportContext(),
    csv: () => rowsFor().map((r) => ({
      grupo: r.label, equipo: r.team,
      deficit_ritmo_s: r.peak,
      variacion_ritmo_s: r.consistency,
      mediana_s: r.median, mejor_vuelta_s: r.best,
      desviacion_tipica_s: r.std, vueltas: r.n,
    })),
  });

  const box = el("div.chart");
  card.setBody(box, legend([
    { color: "#aab3c0", label: "líneas discontinuas = mediana de la parrilla" },
    { color: "#46d5c8", label: "forma del marcador = compañero de equipo", round: true },
  ]));

  const chart = trackChart(createChart(box, spec()));
  card.setChart(chart, spec);
  card.setControls([
    segmented({
      label: "Vista",
      options: [{ value: "drivers", label: "Pilotos" }, { value: "teams", label: "Equipos" }],
      value: ui.view,
      onChange: (v) => { ui.view = v; chart.update(spec()); },
    }),
  ]);
  return card;

  function rowsFor() {
    return (ui.view === "teams" ? data.consistency.teams : data.consistency.drivers) || [];
  }

  function spec() {
    const rows = rowsFor();
    const axes = ui.view === "teams" ? data.consistency.teamsAxes : data.consistency.driversAxes;
    card.setMeta([`${rows.length} ${ui.view === "teams" ? "equipos" : "pilotos"}`, "variación del 50 % central"]);
    if (!rows.length) {
      return {
        height: () => 200,
        draw(g) { g.frame(); g.text("Sin muestras suficientes", g.width / 2, g.height / 2, { align: "center", color: g.t.text3 }); },
      };
    }
    return scatterSpec({
      points: rows.map((r) => ({
        id: r.id, label: r.label, color: r.color, styleIndex: r.styleIndex,
        x: r.peak, y: r.consistency, payload: r,
      })),
      // Both axes measure a shortfall, so both read "less is better" — and the
      // sub-labels say so rather than leaving the reader to infer it. Only Y is
      // flipped, to put the more consistent cars at the top.
      invertY: true,
      xLabel: "Déficit de ritmo (s)",
      xSubLabel: "← menor es mejor",
      yLabel: "Variación de ritmo (s)",
      ySubLabel: "↑ mayor consistencia",
      xFormat: (v) => delta(v, 1),
      yFormat: (v) => num(v, 2),
      quadrants: axes ? {
        x: axes.peakMedian, y: axes.consistencyMedian,
        corners: {
          topLeft: "rápido + consistente",
          topRight: "consistente",
          bottomLeft: "rápido + variable",
          bottomRight: "variable",
        },
      } : null,
      tooltip: (point) => {
        const r = point.payload;
        return tipHtml(r.label, r.color, [
          ["Mejor vuelta", lapTime(r.best)],
          ["Mediana", lapTime(r.median)],
          ["Déficit de ritmo", delta(r.peak)],
          ["Variación de ritmo", `${num(r.consistency, 3)} s`],
          ["Desv. típica", r.std != null ? `${num(r.std, 3)} s` : DASH],
          ["Vueltas", r.n],
        ], r.team && r.team !== r.label ? r.team : null);
      },
    });
  }
}

/* ========================================================================== */
/* 3 · Lap progression + track evolution                                      */
/* ========================================================================== */
function progressionCard(data, trackChart) {
  const drivers = data.progression || [];
  const ranked = data.drivers.map((d) => d.driver);
  const ui = {
    x: "lap",
    scope: "all",
    envelope: true,
    selected: ranked.slice(0, 6),
  };

  const card = chartCard({
    id: "lap-progression",
    title: "Progresión de la sesión",
    filename: "progresion-vueltas",
    methodology: {
      source: "Todas las vueltas cronometradas de la sesión.",
      filtering: "No se oculta ninguna vuelta: cada una se dibuja con el estilo de su categoría (representativa, fuera de ritmo, box, bandera amarilla, SC/VSC, anulada).",
      calculation: "La envolvente roja es la mejor vuelta acumulada de la sesión en cada momento. La línea de evolución de pista compara la mejor vuelta de la primera ventana temporal con la mejor de la sesión, en ventanas de igual duración.",
      assumptions: "El color del punto indica el compuesto montado en esa vuelta según el timing.",
      limitations: "La evolución de pista solo se calcula si hay suficientes vueltas limpias repartidas en el tiempo; en sesiones cortas o interrumpidas no se muestra.",
    },
    context: () => exportContext(),
    csv: () => visibleSeries().flatMap((s) => s.laps.map((l) => ({
      piloto: s.driver, vuelta: l.lap, minuto: l.minute, tiempo: l.seconds,
      compuesto: l.compound || "", categoria: l.category,
    }))),
  });

  const box = el("div.chart");
  card.setBody(box, legend([
    { color: "#f2f5f8", label: "vuelta representativa", round: true },
    { color: "#838b96", label: "fuera de ritmo / box / bandera", round: true },
    { color: "#e10600", label: "mejor vuelta acumulada", line: true },
    { color: "#46d5c8", label: "evolución de pista", line: true, dash: true },
  ]));

  const chart = trackChart(createChart(box, spec()));
  card.setChart(chart, spec);

  card.setControls([
    segmented({
      label: "Eje X",
      options: [{ value: "lap", label: "Vuelta" }, { value: "minute", label: "Minuto de sesión" }],
      value: ui.x,
      onChange: (v) => { ui.x = v; chart.update(spec()); },
    }),
    segmented({
      label: "Vueltas",
      options: [{ value: "all", label: "Todas" }, { value: "clean", label: "Solo representativas" }],
      value: ui.scope,
      onChange: (v) => { ui.scope = v; chart.update(spec()); },
    }),
    driverSelector({
      drivers: data.drivers.map((d) => ({ driver: d.driver, team: d.team, color: d.color, styleIndex: d.styleIndex })),
      selected: ui.selected,
      onChange: (list) => { ui.selected = list; chart.update(spec()); },
    }),
  ]);
  return card;

  function visibleSeries() {
    const set = new Set(ui.selected);
    return drivers.filter((d) => set.has(d.driver));
  }

  function spec() {
    const series = visibleSeries().map((d) => ({
      id: d.driver, label: d.driver, color: d.color, styleIndex: d.styleIndex,
      laps: d.laps
        .filter((l) => isNum(l.seconds) && (ui.scope === "all" || l.category === "clean"))
        .map((l) => ({
          x: ui.x === "lap" ? l.lap : l.minute,
          value: l.seconds,
          category: l.category,
          color: l.compound ? compoundColor(l.compound) : d.color,
          driver: d.driver,
          payload: l,
        }))
        .filter((l) => isNum(l.x)),
    }));

    // Running session best across the drivers shown.
    const flat = series.flatMap((s) => s.laps.filter((l) => l.category === "clean"))
      .sort((a, b) => a.x - b.x);
    let best = Infinity;
    const envelope = [];
    for (const lap of flat) {
      if (lap.value < best) { best = lap.value; envelope.push({ x: lap.x, value: best }); }
    }
    if (envelope.length) envelope.push({ x: flat[flat.length - 1].x, value: best });

    const evo = data.evolution;
    let trend = null;
    if (evo && ui.x === "minute" && evo.windows.length >= 3) {
      trend = {
        from: { x: evo.windows[0].minute, value: evo.windows[0].best },
        to: { x: evo.windows[evo.windows.length - 1].minute, value: Math.min(...evo.windows.map((w) => w.best)) },
      };
    }

    card.setMeta([
      `${series.length} pilotos`,
      `${series.reduce((a, s) => a + s.laps.length, 0)} vueltas`,
      evo ? `evolución ${delta(-evo.improvementSec, 2)} s` : null,
    ]);
    card.setNote(evo
      ? `Evolución de pista estimada: ${num(evo.improvementSec, 2)} s (${pct(evo.improvementPct)}) entre la primera ventana de la sesión y el mejor momento.`
      : null);

    return progressionSpec({
      series,
      envelope: ui.envelope ? envelope : null,
      trend,
      yLabel: "Tiempo por vuelta",
      xLabel: ui.x === "lap" ? "Vuelta" : "Minuto de sesión",
      format: (v) => lapTime(v, 1),
      xFormat: (v) => String(Math.round(v)),
      tooltip: ({ lap, series: s }) => {
        const l = lap.payload;
        return tipHtml(s.label, s.color, [
          ["Vuelta", l.lap ?? DASH],
          ["Tiempo", lapTime(l.seconds)],
          ["Δ mejor sesión", delta(l.seconds - data.sessionBest)],
          ["Compuesto", l.compound ? compoundLabel(l.compound) : DASH],
          ["Vida neumático", isNum(l.tyreAge) ? `${Math.round(l.tyreAge)}` : DASH],
        ], CATEGORY_STYLE[l.category]?.label);
      },
    });
  }
}

/* ========================================================================== */
/* Fuel-corrected race pace                                                    */
/* ========================================================================== */
async function loadTruePace(slot, trackChart) {
  let data;
  try {
    data = await api.truePace(state.base);
  } catch {
    return;                                  // not a race, or too few clean laps
  }
  if (!data.drivers?.length) return;

  const card = chartCard({
    id: "true-pace",
    title: "Ritmo corregido por combustible",
    filename: "ritmo-corregido",
    methodology: {
      source: "Tiempos por vuelta de la carrera (FastF1).",
      filtering: "Solo vueltas precisas fuera de los ciclos de parada. Se necesitan al menos 5 por piloto.",
      calculation: `Cada vuelta se lleva al nivel de combustible del final de carrera restando ${num(data.fuelPerLap, 3)} s por cada vuelta que quedaba. El coeficiente se ajusta con la tendencia mediana de los propios pilotos de esta carrera. Después se toma una mediana recortada, que descarta las vueltas arruinadas por tráfico.`,
      assumptions: "Se asume que el efecto del combustible es lineal y común a todos los coches.",
      limitations: "Es una estimación MODELADA, no un tiempo observado. No corrige el tráfico, el Safety Car ni el desgaste del neumático.",
    },
    context: () => exportContext(),
    csv: () => data.drivers.map((d) => ({
      piloto: d.driver, equipo: d.team, ritmoCorregido: d.truePace,
      medianaBruta: d.rawMedian, diferencia: d.gap, vueltas: d.laps,
    })),
  });

  const box = el("div.chart");
  card.setBody(box);
  card.setMeta([
    `${data.drivers.length} pilotos`,
    `${num(data.fuelPerLap, 3)} s/vuelta de combustible`,
    `${data.totalLaps} vueltas`,
  ]);
  card.setNote("Estimación modelada: no es un tiempo que nadie haya marcado. Sirve para comparar coches, no para leer un crono.");

  const truePaceSpec = () =>rankingSpec({
    rows: data.drivers.map((d) => ({
      id: d.driver, label: d.driver, team: d.team, color: d.color,
      value: d.truePace, delta: d.gap, payload: d,
    })),
    axisLabel: "Ritmo corregido por combustible",
    format: (v) => lapTime(v, 3),
    deltaFormat: (v) => (v === 0 ? "referencia" : delta(v)),
    tooltip: (row) => tipHtml(row.label, row.color, [
      ["Ritmo corregido", lapTime(row.payload.truePace)],
      ["Mediana bruta", lapTime(row.payload.rawMedian)],
      ["Diferencia al mejor", delta(row.payload.gap)],
      ["Vueltas usadas", row.payload.laps],
    ], "Métrica modelada"),
  });
  const chart = trackChart(createChart(box, truePaceSpec()));
  card.setChart(chart, truePaceSpec);
  mount(slot,
    el("div.section-head", el("div", el("h2", {}, "Ritmo real de carrera")), el("div.rule")),
    card.node);
}

/* ========================================================================== */
/* 4 · Long runs                                                               */
/* ========================================================================== */
async function loadLongRuns(slot, trackChart) {
  let data;
  try {
    data = await api.longruns(state.base);
  } catch (error) {
    // A qualifying has no long runs by definition — that is not an error worth
    // a red box, so it renders as a short explanation instead.
    mount(slot, el("section.card",
      el("header.card-head", el("div.head-text", el("h3", {}, "Tandas largas"))),
      el("div.card-body", emptyState("Sin tandas largas", error.message))));
    return;
  }
  if (!data.stints?.length) { mount(slot, el("div")); return; }
  mount(slot,
    el("div.section-head", el("div", el("h2", {}, "Tandas largas")), el("div.rule")),
    longRunCard(data, trackChart).node,
    longRunTable(data));
}

function longRunCard(data, trackChart) {
  const allDrivers = [...new Set(data.stints.map((s) => s.driver))];
  const ui = {
    mode: "trace", pace: "raw", compound: "ALL",
    // Default to the six quickest long runs: every stint at once is a texture,
    // not a comparison. The selector opens it up.
    drivers: new Set(data.stints.slice(0, 6).map((s) => s.driver)),
  };
  const compounds = [...new Set(data.stints.map((s) => s.compound).filter(Boolean))];

  const card = chartCard({
    id: "long-runs",
    title: "Tandas largas — ritmo y degradación",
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
      label: "Modo",
      options: [
        { value: "trace", label: "Trazado de tanda" },
        { value: "summary", label: "Resumen" },
      ],
      value: ui.mode,
      onChange: (v) => { ui.mode = v; chart.update(spec()); },
    }),
    segmented({
      label: "Ritmo",
      options: [
        { value: "raw", label: "Bruto", title: "Tiempos observados" },
        { value: "fuel", label: "Corregido combustible", title: "Estimación modelada" },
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
        return { driver: d, team: stint?.team, color: stint?.color, styleIndex: stint?.styleIndex };
      }),
      selected: [...ui.drivers],
      onChange: (list) => { ui.drivers = new Set(list); chart.update(spec()); },
    }),
  ]);
  return card;

  function visible() {
    return data.stints.filter((s) =>
      (ui.compound === "ALL" || s.compound === ui.compound)
      && (!ui.drivers.size || ui.drivers.has(s.driver)));
  }

  function pointsFor(stint) {
    return ui.pace === "fuel" ? stint.pointsFuelCorrected : stint.points;
  }

  function statsFor(stint) {
    return ui.pace === "fuel" ? stint.statsFuelCorrected : stint.stats;
  }

  function spec() {
    const stints = visible();
    card.setMeta([
      `${stints.length} tandas`,
      `mín. ${data.minLaps} vueltas`,
      ui.pace === "fuel" ? "ritmo corregido (modelado)" : "ritmo observado",
    ]);
    card.setNote(ui.pace === "fuel"
      ? `Modelado: se elimina el efecto del combustible suponiendo ${num(data.fuel.coefficient, 3)} s por vuelta de carga (${data.fuel.source}). No es un tiempo observado.`
      : "Cada punto es una vuelta real de la tanda. La línea discontinua es la tendencia de degradación ajustada, nunca sustituye a los datos.");

    if (!stints.length) {
      return { height: () => 180, draw(g) { g.frame(); g.text("Sin tandas con este filtro", g.width / 2, g.height / 2, { align: "center", color: g.t.text3 }); } };
    }

    if (ui.mode === "summary") {
      const rows = stints.map((s) => {
        const pts = pointsFor(s);
        const values = pts.map((pt) => pt.seconds);
        const st = statsFor(s) || computeStats(values);
        return {
          id: `${s.driver}-${s.stint}`,
          label: s.driver,
          sublabel: `${compoundShort(s.compound)} · ${s.laps} v · deg ${s.degradation != null ? delta(s.degradation, 3) : DASH}`,
          color: s.color,
          styleIndex: s.styleIndex,
          median: st.median,
          best: st.min,
          p25: st.q1,
          p75: st.q3,
          n: st.n,
          stats: st,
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
        const values = pts.map((p) => p.seconds);
        const ages = pts.map((p) => p.age);
        const fit = s.degradation != null && ui.pace === "raw"
          ? { slope: s.degradation, intercept: s.degIntercept }
          : linearFallback(ages, values);
        return {
          id: `${s.driver}-${s.stint}`,
          label: `${s.driver} ${compoundShort(s.compound)}`,
          color: s.color,
          styleIndex: s.styleIndex,
          compoundColor: s.compoundColor,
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
      tooltip: ({ stint, point }) => {
        const s = point.payload.stint;
        return tipHtml(`${s.driver} · tanda ${s.stint}`, s.color, [
          ["Vuelta", point.payload.lap],
          ["Vida neumático", `${point.payload.age}`],
          ["Tiempo", lapTime(point.value)],
          ["Compuesto", compoundLabel(s.compound)],
          ["Degradación", s.degradation != null ? `${delta(s.degradation, 3)} s/vuelta` : DASH],
        ], ui.pace === "fuel" ? "Ritmo corregido por combustible (modelado)" : null);
      },
    });
  }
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

function longRunTable(data) {
  const head = [
    { label: "Piloto", sticky: true, align: "left" },
    { label: "Equipo", align: "left" },
    { label: "Comp.", align: "left" },
    { label: "Vueltas" }, { label: "Vida" },
    { label: "Mediana" }, { label: "Media" },
    { label: "Variación central", title: "Anchura del 50 % central de las vueltas de la tanda: percentil 75 − percentil 25" },
    { label: "Deg. s/v" }, { label: "n" },
  ];
  const rows = data.stints.map((s) => [
    driverCell(s.driver, { color: s.color }),
    textCell(s.team),
    el("td", { style: { textAlign: "left" } }, compoundPill(s.compound)),
    `${s.startLap}–${s.endLap}`,
    `${num(s.ageStart, 0)}–${num(s.ageEnd, 0)}`,
    lapTime(s.stats?.median),
    lapTime(s.stats?.mean),
    num(s.stats?.iqr, 3),
    s.degradation == null ? el("td.none", {}, DASH) : delta(s.degradation, 3),
    String(s.laps),
  ]);

  return tableCard({
    id: "long-run-detail",
    title: "Detalle de tandas",
    filename: "detalle-tandas",
    methodology: data.methodology,
    context: () => exportContext(),
    head,
    rows,
    meta: [`${data.stints.length} tandas`, `mín. ${data.minLaps} vueltas limpias`],
    csv: () => data.stints.map((s) => ({
      piloto: s.driver, equipo: s.team, compuesto: s.compound,
      vuelta_inicio: s.startLap, vuelta_fin: s.endLap, vueltas: s.laps,
      vida_inicio_vueltas: s.ageStart, vida_fin_vueltas: s.ageEnd,
      mediana_s: s.stats?.median, media_s: s.stats?.mean,
      percentil25_s: s.stats?.q1, percentil75_s: s.stats?.q3,
      variacion_central_s: s.stats?.iqr,
      degradacion_s_por_vuelta: s.degradation, muestras_ajuste: s.degSamples,
    })),
    exportRows: () => data.stints.map((s) => ({
      accent: s.color,
      cells: [
        { text: s.driver, bold: true },
        { text: s.team || DASH, mono: false, dim: true },
        { text: compoundShort(s.compound) || DASH, pill: s.compound ? compoundColor(s.compound) : null },
        { text: `${s.startLap}–${s.endLap}` },
        { text: `${num(s.ageStart, 0)}–${num(s.ageEnd, 0)}` },
        { text: lapTime(s.stats?.median) },
        { text: lapTime(s.stats?.mean) },
        { text: num(s.stats?.iqr, 3) },
        { text: s.degradation == null ? DASH : delta(s.degradation, 3), dim: s.degradation == null },
        { text: String(s.laps) },
      ],
    })),
  }).node;
}

export function compoundPill(compound) {
  if (!compound) return el("span.none", {}, DASH);
  return el("span.compound-pill", {
    style: { background: compoundColor(compound) },
    title: compoundLabel(compound),
  }, compoundShort(compound));
}

/* ---------------- Shared tooltip markup ---------------- */
export function tipHtml(title, color, rows, note) {
  const esc = (v) => String(v).replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" }[c]));
  const body = rows.map(([k, v]) => `<div class="t-row"><span class="k">${esc(k)}</span><span>${esc(v)}</span></div>`).join("");
  return `<div class="t-head"><span class="bar" style="background:${readable(color)}"></span>${esc(title)}</div>${body}` +
    (note ? `<div class="t-note">${esc(note)}</div>` : "");
}
