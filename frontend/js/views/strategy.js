/* ==========================================================================
   NEUMÁTICOS / ESTRATEGIA
   --------------------------------------------------------------------------
   The tyre story of a session in one place: what was fitted and when, what it
   cost to stop, how the pace decayed with tyre age, and — for a race — what a
   different plan would have been worth against a model fitted to the real laps.
   ========================================================================== */

import { el, mount } from "../dom.js";
import { api } from "../api.js";
import { state, exportContext } from "../state.js";
import { withState } from "../ui/states.js";
import { chartCard } from "../ui/card.js";
import { segmented, selectControl, legend } from "../ui/controls.js";
import { createChart } from "../charts/engine.js";
import { stintTimelineSpec } from "../charts/stintTimeline.js";
import { stintTraceSpec } from "../charts/stintTrace.js";
import { rankingSpec } from "../charts/ranking.js";
import { linearFit } from "../stats.js";
import { tipHtml } from "./pace.js";
import { DASH, lapTime, delta, num, isNum, compoundColor, compoundLabel, compoundShort, COMPOUND_ORDER } from "../format.js";

/* Practice / qualifying: what was fitted, and how it behaved. */
export async function renderTyres(target, { trackChart }) {
  return withState(target, async () => {
    const [stints, degradation] = await Promise.all([
      api.stints(state.base),
      api.degradation(state.base).catch(() => null),
    ]);
    const root = el("div");
    root.append(el("div.section-head",
      el("div",
        el("h2", {}, "Neumáticos"),
        el("p.lede", {}, "Qué compuesto llevaba cada coche en cada momento y cómo se degradó el rendimiento con la vida del neumático.")),
      el("div.rule")));
    root.append(strategyCard(stints, null, trackChart).node);
    if (degradation) root.append(degradationCard(degradation, trackChart).node);
    return root;
  }, { steps: ["Descargando tandas", "Calculando degradación"] });
}

/* Race / sprint: the full strategy picture. */
export async function renderStrategy(target, { trackChart }) {
  return withState(target, async () => {
    const [stints, pitstops, degradation, sim] = await Promise.all([
      api.stints(state.base),
      api.pitstops(state.base).catch(() => null),
      api.degradation(state.base).catch(() => null),
      api.stratsim(state.base).catch(() => null),
    ]);
    const root = el("div");
    root.append(el("div.section-head",
      el("div",
        el("h2", {}, "Estrategia"),
        el("p.lede", {}, "Plan de neumáticos, coste real de cada parada, degradación observada y qué habría pasado con otra estrategia.")),
      el("div.rule")));
    root.append(strategyCard(stints, pitstops, trackChart).node);
    if (pitstops) root.append(pitstopsCard(pitstops, trackChart).node);
    if (degradation) root.append(degradationCard(degradation, trackChart).node);
    if (sim) root.append(simulatorCard(sim));
    return root;
  }, { steps: ["Descargando tandas y paradas", "Ajustando el modelo de degradación", "Construyendo la vista"] });
}

