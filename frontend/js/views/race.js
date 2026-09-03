/* ==========================================================================
   CARRERA
   --------------------------------------------------------------------------
   Only ever shown for a race or a sprint. Position evolution, gaps, the story
   of the race in detected events, and a head-to-head duel between any two cars.
   ========================================================================== */

import { el } from "../dom.js";
import { api } from "../api.js";
import { state, exportContext } from "../state.js";
import { withState } from "../ui/states.js";
import { chartCard } from "../ui/card.js";
import { selectControl, driverSelector } from "../ui/controls.js";
import { createChart } from "../charts/engine.js";
import { linesSpec } from "../charts/lines.js";
import { tableCard, driverCell, textCell } from "../ui/table.js";
import { tipHtml } from "./pace.js";
import { raceTraceCard } from "./raceTrace.js";
import { DASH } from "../format.js";

export async function renderRace(target, { trackChart, navigate }) {
  return withState(target, async () => {
    /* The energy roster gates ONE button on a panel the user has not opened
       yet, and it is the slowest request on this page — around four seconds
       against a warm session. Waiting for it would hold the whole race back to
       decide the state of a control nobody is looking at, so it is started here
       and read whenever it lands. Until then the roster is simply unknown,
       which is the case Open-in already handles by allowing the navigation and
       letting Energía give the precise reason. */
    let roster = null;
    api.energyRoster(state.base)
      .then((value) => { roster = value; })
      .catch(() => { roster = null; });

    const [positions, gaps, moments, results, trace] = await Promise.all([
      api.positions(state.base),
      api.gaps(state.base).catch(() => null),
      api.keyMoments(state.base).catch(() => null),
      api.results(state.base).catch(() => null),
      api.raceTrace(state.base).catch(() => null),
    ]);

    const root = el("div");
    root.append(el("div.section-head",
      el("div",
        el("h2", {}, "Carrera"),
        el("p.lede", {}, "Cómo se decidió: posiciones vuelta a vuelta, diferencias, momentos clave y duelos directos.")),
      el("div.rule")));

    if (moments?.summary) root.append(summaryCard(moments));
    if (results?.results?.length) root.append(resultsCard(results));
    if (trace?.available) {
      const energyAvailable = (driver) => {
        const entry = (roster?.drivers || []).find((item) => item.driver === driver);
        return entry ? { available: entry.available, reason: entry.reason } : null;
      };
      root.append(raceTraceCard(trace, { navigate, energyAvailable }));
    }
    root.append(positionsCard(positions, trackChart).node);
    if (gaps?.drivers?.length) {
      root.append(gapsCard(gaps, trackChart).node);
      root.append(duelCard(gaps, trackChart).node);
    }
    if (moments?.events?.length) root.append(momentsCard(moments));

    return root;
  }, { steps: ["Descargando posiciones y tiempos", "Detectando momentos clave", "Construyendo la vista"] });
}

/* ---------------- Race summary ---------------- */
function summaryCard(moments) {
  const card = chartCard({
    id: "race-summary",
    title: "Cómo se ganó",
    filename: "como-se-gano",
    methodology: {
      source: "Posiciones por vuelta, paradas y estado de pista del timing oficial.",
      filtering: "Ninguno: el resumen se construye sobre la carrera completa.",
      calculation: "Frases plantilla rellenadas con los hechos detectados (ganador, posición de partida, paradas, periodos de bandera). No hay generación de texto libre ni interpretación.",
      assumptions: "Ninguno más allá de los que ya declaran los momentos clave.",
      limitations: "Es un resumen de lo que dicen los datos de tiempo y posición; no cubre la radio, las penalizaciones ni el contexto deportivo.",
    },
    context: () => exportContext(),
    csv: () => [{ resumen: moments.summary }],
  });
  card.setMeta(["resumen generado a partir de los datos de carrera"]);
  card.setBody(el("div", { style: { fontSize: "var(--fs-md)" } }, moments.summary));
  card.setTableExport(() => ({
    head: [{ label: "Cómo se ganó", align: "left" }],
    rows: [{ cells: [{ text: moments.summary, mono: false }] }],
  }));
  return card.node;
}

/* ---------------- Classification ---------------- */
/* Exported because the Carrera view only exists for races, and the
   classification is not a race-only fact: a qualifying session has one, and so
   does a practice session. The Overview mounts THIS card for those, rather than
   a second, weaker table living somewhere else. */
