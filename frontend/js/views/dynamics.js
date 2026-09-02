/* ==========================================================================
   DINÁMICA
   --------------------------------------------------------------------------
   What the car is doing to the driver, and where the driver takes it from.
   Braking first, because it is where laps are won and where the differences
   between two drivers are largest; then the G-G diagram, which is the same
   information as a shape.

   Every number here is DERIVED. Neither acceleration is transmitted:
   longitudinal comes from differentiating speed, lateral from the curvature of
   the logged line. They are consistent between drivers of one session — which
   is what makes a comparison mean something — and they are not the values on
   the team's own telemetry. The badge says so on every chart.
   ========================================================================== */

import { el, mount } from "../dom.js";
import { state, exportContext } from "../state.js";
import { emptyState } from "../ui/states.js";
import { chartCard } from "../ui/card.js";
import { dataTable } from "../ui/table.js";
import { segmented } from "../ui/controls.js";
import { createChart, TYPE } from "../charts/engine.js";
import { cornerCompareSpec } from "../charts/cornerCompare.js";
import { ggSpec } from "../charts/gg.js";
import { tipHtml } from "./pace.js";
import { loadingCard } from "./driving.js";
import { availabilityFor } from "../analysisModel.js";
import { DASH, num, isNum, readable } from "../format.js";

const DERIVED_NOTE = "Estimación derivada de la telemetría pública de velocidad y trayectoria. "
  + "No representa datos de sensores IMU internos del coche.";

/**
 * @param {object} o
 *   compare  the lapcompare payload already loaded by the workspace — the G
 *            channels are in it, so nothing here loads telemetry again
 *   analysis the normalized analysis model: braking already resolved for every
 *            selected series, historical ones included
 */
export function dynamicsBlock({ trackChart, compare, analysis }) {
  const root = el("div");
  const brakingSlot = el("div");
  const ggSlot = el("div");
  root.append(brakingSlot, ggSlot);

  // Braking arrives already resolved, for every selected series including
  // historical ones. No request is made here and no lap is chosen here.
  renderBraking(brakingSlot, analysis, trackChart);
  mount(ggSlot, ggBlock(compare, trackChart));
  return root;
}

