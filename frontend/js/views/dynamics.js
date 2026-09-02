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
export function dynamicsBlock({ trackChart, compare, analysis, sync, onShowTelemetry }) {
  const root = el("div");
  const brakingSlot = el("div");
  const cornerSlot = el("div");
  const gainSlot = el("div");
  const ggSlot = el("div");
  root.append(brakingSlot, cornerSlot, gainSlot, ggSlot);

  // Braking arrives already resolved, for every selected series including
  // historical ones. No request is made here and no lap is chosen here.
  renderBraking(brakingSlot, analysis, trackChart);
  renderCornerTable(cornerSlot, analysis, { sync, onShowTelemetry });
  renderTimeGain(gainSlot, analysis);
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
/* Corner table — every corner, over windows that do not overlap               */
/* ========================================================================== */

/* Padding either side of a corner window when the telemetry is pointed at it.
   Enough that the approach and the exit are both on screen; normalizeRange
   still enforces the workspace's own minimum visible range underneath. */
const CORNER_ZOOM_PAD_M = 60;

const CORNER_COLUMNS = [
  { key: "entrySpeed", label: "Entrada", unit: "km/h", digits: 0,
    title: "Velocidad en el primer metro de la ventana de curva" },
  { key: "minSpeed", label: "Mínima", unit: "km/h", digits: 0,
    title: "Velocidad más baja dentro de la ventana" },
  { key: "exitSpeed", label: "Salida", unit: "km/h", digits: 0,
    title: "Velocidad en el último metro de la ventana" },
  { key: "brakeStart", label: "Frenada", unit: "m", digits: 0,
    title: "Metros ANTES de la referencia de curva en los que empieza la frenada que alimenta la mínima" },
  { key: "brakeSeconds", label: "Dur. freno", unit: "s", digits: 2,
    title: "Tiempo con el pedal de freno pisado en esa frenada" },
  { key: "throttleAt", label: "Gas", unit: "m", digits: 0,
    title: "Metros respecto a la referencia de curva donde el acelerador cruza el 20 % y lo mantiene 15 m" },
  { key: "fullThrottleAt", label: "Gas 100 %", unit: "m", digits: 0,
    title: "Lo mismo, en el umbral del 99 %" },
  { key: "windowSeconds", label: "Ventana", unit: "s", digits: 3,
    title: "Tiempo en atravesar la ventana de curva" },
  { key: "deltaSeconds", label: "Δ ref", unit: "s", digits: 3,
    title: "Tiempo de ventana menos el de la misma ventana en la serie de referencia" },
];

function renderCornerTable(slot, analysis, { sync, onShowTelemetry }) {
  const { available, unavailable } = availabilityFor(analysis, "cornerTable");
  const head = el("div.section-head",
    el("div",
      el("h2", {}, "Curvas"),
      el("p.lede", {}, "Cada curva medida sobre una ventana que no se solapa con ninguna otra, "
        + "así que los tiempos se pueden sumar sin contar dos veces el mismo metro.")),
    el("div.rule"));

  if (!available.length) {
    mount(slot, head, el("section.card", el("div.card-body",
      emptyState("Sin tabla de curvas",
        unavailable.map((item) => `${item.label}: ${item.reason}`).join(" · ")
          || "Esta comparación no trae geometría de curvas."))));
    return;
  }

  const comparing = available.length > 1;
  const ui = { seriesId: available[0].id, corner: null };
  const seriesById = new Map(available.map((item) => [item.id, item]));
  const chosen = () => seriesById.get(ui.seriesId) || available[0];
  const rowsOf = (series) => (series?.corners || []).filter(Boolean);

  const card = chartCard({
    id: "corner-table",
    title: "Tabla de curvas",
    filename: "tabla-curvas",
    context: () => exportContext(),
    methodology: {
      source: "Telemetría FastF1 de cada vuelta exactamente identificada, sobre la geometría de "
        + "curvas de la sesión de referencia.",
      filtering: analysis.methodology?.cornerTable
        || "Ventanas de curva que no se solapan, definidas por la geometría de referencia.",
      calculation: "Entrada y salida son la velocidad en el primer y el último metro de la ventana. "
        + "La mínima es la más baja dentro de ella. El inicio de frenada usa la misma detección "
        + "validada que el análisis de frenada. El delta resta el tiempo de ventana de la serie de "
        + "referencia.",
      assumptions: "Las ventanas salen de la geometría de la serie de referencia y se aplican al eje "
        + "de distancia propio de cada serie, igual que en el análisis de frenada. Las diferencias "
        + "de trazado entre temporadas las informa el bloque de compatibilidad.",
      limitations: "Cuando la mínima cae en el borde de la ventana no hay vértice medible dentro de "
        + "ella y las medidas definidas «después del vértice» no se publican. Una curva sin evento "
        + "de frenada detectado no tiene inicio de frenada: eso es un dato que falta, no un cero.",
    },
    csv: () => available.flatMap((series) => rowsOf(series).map((row) => ({
      serie_id: series.id,
      temporada: series.year ?? "",
      evento: series.event || "",
      sesion: series.session || "",
      piloto: series.driver,
      vuelta: series.lap ?? "",
      curva: row.label,
      ventana_inicio_m: row.start,
      ventana_fin_m: row.end,
      entrada_kmh: row.entrySpeed ?? "",
      minima_kmh: row.minSpeed ?? "",
      salida_kmh: row.exitSpeed ?? "",
      vertice_en_ventana: row.apexInWindow,
      inicio_frenada_m_antes: row.brakeStart ?? "",
      duracion_freno_s: row.brakeSeconds ?? "",
      suelta_freno_m: row.brakeRelease ?? "",
      gas_20pct_m: row.throttleAt ?? "",
      gas_99pct_m: row.fullThrottleAt ?? "",
      tiempo_ventana_s: row.windowSeconds ?? "",
      delta_vs_referencia_s: row.deltaSeconds ?? "",
    }))),
  });

  const body = el("div");
  card.setBody(body);
  if (comparing) {
    card.setControls([
      segmented({
        label: "Serie",
        options: available.map((series) => ({
          value: series.id,
          label: series.fullLabel || series.label || series.driver,
          title: series.fullLabel || series.label,
        })),
        value: ui.seriesId,
        onChange: (value) => { ui.seriesId = value; draw(); },
      }),
    ]);
  }
  draw();
  mount(slot, head, card.node);

  function draw() {
    const series = chosen();
    const rows = rowsOf(series);
    const columns = CORNER_COLUMNS.filter((column) => comparing || column.key !== "deltaSeconds");
    card.setMeta([
      `${rows.length} curvas`,
      series.fullLabel || series.label || series.driver,
      comparing ? `Δ vs ${(available[0].fullLabel || available[0].label)}` : "serie única",
    ].filter(Boolean));
    card.setNote(comparing
      ? "El delta compara la MISMA ventana en las dos series. Una celda vacía es una medida que "
        + "esta vuelta no soporta, nunca un cero."
      : "Una sola vuelta: las medidas absolutas están todas; sólo el delta necesita una segunda serie.");

    mount(body, dataTable({
      head: [
        { label: "Curva", sticky: true, title: "Pulsa una fila para llevar la telemetría a esa curva" },
        ...columns.map((column) => ({
          label: `${column.label}${column.unit ? ` (${column.unit})` : ""}`,
          title: column.title,
        })),
      ],
      rows: rows.map((row) => cornerRow(row, columns, series)),
    }));
  }

  function cornerRow(row, columns, series) {
    const selected = ui.corner === row.label;
    const label = el("td.col-driver.corner-cell", {
      class: selected ? "is-selected" : "",
      title: `${row.start}–${row.end} m${row.apexInWindow ? "" : " · sin vértice dentro de la ventana"}`,
    }, el("button.corner-pick", {
      type: "button",
      onclick: () => focusCorner(row),
    }, `T${row.label}`, row.apexInWindow ? null : el("span.micro", {}, "·")));
    return [label, ...columns.map((column) => valueCell(row, column, series))];
  }

  function valueCell(row, column, series) {
    const value = row[column.key];
    if (!isNum(value)) {
      return el("td.none", {
        title: reasonForCell(row, column, series),
      }, DASH);
    }
    const text = column.digits === 0 ? String(Math.round(value)) : value.toFixed(column.digits);
    // The delta is the one column where the sign carries the meaning.
    if (column.key === "deltaSeconds") {
      const cls = value < 0 ? "gain" : value > 0 ? "loss" : "";
      return el("td", { class: `delta-cell ${cls}` }, `${value > 0 ? "+" : ""}${text}`);
    }
    return el("td", {}, text);
  }

  /** Why a cell is empty, said in the cell rather than left to be guessed. */
  function reasonForCell(row, column, series) {
    if (column.key === "deltaSeconds") {
      return series.id === analysis.referenceSeriesId
        ? "Esta es la serie de referencia"
        : "Una de las dos ventanas no se pudo medir";
    }
    if (column.key === "brakeStart" || column.key === "brakeSeconds") {
      return "No se detectó ningún evento de frenada en esta ventana";
    }
    if (column.key === "throttleAt" || column.key === "fullThrottleAt") {
      return row.apexInWindow
        ? "El acelerador no cruza el umbral y lo mantiene dentro de la ventana"
        : "La mínima cae en el borde de la ventana: no hay vértice desde el que medir";
    }
    return "Medida no disponible en esta vuelta";
  }

  /** Point the shared telemetry range at one corner. Nothing else moves. */
  function focusCorner(row) {
    ui.corner = ui.corner === row.label ? null : row.label;
    draw();
    if (ui.corner === null) return;
    if (typeof sync?.setRange === "function") {
      sync.setRange([Number(row.start) - CORNER_ZOOM_PAD_M, Number(row.end) + CORNER_ZOOM_PAD_M]);
    }
    // The cursor follows so the map and the HUD point at the same corner.
    if (typeof sync?.focusDistance === "function") {
      sync.focusDistance((Number(row.start) + Number(row.end)) / 2);
    }
    card.setNote(`Telemetría centrada en T${row.label} · ${row.start}–${row.end} m. `
      + "La selección de vueltas y la referencia no cambian.");
    if (onShowTelemetry) {
      card.setControls([
        ...(comparing ? [seriesControl()] : []),
        el("button.btn.btn-ghost", {
          type: "button", onclick: () => onShowTelemetry(),
        }, `Ver T${row.label} en Comparación`),
      ]);
    }
  }

  function seriesControl() {
    return segmented({
      label: "Serie",
      options: available.map((series) => ({
        value: series.id,
        label: series.fullLabel || series.label || series.driver,
      })),
      value: ui.seriesId,
      onChange: (value) => { ui.seriesId = value; draw(); },
    });
  }
}

/* ========================================================================== */
/* Dónde se gana el tiempo — deterministic, from the segment partition         */
/* ========================================================================== */
function renderTimeGain(slot, analysis) {
  const regions = analysis.timeGain || [];
  const summary = analysis.summary;
  if (!regions.length && !summary) return;

  const byId = new Map((analysis.series || []).map((series) => [series.id, series]));
  const nameOf = (id) => {
    const series = byId.get(id);
    return series ? (series.fullLabel || series.label || series.driver) : id;
  };

  const card = chartCard({
    id: "time-gain",
    title: "Dónde se gana el tiempo",
    filename: "donde-se-gana-el-tiempo",
    context: () => exportContext(),
    methodology: {
      source: "Tiempos de tránsito de cada serie sobre la partición de la vuelta en curvas y enlaces.",
      filtering: analysis.methodology?.timeGain
        || "Tramos que cubren toda la vuelta sin solaparse; los consecutivos con el mismo ganador se agrupan.",
      calculation: "En cada tramo gana la serie con menos tiempo y el margen es la diferencia con la "
        + "SEGUNDA, no con la referencia — así el resultado no cambia de significado según cuál sea "
        + "la referencia. Los márgenes de los tramos agrupados se suman.",
      assumptions: "Los tramos salen de la geometría de curvas de la serie de referencia.",
      limitations: "Describe DÓNDE se ganó el tiempo, no por qué. Un tramo que alguna serie no cubre "
        + "no se adjudica a nadie y corta la agrupación. Por debajo de 5 ms la diferencia es del "
        + "interpolado, no del piloto, y no se publica.",
    },
    csv: () => regions.map((region, index) => ({
      puesto: index + 1,
      region: region.label,
      serie_id: region.seriesId,
      piloto: byId.get(region.seriesId)?.driver || "",
      temporada: byId.get(region.seriesId)?.year ?? "",
      vuelta: byId.get(region.seriesId)?.lap ?? "",
      gana_s: region.seconds,
      inicio_m: region.startDistance,
      fin_m: region.endDistance,
      tramos: region.segments.join(" + "),
    })),
  });

  const list = el("ol.time-gain");
  for (const region of regions.slice(0, 3)) {
    const series = byId.get(region.seriesId);
    list.append(el("li.time-gain-row",
      el("span.bar", { style: { background: readable(series?.color) } }),
      el("strong.region", {}, region.label),
      el("span.who", {}, nameOf(region.seriesId)),
      el("span.mono.gain", {}, `gana ${region.seconds.toFixed(3)} s`),
      el("span.micro.where", {}, `${Math.round(region.startDistance)}–${Math.round(region.endDistance)} m`)));
  }

  const facts = el("div.gain-facts");
  for (const entry of summary?.series || []) {
    const who = nameOf(entry.seriesId);
    const bits = [];
    if (isNum(entry.topSpeedDelta)) {
      bits.push(`Vmax: ${who} ${signed(entry.topSpeedDelta, 1)} km/h`);
    }
    if (isNum(entry.meanMinSpeedDelta)) {
      bits.push(`Vmín media: ${who} ${signed(entry.meanMinSpeedDelta, 1)} km/h`);
    }
    if (entry.brakingZonesComparable > 0) {
      bits.push(`Frenada: ${who} frena más tarde en ${entry.brakesLaterIn}/${entry.brakingZonesComparable} `
        + "zonas comparables");
    }
    if (bits.length) facts.append(el("div.gain-fact", {}, bits.join(" · ")));
  }

  card.setBody(
    regions.length ? list : emptyState("Sin diferencias publicables",
      "Ninguna región supera el umbral de 5 ms."),
    facts);
  card.setMeta([
    `${regions.length} ${regions.length === 1 ? "región" : "regiones"}`,
    summary ? `vs ${nameOf(summary.referenceSeriesId)}` : null,
  ].filter(Boolean));
  card.setNote("Dónde, no por qué. El margen es contra la segunda serie más rápida en cada tramo, "
    + "y los tramos no se solapan, así que una misma ganancia no aparece dos veces.");
  mount(slot,
    el("div.section-head",
      el("div", el("h2", {}, "Dónde se gana el tiempo")),
      el("div.rule")),
    card.node);
}

function signed(value, digits) {
  return `${value > 0 ? "+" : ""}${value.toFixed(digits)}`;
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