export function resultsCard(data) {
  const rows = data.results;
  /* Three session shapes, decided by what the data actually carries rather
     than by a session code. A practice session has no grid, no points and no
     classification status, and showing it those columns full of dashes — which
     is what it used to get — implies a race that everybody failed to finish. */
  const isQuali = rows.some((r) => r.q1 || r.q2 || r.q3);
  const isPractice = !isQuali
    && rows.some((r) => r.best)
    && !rows.some((r) => r.time || r.points || r.grid);

  const head = isQuali
    ? ["Pos", "Piloto", "Equipo", "Q1", "Q2", "Q3"]
    : isPractice
      ? ["Pos", "Piloto", "Equipo", "Mejor vuelta", "Gap", "Vueltas"]
      : ["Pos", "Piloto", "Equipo", "Parrilla", "Tiempo", "Puntos", "Estado"];

  const body = rows.map((r) => [
    el("td.pos", {}, r.position ?? DASH),
    driverCell(r.abbreviation, { color: r.teamColor }),
    textCell(r.team),
    ...(isQuali
      ? [r.q1, r.q2, r.q3]
      : isPractice
        ? [r.best, r.gap, r.laps]
        : [r.grid, r.time, r.points, textCell(r.status)]),
  ]);

  return tableCard({
    id: "results",
    title: "Clasificación",
    filename: "clasificacion",
    methodology: {
      source: "Clasificación oficial de la sesión vía FastF1 (Ergast para sesiones ya publicadas).",
      filtering: "Se muestran todos los pilotos inscritos, incluidos los no clasificados.",
      calculation: "Sin cálculo: son los datos publicados. En libres, donde no hay clasificación oficial, el orden se deriva de la mejor vuelta y se muestran mejor tiempo, diferencia y vueltas completadas en lugar de parrilla, puntos y estado.",
      assumptions: "Ninguno.",
      limitations: "La clasificación de una sesión recién terminada puede tardar en publicarse y aparecer incompleta.",
    },
    context: () => exportContext(),
    head: head.map((label, i) => ({ label, sticky: i === 1, align: i <= 2 ? "left" : "right" })),
    rows: body,
    meta: [data.event || "", `${rows.length} pilotos`],
    csv: () => rows.map((r) => ({
      posicion: r.position, piloto: r.abbreviation, nombre: r.driver, equipo: r.team,
      parrilla: r.grid, tiempo: r.time, puntos: r.points, estado: r.status,
      q1: r.q1, q2: r.q2, q3: r.q3,
      mejor_vuelta: r.best, gap: r.gap, vueltas: r.laps,
    })),
  }).node;
}

/* ---------------- Position evolution ---------------- */
function positionsCard(data, trackChart) {
  const selected = new Set(data.drivers.slice(0, 5).map((d) => d.driver));
  const card = chartCard({
    id: "positions",
    title: "Evolución de posiciones",
    filename: "evolucion-posiciones",
    methodology: {
      source: "Posición por vuelta del timing oficial vía FastF1.",
      filtering: "Se dibuja cada vuelta con posición publicada; un piloto retirado deja de tener línea a partir de su última vuelta.",
      calculation: "Sin cálculo derivado: es la posición registrada al cruzar la línea de meta en cada vuelta.",
      assumptions: "La posición del timing incluye los ciclos de parada, así que las oscilaciones alrededor de una parada son reales, no un error.",
      limitations: "No distingue un adelantamiento en pista de un cambio de posición por paradas.",
    },
    context: () => exportContext(),
    csv: () => data.drivers.flatMap((d) => d.points.map((p) => ({
      piloto: d.driver, vuelta: p.lap, posicion: p.position,
    }))),
  });

  const box = el("div.chart");
  card.setBody(box);
  const chart = trackChart(createChart(box, spec()));
  card.setChart(chart, spec);
  card.setControls([
    driverSelector({
      drivers: data.drivers.map((d) => ({ driver: d.driver, color: d.color })),
      selected: [...selected],
      label: "Destacar",
      onChange: (list) => { selected.clear(); list.forEach((v) => selected.add(v)); chart.update(spec()); },
    }),
  ]);
  card.setMeta([`${data.drivers.length} pilotos`, "P1 arriba"]);
  return card;

  function spec() {
    const maxPos = Math.max(...data.drivers.flatMap((d) => d.points.map((p) => p.position)));
    return linesSpec({
      series: data.drivers.map((d) => ({
        id: d.driver, label: d.driver, color: d.color,
        highlight: selected.has(d.driver),
        points: d.points.map((p) => ({ x: p.lap, y: p.position, payload: p })),
      })),
      invertY: true,
      // Clamp to the real field size: padding the axis past the last car
      // invents positions that never existed.
      yDomain: [0.4, maxPos + 0.6],
      yTicks: Array.from({ length: maxPos }, (_, i) => i + 1).filter((v) => v === 1 || v % 2 === 0),
      yLabel: "Posición",
      xLabel: "Vuelta",
      yFormat: (v) => `P${Math.round(v)}`,
      xFormat: (v) => String(Math.round(v)),
      labelEnds: true,
      tooltip: ({ x }) => {
        const rows = data.drivers
          .filter((d) => selected.has(d.driver))
          .map((d) => {
            const point = d.points.find((p) => p.lap === x);
            return [d.driver, point ? `P${point.position}` : DASH];
          });
        return tipHtml(`Vuelta ${x}`, "#46d5c8", rows.length ? rows : [["Sin pilotos destacados", ""]]);
      },
    });
  }
}