/* ========================================================================== */
/* Braking overview — three readings of the same corners                       */
/* ========================================================================== */
function renderBraking(slot, analysis, trackChart) {
  const { available, unavailable, summary } = availabilityFor(analysis, "braking");
  if (!available.length) {
    mount(slot, el("section.card",
      el("header.card-head", el("div.head-text", el("h3", {}, "Braking overview"))),
      el("div.card-body", emptyState("No disponible",
        unavailable.map((item) => `${item.label}: ${item.reason}`).join(" · ")
          || "Sin datos de frenada para las vueltas seleccionadas."))));
    return;
  }

  // Shaped as the renderer below already expects, but keyed by STABLE SERIES
  // ID and carrying the lap, so three Alonso laps cannot collapse into one.
  const data = {
    corners: (analysis.corners || []).map((corner, index) => corner.label ?? String(index + 1)),
    drivers: available.map((series) => ({
      id: series.id,
      driver: series.fullLabel || series.label || series.driver,
      abbr: series.driver,
      color: series.color,
      dashIndex: series.dashIndex,
      lap: series.lap,
      lapTime: series.lapTime,
      corners: series.braking.corners || [],
    })),
  };
  const partial = summary;
  const missing = unavailable;

  const ui = { metric: "brakePoint", drivers: data.drivers.map((d) => d.id).slice(0, 3) };

  const METRICS = {
    brakePoint: {
      label: "Distancia",
      title: "Distancia de frenada",
      axis: "Metros antes de la referencia de curva",
      lede: "Cuántos metros antes de la curva se toca el freno. Más corto es frenar más tarde.",
      format: (v) => `${Math.round(v)} m`,
      zeroBased: true,
      derived: false,
    },
    apex: {
      label: "V. mínima",
      title: "Velocidad mínima en curva",
      axis: "Velocidad mínima (km/h)",
      lede: "La velocidad más baja alcanzada dentro de la curva.",
      format: (v) => `${Math.round(v)} km/h`,
      zeroBased: false,
      derived: false,
    },
    peakDecel: {
      label: "Deceleración",
      title: "Deceleración máxima sostenida",
      axis: "Deceleración máxima sostenida (g)",
      lede: "La deceleración más alta que la frenada mantuvo durante al menos 0,25 s, "
        + "derivada de la velocidad. No es la muestra más profunda: a ~8 Hz una sola "
        + "muestra puede estar varios g fuera.",
      format: (v) => `${v.toFixed(1)} g`,
      zeroBased: true,
      derived: true,
    },
  };

  const card = chartCard({
    id: "braking-overview",
    title: "Braking overview",
    filename: "braking-overview",
    methodology: {
      source: "Telemetría de velocidad y posición de la vuelta seleccionada de cada piloto (FastF1).",
      filtering: "Se busca el primer toque de freno que alimenta cada curva, cortando en un hueco real de acelerador para no confundirlo con la frenada de la curva anterior.",
      calculation: "Distancia de frenada = metros entre el inicio de la frenada y la referencia de curva. Velocidad mínima = mínimo dentro de la ventana de la curva. Deceleración máxima sostenida = el nivel más profundo que la derivada de la velocidad mantiene durante al menos 0,25 s (máximo móvil sobre la ventana, y después el mínimo de ese), expresado en g. Un pico aislado de una muestra no produce ningún valor.",
      assumptions: "La referencia de curva es la que publica FastF1 para el circuito, igual para todos los pilotos.",
      limitations: "Valores derivados, no telemetría del equipo. Cuando la señal no permite calcular una métrica con fiabilidad no se muestra ningún valor: no se estima ni se rellena con cero.",
    },
    context: () => exportContext(),
    csv: () => data.corners.flatMap((corner, i) => data.drivers.map((d) => ({
      curva: `T${corner}`,
      piloto: d.driver,
      distancia_frenada_m: d.corners[i]?.brakePoint ?? "",
      velocidad_minima_kmh: d.corners[i]?.apex ?? "",
      deceleracion_pico_g: d.corners[i]?.peakDecel ?? "",
      velocidad_entrada_kmh: d.corners[i]?.entry ?? "",
    }))),
  });

  const box = el("div.chart");
  const detail = el("div.collapsible");
  const toggle = el("button.disclosure", {
    type: "button",
    "aria-expanded": "false",
    onclick: () => {
      const open = toggle.getAttribute("aria-expanded") === "true";
      toggle.setAttribute("aria-expanded", String(!open));
      detail.classList.toggle("open", !open);
      toggle.firstChild.textContent = open ? "▶" : "▼";
      toggle.lastChild.textContent = open ? "Ver detalle técnico" : "Ocultar el detalle";
    },
  }, el("span.caret", {}, "▶"), el("span", {}, "Ver detalle técnico"));

  mount(detail, brakingTable(data));
  card.setBody(box, legend(), toggle, detail);

  const chart = trackChart(createChart(box, spec()));
  card.setChart(chart, spec);
  card.setControls([
    segmented({
      label: "Métrica",
      options: Object.entries(METRICS).map(([value, m]) => ({ value, label: m.label, title: m.title })),
      value: ui.metric,
      onChange: (v) => { ui.metric = v; chart.update(spec()); },
    }),
    segmented({
      label: "Pilotos",
      options: [
        ...data.drivers.slice(0, 3).map((d) => ({ value: d.id, label: d.driver })),
        ...(data.drivers.length > 1 ? [{ value: "__all", label: "Comparar" }] : []),
      ],
      value: ui.drivers.length > 1 ? "__all" : ui.drivers[0],
      onChange: (v) => {
        ui.drivers = v === "__all" ? data.drivers.map((d) => d.id).slice(0, 3) : [v];
        chart.update(spec());
      },
    }),
  ]);
  mount(slot,
    el("div.section-head",
      el("div",
        el("h2", {}, "Frenada"),
        el("p.lede", {}, "Quién frena más tarde, quién lleva más velocidad al vértice y con qué deceleración.")),
      el("div.rule")),
    card.node);

  function shown() {
    // Selection is by stable series ID: the visible name is a label, and three
    // Alonso laps share a driver but never an id.
    return data.drivers.filter((d) => ui.drivers.includes(d.id));
  }

  function spec() {
    const metric = METRICS[ui.metric];
    const list = shown();

    // One row per corner, drivers inside it. A corner where NOBODY has a
    // reliable reading is dropped rather than drawn as a row of "sin dato" —
    // the technical table below still carries it.
    const corners = [];
    data.corners.forEach((corner, i) => {
      const entries = list.map((d) => ({
        id: `${corner}-${d.id}`,
        driver: d.driver,
        color: d.color,
        value: isNum(d.corners[i]?.[ui.metric]) ? d.corners[i][ui.metric] : null,
        payload: { corner, driver: d, row: d.corners[i] },
      }));
      if (entries.some((e) => Number.isFinite(e.value))) {
        corners.push({ label: `T${corner}`, entries });
      }
    });

    const dropped = data.corners.length - corners.length;
    card.setTitle(metric.title);
    card.setMeta([
      `${corners.length} curvas`,
      list.map((d) => d.driver).join(" vs "),
      metric.derived ? "derivado" : null,
    ]);
    card.setNote([
      metric.lede,
      dropped ? `${dropped} ${dropped === 1 ? "curva queda" : "curvas quedan"} fuera del gráfico porque ningún piloto tiene una lectura fiable; siguen en el detalle técnico.` : null,
      metric.derived ? DERIVED_NOTE : null,
    ].filter(Boolean).join(" "));

    if (!corners.length) {
      return {
        height: () => 180,
        draw(g) {
          g.frame();
          g.text("Sin lecturas fiables para esta métrica", g.width / 2, g.height / 2,
            { align: "center", color: g.t.text2 });
        },
      };
    }

    return cornerCompareSpec({
      corners,
      format: metric.format,
      axisLabel: metric.axis,
      zeroBased: metric.zeroBased,
      tooltip: (entry) => {
        const { corner, driver, row: c } = entry.payload;
        return tipHtml(`T${corner} · ${driver.driver}`, driver.color, [
          ["Distancia de frenada", isNum(c?.brakePoint) ? `${Math.round(c.brakePoint)} m` : DASH],
          ["Velocidad de entrada", isNum(c?.entry) ? `${Math.round(c.entry)} km/h` : DASH],
          ["Velocidad mínima", isNum(c?.apex) ? `${Math.round(c.apex)} km/h` : DASH],
          ["Deceleración pico", isNum(c?.peakDecel) ? `${c.peakDecel.toFixed(1)} g` : DASH],
        ], "Derivado de velocidad y trayectoria");
      },
    });
  }

  function legend() {
    return el("div.legend", data.drivers.map((d) => el("span.item",
      el("span.swatch.round", { style: { background: readable(d.color) } }), d.driver)));
  }
}