/* ========================================================================== */
/* Stint timeline                                                              */
/* ========================================================================== */
function strategyCard(data, pitstops, trackChart) {
  const rows = data.drivers.map((d) => ({
    id: d.driver,
    label: d.driver,
    color: d.color,
    team: d.team,
    stints: d.stints,
  }));
  const totalLaps = Math.max(1, ...rows.flatMap((r) => r.stints.map((s) => s.endLap || 0)));

  const card = chartCard({
    id: "tyre-strategy",
    title: "Plan de neumáticos",
    filename: "estrategia-neumaticos",
    methodology: {
      source: "Datos de neumáticos del timing oficial de F1 (compuesto, número de tanda, vida del neumático) vía FastF1.",
      filtering: "Se muestran todas las tandas registradas, incluidas las de una sola vuelta.",
      calculation: "Cada barra abarca desde la primera hasta la última vuelta de la tanda; el color es el compuesto y la anchura, el número de vueltas.",
      assumptions: "El cambio de tanda se toma tal cual lo publica el timing.",
      limitations: "En libres una tanda puede corresponder a un programa de pruebas y no a una estrategia de carrera.",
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

  const chart = trackChart(createChart(box, stintTimelineSpec({
    rows,
    totalLaps,
    tooltip: ({ row, stint }) => tipHtml(row.label, compoundColor(stint.compound), [
      ["Compuesto", compoundLabel(stint.compound)],
      ["Vueltas", `${stint.startLap} – ${stint.endLap}`],
      ["Duración", `${stint.laps} vueltas`],
      ["Tanda", stint.stint ?? DASH],
    ]),
  })));
  card.setChart(chart);
  card.setMeta([`${rows.length} pilotos`, `${totalLaps} vueltas`]);
  return card;
}

/* ========================================================================== */
/* Pit stops                                                                   */
/* ========================================================================== */
function pitstopsCard(data, trackChart) {
  const card = chartCard({
    id: "pitstops",
    title: "Paradas en boxes",
    filename: "paradas",
    methodology: {
      source: "Tiempos de entrada y salida del pit lane del timing oficial.",
      filtering: "Se descartan paradas con tránsito fuera del rango 5–180 s (datos incoherentes o paradas bajo bandera roja).",
      calculation: "Tránsito = tiempo entre la entrada y la salida del pit lane, así que depende de la longitud del carril de cada circuito. La pérdida neta estima lo que cuesta parar frente a seguir en pista, usando un percentil bajo de las paradas observadas para evitar que el tráfico y el Safety Car la inflen.",
      assumptions: "El ranking por equipo usa la media de sus paradas.",
      limitations: "El tránsito incluye la conducción por el pit lane, no solo el cambio de ruedas: no es comparable entre circuitos.",
    },
    context: () => exportContext(),
    csv: () => data.stops.map((s) => ({
      piloto: s.driver, equipo: s.team, vuelta: s.lap, transito: s.duration,
      de: s.fromCompound, a: s.toCompound, posAntes: s.posBefore, posDespues: s.posAfter,
    })),
  });

  const box = el("div.chart");
  card.setBody(box);
  const chart = trackChart(createChart(box, rankingSpec({
    rows: data.teams.map((t) => ({
      id: t.team, label: shortTeam(t.team), team: t.team, color: t.color,
      value: t.avg, delta: t.best, payload: t,
    })),
    axisLabel: "Tránsito medio por el pit lane (s)",
    format: (v) => `${v.toFixed(1)} s`,
    deltaFormat: (v) => `mejor ${v.toFixed(1)} s`,
    tooltip: (row) => tipHtml(row.team, row.color, [
      ["Media", `${num(row.payload.avg, 1)} s`],
      ["Mejor", `${num(row.payload.best, 1)} s`],
      ["Paradas", row.payload.stops],
    ]),
  })));
  card.setChart(chart);
  card.setMeta([
    `${data.stops.length} paradas`,
    isNum(data.netLoss) ? `pérdida neta ≈ ${num(data.netLoss, 1)} s` : "pérdida neta no estimable",
  ]);
  card.setNote("Tránsito por el pit lane, no tiempo de cambio de ruedas. La pérdida neta es una estimación derivada, no una medición.");
  return card;
}

/* ========================================================================== */
/* Degradation                                                                 */
/* ========================================================================== */
function degradationCard(data, trackChart) {
  const ui = { group: "compound" };
  const compounds = Object.keys(data.compounds || {});

  const card = chartCard({
    id: "degradation",
    title: "Degradación por vida del neumático",
    filename: "degradacion",
    methodology: {
      source: "Tiempos por vuelta y vida del neumático del timing oficial.",
      filtering: "Solo vueltas marcadas como precisas por FastF1 y con compuesto y vida de neumático conocidos.",
      calculation: "Cada punto es una vuelta real. La línea es una regresión por mínimos cuadrados sobre (vida del neumático, tiempo por vuelta) y solo se dibuja con 4 muestras o más.",
      assumptions: "Se asume que la vida del neumático publicada refleja las vueltas realmente hechas con ese juego.",
      limitations: "Degradación y carga de combustible actúan a la vez y no pueden separarse solo con estos datos; en carrera el coche se aligera mientras el neumático envejece, lo que puede anular una pendiente positiva.",
    },
    context: () => exportContext(),
    csv: () => Object.entries(data.compounds).flatMap(([compound, group]) =>
      group.points.map((p) => ({ compuesto: compound, piloto: p.driver, vidaNeumatico: p.life, tiempo: p.seconds }))),
  });

  const box = el("div.chart");
  card.setBody(box, legend(compounds.map((c) => ({ color: compoundColor(c), label: compoundLabel(c), round: true }))));
  const chart = trackChart(createChart(box, spec()));
  card.setChart(chart);
  card.setControls([
    segmented({
      label: "Agrupar por",
      options: [{ value: "compound", label: "Compuesto" }, { value: "driver", label: "Piloto" }],
      value: ui.group,
      onChange: (v) => { ui.group = v; chart.update(spec()); },
    }),
  ]);
  return card;

  function spec() {
    const groups = [];
    if (ui.group === "compound") {
      for (const [compound, group] of Object.entries(data.compounds)) {
        groups.push({
          id: compound,
          label: compoundShort(compound),
          color: compoundColor(compound),
          compoundColor: compoundColor(compound),
          points: group.points.map((p) => ({ x: p.life, value: p.seconds, payload: { ...p, compound } })),
        });
      }
    } else {
      const byDriver = new Map();
      for (const [compound, group] of Object.entries(data.compounds)) {
        for (const p of group.points) {
          const bucket = byDriver.get(p.driver) || {
            id: p.driver, label: p.driver,
            color: data.driverColors?.[p.driver] || "#9aa0a6",
            compoundColor: null, points: [],
          };
          bucket.points.push({ x: p.life, value: p.seconds, payload: { ...p, compound }, compound });
          byDriver.set(p.driver, bucket);
        }
      }
      groups.push(...byDriver.values());
    }

    for (const group of groups) {
      const fit = linearFit(group.points.map((p) => p.x), group.points.map((p) => p.value), 4);
      if (fit) {
        const xs = group.points.map((p) => p.x);
        const lo = Math.min(...xs);
        const hi = Math.max(...xs);
        group.trend = {
          from: { x: lo, value: fit.intercept + fit.slope * lo },
          to: { x: hi, value: fit.intercept + fit.slope * hi },
        };
        group.slope = fit.slope;
      }
    }

    card.setMeta([
      `${groups.length} series`,
      `${groups.reduce((a, gr) => a + gr.points.length, 0)} vueltas`,
      "regresión con 4+ muestras",
    ]);

    return stintTraceSpec({
      showTrend: true,
      // Each group here is every driver's laps on that compound, not one
      // continuous run, so joining the dots would draw a meaningless zig-zag.
      connect: false,
      stints: groups,
      xLabel: "Vida del neumático (vueltas)",
      yLabel: "Tiempo por vuelta",
      format: (v) => lapTime(v, 1),
      xFormat: (v) => String(Math.round(v)),
      tooltip: ({ stint, point }) => tipHtml(
        ui.group === "compound" ? compoundLabel(point.payload.compound) : point.payload.driver,
        stint.color,
        [
          ["Piloto", point.payload.driver],
          ["Vida neumático", `${Math.round(point.x)} vueltas`],
          ["Tiempo", lapTime(point.value)],
          ["Compuesto", compoundLabel(point.payload.compound)],
          ["Pendiente", stint.slope != null ? `${delta(stint.slope, 3)} s/vuelta` : DASH],
        ]),
    });
  }
}

/* ========================================================================== */
/* Strategy simulator                                                          */
/* ========================================================================== */
function simulatorCard(model) {
  const compounds = Object.keys(model.compounds);
  const drivers = model.strategies;
  let driver = drivers[0]?.driver;
  let plan = clonePlan(drivers[0]);

  const body = el("div.card-body");
  const card = el("section.card",
    el("header.card-head",
      el("div.head-text",
        el("h3", {}, "Simulador de estrategia"),
        el("div.meta",
          el("span", {}, `${model.laps} vueltas`),
          el("span", {}, `parada ≈ ${num(model.pitLoss, 1)} s`),
          el("span", {}, `combustible ${num(model.fuelPerLap, 3)} s/vuelta`)))),
    el("div.card-controls",
      selectControl({
        label: "Comparar contra",
        options: drivers.map((d) => ({ value: d.driver, label: `${d.driver}${d.position ? ` · P${d.position}` : ""}` })),
        value: driver,
        onChange: (value) => {
          driver = value;
          plan = clonePlan(drivers.find((d) => d.driver === value));
          render();
        },
      })),
    body,
    el("div.card-note", {},
      "Modelo ajustado con las vueltas limpias reales de esta carrera: desplazamiento y degradación por compuesto más el efecto del combustible. "
      + "El ajuste es relativo al ritmo de cada piloto, así que el modelo no predice un tiempo total de carrera: solo compara dos estrategias para el mismo coche. "
      + "No incluye tráfico, Safety Car ni adelantamientos."));

  render();
  return card;

  function clonePlan(strategy) {
    if (!strategy) return [];
    return strategy.stints.map((s) => ({ compound: s.compound, laps: s.laps }));
  }

  function totalFor(stints) {
    // Sum the modelled lap times of every stint, plus a pit loss per change.
    let total = 0;
    let lap = 0;
    for (const stint of stints) {
      const spec = model.compounds[stint.compound];
      if (!spec) return null;
      for (let i = 0; i < stint.laps; i++) {
        lap += 1;
        total += spec.offset + spec.slope * (i + 1) + model.fuelPerLap * lap;
      }
    }
    return total + model.pitLoss * Math.max(0, stints.length - 1);
  }

  function render() {
    const real = drivers.find((d) => d.driver === driver);
    const realPlan = clonePlan(real);
    const realTotal = totalFor(realPlan);
    const planLaps = plan.reduce((a, s) => a + s.laps, 0);
    const planTotal = planLaps === model.laps ? totalFor(plan) : null;
    // The model is fitted on lap times demeaned per driver, so a total has no
    // absolute meaning — only the difference between two strategies for the
    // same car does. That difference is the only number published.
    const diff = planTotal != null && realTotal != null ? planTotal - realTotal : null;

    mount(body,
      el("div", { style: { display: "flex", flexDirection: "column", gap: "var(--s-3)" } },
        el("div.micro", {}, `Estrategia real de ${driver}`),
        el("div.chip-row", realPlan.map((s) => el("span.chip", { "aria-pressed": "true" },
          el("span.swatch", { style: { background: compoundColor(s.compound) } }),
          `${compoundShort(s.compound)} · ${s.laps} v`))),

        el("div.micro", { style: { marginTop: "var(--s-2)" } }, "Estrategia alternativa"),
        el("div", { style: { display: "flex", flexWrap: "wrap", gap: "var(--s-2)" } },
          plan.map((stint, index) => el("div", {
            style: {
              display: "flex", gap: "6px", alignItems: "center", padding: "6px",
              border: "1px solid var(--border)", borderRadius: "var(--r-sm)", background: "var(--surface-2)",
            },
          },
            el("select", {
              onchange: (e) => { stint.compound = e.target.value; render(); },
            }, compounds.map((c) => el("option", { value: c, selected: c === stint.compound }, compoundShort(c)))),
            el("input", {
              type: "number", min: "1", max: String(model.laps), value: String(stint.laps),
              style: { width: "62px", background: "var(--surface-3)", border: "1px solid var(--border)", borderRadius: "3px", padding: "4px" },
              onchange: (e) => { stint.laps = Math.max(1, Number(e.target.value) || 1); render(); },
            }),
            el("span.micro", {}, "vueltas"),
            plan.length > 1 ? el("button.tool-btn", {
              type: "button",
              onclick: () => { plan.splice(index, 1); render(); },
            }, "✕") : null)),
          el("button.btn.btn-ghost", {
            type: "button",
            onclick: () => { plan.push({ compound: compounds[0], laps: 10 }); render(); },
          }, "+ tanda")),

        planTotal == null
          ? el("div.notice", el("span.dot"),
            el("div", {}, `La estrategia alternativa debe sumar exactamente ${model.laps} vueltas para poder compararla. Ahora suma ${planLaps}.`))
          : el("div.kpi-grid", { style: { marginBottom: 0 } },
            el("div.kpi",
              el("div.label", {}, "Paradas"),
              el("div.value", {}, `${realPlan.length - 1} → ${plan.length - 1}`),
              el("div.note", {}, "real → alternativa")),
            el("div.kpi", { style: { borderLeftColor: diff <= 0 ? "var(--good)" : "var(--bad)" } },
              el("div.label", {},
                Math.abs(diff) < 0.05 ? "Sin diferencia" : (diff < 0 ? "Tiempo ganado" : "Tiempo perdido")),
              el("div.value", {}, `${diff >= 0 ? "+" : "−"}${Math.abs(diff).toFixed(1)} s`),
              el("span.badge-derived", {}, "modelado")),
            el("div.kpi",
              el("div.label", {}, "Vueltas"),
              el("div.value", {}, String(planLaps)),
              el("div.note", {}, `de ${model.laps}`)))));
  }
}

function shortTeam(name) {
  return String(name || "").replace(/ F1 Team$/i, "").replace(/^Scuderia /i, "").slice(0, 14);
}