/* ---------------- Gap to leader ---------------- */
function gapsCard(data, trackChart) {
  const ui = { reference: "leader", selected: new Set(data.drivers.slice(0, 6).map((d) => d.driver)) };

  const card = chartCard({
    id: "gaps",
    title: "Diferencia acumulada",
    filename: "diferencias",
    methodology: {
      source: "Tiempo de sesión al cruzar la línea en cada vuelta, del timing oficial.",
      filtering: "Solo vueltas con tiempo de paso publicado.",
      calculation: "Diferencia = tiempo acumulado del piloto menos el de la referencia en la misma vuelta. Con referencia «líder» se usa el tiempo acumulado más bajo de esa vuelta.",
      assumptions: "Se comparan vueltas del mismo número, así que una vuelta perdida desplaza la curva.",
      limitations: "Bajo Safety Car las diferencias se comprimen artificialmente; no es un indicador de ritmo en esos tramos.",
    },
    context: () => exportContext(),
    csv: () => data.drivers.flatMap((d) => d.points.map((p) => ({
      piloto: d.driver, vuelta: p.lap, gapLider: p.gap,
    }))),
  });

  const box = el("div.chart");
  card.setBody(box);
  const chart = trackChart(createChart(box, spec()));
  card.setChart(chart, spec);

  card.setControls([
    selectControl({
      label: "Referencia",
      options: [
        { value: "leader", label: "Líder de cada vuelta" },
        ...data.drivers.map((d) => ({ value: d.driver, label: d.driver })),
      ],
      value: ui.reference,
      onChange: (v) => { ui.reference = v; chart.update(spec()); },
    }),
    driverSelector({
      drivers: data.drivers.map((d) => ({ driver: d.driver, color: d.color })),
      selected: [...ui.selected],
      label: "Destacar",
      onChange: (list) => { ui.selected = new Set(list); chart.update(spec()); },
    }),
  ]);
  return card;

  function referenceGap(lap) {
    if (ui.reference === "leader") return 0;
    const ref = data.drivers.find((d) => d.driver === ui.reference);
    return ref?.points.find((p) => p.lap === lap)?.gap ?? null;
  }

  function spec() {
    const label = ui.reference === "leader" ? "el líder" : ui.reference;
    card.setMeta([`referencia: ${label}`, `${ui.selected.size} destacados`]);
    return linesSpec({
      series: data.drivers.map((d) => ({
        id: d.driver, label: d.driver, color: d.color,
        highlight: ui.selected.has(d.driver),
        points: d.points.map((p) => {
          const ref = referenceGap(p.lap);
          return ref == null ? null : { x: p.lap, y: p.gap - ref, payload: p };
        }).filter(Boolean),
      })),
      invertY: true,
      yLabel: `Diferencia con ${label} (s)`,
      xLabel: "Vuelta",
      yFormat: (v) => `${v > 0 ? "+" : ""}${v.toFixed(0)}`,
      xFormat: (v) => String(Math.round(v)),
      zeroLine: true,
      labelEnds: true,
      tooltip: ({ x }) => {
        const rows = data.drivers
          .filter((d) => ui.selected.has(d.driver))
          .map((d) => {
            const point = d.points.find((p) => p.lap === x);
            const ref = referenceGap(x);
            return [d.driver, point && ref != null ? `${(point.gap - ref).toFixed(1)} s` : DASH];
          });
        return tipHtml(`Vuelta ${x}`, "#46d5c8", rows);
      },
    });
  }
}