/** The technical table, unchanged, kept behind a disclosure. */
function brakingTable(data) {
  const head = [
    { label: "Curva", sticky: true },
    ...data.drivers.flatMap((d) => [
      { label: `${d.driver} frenada` }, { label: `${d.driver} v. mín` }, { label: `${d.driver} decel.` },
    ]),
  ];
  const cell = (value, format) => (isNum(value) ? el("td", {}, format(value)) : el("td.none", {}, DASH));
  const rows = data.corners.map((corner, index) => [
    el("td.col-driver", {}, `T${corner}`),
    ...data.drivers.flatMap((d) => {
      const row = d.corners[index];
      return [
        cell(row?.brakePoint, (v) => `${Math.round(v)} m`),
        cell(row?.apex, (v) => `${Math.round(v)} km/h`),
        cell(row?.peakDecel, (v) => `${v.toFixed(1)} g`),
      ];
    }),
  ]);
  return dataTable({ head, rows });
}

/* ========================================================================== */
/* G-G diagram                                                                 */
/* ========================================================================== */
function ggBlock(compare, trackChart) {
  const withG = (compare.drivers || []).filter((d) => d.aLong && d.aLat);
  const head = el("div.section-head",
    el("div",
      el("h2", {}, ["Fuerzas G ", el("span.badge-derived", {}, "Derivado")]),
      el("p.lede", {}, "Cuánto y en qué dirección acelera el coche, derivado de la velocidad y de la curvatura de la trazada.")),
    el("div.rule"));

  if (!withG.length) {
    return el("div", head, el("section.card", el("div.card-body",
      emptyState("Sin datos de posición",
        "Las vueltas seleccionadas no traen trayectoria utilizable, así que no se puede derivar la aceleración lateral."))));
  }

  /* Selection is by STABLE SERIES ID. Keying it by driver abbreviation made
     three Alonso laps from three seasons one entry: they filtered as a set,
     drew under one name, and the chart could not be asked for just one of
     them. The abbreviation is a label, not an identity. */
  const ui = { series: withG.slice(0, 3).map((d) => d.id) };

  const card = chartCard({
    id: "gg-diagram",
    title: "Diagrama G-G",
    filename: "diagrama-gg",
    methodology: {
      source: "Canales de velocidad y posición de las vueltas seleccionadas (FastF1).",
      filtering: "Se usan las mismas vueltas que la comparación de canales; no se carga telemetría adicional.",
      calculation: "G longitudinal = derivada de la velocidad respecto al tiempo, dividida por g. G lateral = v² · curvatura / g, donde la curvatura sale de la trazada registrada. La posición es ruidosa y se deriva dos veces, así que se suaviza antes y después; la longitudinal sólo lleva un suavizado ligero para no aplanar los picos de frenada.",
      assumptions: "Positivo en el eje vertical es aceleración; negativo, frenada. El eje horizontal es giro a izquierda o derecha según el signo de la curvatura.",
      limitations: DERIVED_NOTE + " Los valores se recortan a ±6 g: por encima de eso la señal es ruido, no física.",
    },
    context: () => exportContext(),
    csv: () => shown().flatMap((d) => compare.distance.map((dist, i) => ({
      serie_id: d.id,
      piloto: d.driver,
      temporada: d.year ?? "",
      vuelta: d.lap ?? "",
      distancia_m: dist,
      g_longitudinal: d.aLong[i],
      g_lateral: d.aLat[i],
      velocidad_kmh: d.speed[i],
    }))),
  });

  const box = el("div.chart");
  card.setBody(box, el("div.card-note", { style: { border: 0, padding: "12px 0 0" } }, DERIVED_NOTE));
  const chart = trackChart(createChart(box, spec()));
  card.setChart(chart, spec);
  if (withG.length > 1) {
    card.setControls([
      segmented({
        label: "Vueltas",
        options: [
          ...withG.slice(0, 3).map((d) => ({ value: d.id, label: seriesLabel(d), title: seriesLabel(d) })),
          { value: "__all", label: `Todas (${withG.length})` },
        ],
        value: "__all",
        onChange: (v) => {
          ui.series = v === "__all" ? withG.slice(0, 3).map((d) => d.id) : [v];
          chart.update(spec());
        },
      }),
    ]);
  }

  function shown() {
    return withG.filter((d) => ui.series.includes(d.id));
  }

  /* Human-readable, and distinct once seasons are mixed: "ALO · 2025 · V8"
     rather than three rows all called ALO. */
  function seriesLabel(series) {
    return series.fullLabel || series.label || series.driver;
  }

  function spec() {
    const list = shown();
    card.setMeta([
      `${list.length} ${list.length === 1 ? "vuelta" : "vueltas"}`,
      `${compare.distance.length} muestras por vuelta`,
      "derivado",
    ]);
    card.setNote("Cada punto es un instante de la vuelta. La nube dibuja el sobre de lo que el coche llegó a hacer.");
    return ggSpec({
      series: list.map((d) => ({
        id: d.id, label: seriesLabel(d), color: d.color,
        x: d.aLat, y: d.aLong, speed: d.speed, distance: compare.distance,
      })),
      tooltip: ({ series: s, index }) => tipHtml(s.label, s.color, [
        ["Distancia", `${Math.round(s.distance[index])} m`],
        ["G lateral", `${num(s.x[index], 2)} g`],
        ["G longitudinal", `${num(s.y[index], 2)} g`],
        ["Velocidad", `${Math.round(s.speed[index])} km/h`],
      ], "Derivado · no es telemetría IMU"),
    });
  }

  return el("div", head, card.node);
}