/* ---------------- Race duel ---------------- */
function duelCard(data, trackChart) {
  const list = data.drivers.map((d) => d.driver);
  const ui = { a: list[0], b: list[1] };

  const card = chartCard({
    id: "race-duel",
    title: "Duelo",
    filename: "duelo",
    methodology: {
      source: "Tiempo acumulado por vuelta del timing oficial.",
      filtering: "Solo vueltas en las que ambos pilotos tienen tiempo de paso.",
      calculation: "Diferencia entre los dos pilotos vuelta a vuelta. Por encima de cero va por delante el piloto A.",
      assumptions: "Ambos han completado el mismo número de vueltas en el tramo comparado.",
      limitations: "La diferencia incluye los ciclos de parada: un salto grande suele ser una parada, no ritmo.",
    },
    context: () => exportContext(),
    csv: () => duelPoints().map((p) => ({ vuelta: p.x, diferencia: p.y })),
  });

  const box = el("div.chart");
  card.setBody(box);
  const chart = trackChart(createChart(box, spec()));
  card.setChart(chart, spec);
  card.setControls([
    selectControl({
      label: "Piloto A", options: list.map((d) => ({ value: d, label: d })), value: ui.a,
      onChange: (v) => { ui.a = v; chart.update(spec()); },
    }),
    selectControl({
      label: "Piloto B", options: list.map((d) => ({ value: d, label: d })), value: ui.b,
      onChange: (v) => { ui.b = v; chart.update(spec()); },
    }),
  ]);
  return card;

  function duelPoints() {
    const a = data.drivers.find((d) => d.driver === ui.a);
    const b = data.drivers.find((d) => d.driver === ui.b);
    if (!a || !b) return [];
    const bByLap = new Map(b.points.map((p) => [p.lap, p.gap]));
    return a.points
      .filter((p) => bByLap.has(p.lap))
      .map((p) => ({ x: p.lap, y: bByLap.get(p.lap) - p.gap }));
  }

  function spec() {
    const points = duelPoints();
    card.setMeta([`${ui.a} vs ${ui.b}`, `${points.length} vueltas comparadas`]);
    card.setNote(`Por encima de cero, ${ui.a} va por delante de ${ui.b}.`);
    const colorA = data.drivers.find((d) => d.driver === ui.a)?.color;
    return linesSpec({
      series: [{
        id: "duel", label: `${ui.a} – ${ui.b}`, color: colorA, highlight: true,
        points,
      }],
      yLabel: `Ventaja de ${ui.a} (s)`,
      xLabel: "Vuelta",
      yFormat: (v) => `${v > 0 ? "+" : ""}${v.toFixed(0)}`,
      xFormat: (v) => String(Math.round(v)),
      zeroLine: true,
      tooltip: ({ x }) => {
        const point = points.find((p) => p.x === x);
        return tipHtml(`Vuelta ${x}`, colorA, [
          ["Ventaja", point ? `${point.y > 0 ? "+" : ""}${point.y.toFixed(2)} s` : DASH],
          ["Por delante", point ? (point.y > 0 ? ui.a : ui.b) : DASH],
        ]);
      },
    });
  }
}

/* ---------------- Key moments ---------------- */
const MOMENT_LABEL = {
  sc: "Safety Car", vsc: "Virtual Safety Car", red: "Bandera roja",
  start: "Salida", overtake: "Adelantamiento", undercut: "Undercut", decisive: "Momento decisivo",
};

function momentsCard(data) {
  const clean = (text) => text.replace(/^[^\p{L}\p{N}]+/u, "");
  return tableCard({
    id: "key-moments",
    title: "Momentos clave",
    filename: "momentos-clave",
    methodology: {
      source: "Posiciones por vuelta, vueltas de parada y estado de pista del timing oficial.",
      filtering: "Se ignoran los cambios de posición durante los ciclos de parada y bajo bandera, que no son adelantamientos.",
      calculation: "Reglas deterministas: cambios de posición dentro del top 10 con el coche desplazado identificado, paradas que resultan en un cambio de orden, y periodos contiguos de SC, VSC o bandera roja.",
      assumptions: "Un cambio de posición fuera de una ventana de parada es un adelantamiento en pista.",
      limitations: "No distingue un adelantamiento de un abandono ni de una penalización cumplida.",
    },
    context: () => exportContext(),
    head: [
      { label: "Vuelta", sticky: true },
      { label: "Tipo", align: "left" },
      { label: "Qué pasó", align: "left" },
    ],
    rows: data.events.map((e) => [
      el("td.col-driver", {}, `V${e.lap}`),
      textCell(MOMENT_LABEL[e.type] || e.type),
      // The backend prefixes each event with an emoji for its own log; the UI
      // carries the type in its own column, so strip it here.
      textCell(clean(e.text)),
    ]),
    exportRows: () => data.events.map((e) => ({
      cells: [
        { text: `V${e.lap}` },
        { text: MOMENT_LABEL[e.type] || e.type, mono: false },
        { text: clean(e.text), mono: false },
      ],
    })),
    meta: [`${data.events.length} eventos detectados`, `${data.totalLaps} vueltas`],
    csv: () => data.events.map((e) => ({
      vuelta: e.lap, tipo: MOMENT_LABEL[e.type] || e.type, descripcion: clean(e.text),
    })),
    note: "Detección automática por reglas sobre los datos de vuelta: cambios de posición fuera de los ciclos de parada, paradas que resultan en un cambio de orden y periodos de bandera.",
  }).node;
}
