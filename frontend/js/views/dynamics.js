/* ==========================================================================
   DYNAMICS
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

const DERIVED_NOTE = "An estimate derived from public speed and position telemetry. "
  + "It does not represent the car's internal IMU sensor data.";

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
      el("div.card-body", emptyState("Not available",
        unavailable.map((item) => `${item.label}: ${item.reason}`).join(" · ")
          || "No braking data for the selected laps."))));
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
      label: "Distance",
      title: "Braking distance",
      axis: "Metres before the corner reference",
      lede: "How many metres before the corner the brake is touched. Shorter means braking later.",
      format: (v) => `${Math.round(v)} m`,
      zeroBased: true,
      derived: false,
    },
    apex: {
      label: "Min speed",
      title: "Minimum corner speed",
      axis: "Minimum speed (km/h)",
      lede: "The lowest speed reached inside the corner.",
      format: (v) => `${Math.round(v)} km/h`,
      zeroBased: false,
      derived: false,
    },
    peakDecel: {
      label: "Deceleration",
      title: "Peak sustained deceleration",
      axis: "Peak sustained deceleration (g)",
      lede: "The highest deceleration the braking event held for at least 0.25 s, derived "
        + "from speed. It is not the deepest sample: at ~8 Hz a single sample can be "
        + "several g out.",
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
      source: "Speed and position telemetry from each driver's selected lap (FastF1).",
      filtering: "The first brake application feeding each corner is found, cut at a real throttle gap so it is not confused with the previous corner's braking.",
      calculation: "Braking distance = metres between the start of braking and the corner reference. Minimum speed = the lowest inside the corner window. Peak sustained deceleration = the deepest level the speed derivative holds for at least 0.25 s (a rolling maximum over the window, then the minimum of that), in g. An isolated single-sample spike produces no value at all.",
      assumptions: "The corner reference is the one FastF1 publishes for the circuit, the same for every driver.",
      limitations: "Derived values, not team telemetry. When the signal does not allow a metric to be computed reliably, no value is shown: it is neither estimated nor filled with a zero.",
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
      toggle.lastChild.textContent = open ? "Show technical detail" : "Hide the detail";
    },
  }, el("span.caret", {}, "▶"), el("span", {}, "Show technical detail"));

  mount(detail, brakingTable(data));
  card.setBody(box, legend(), toggle, detail);

  const chart = trackChart(createChart(box, spec()));
  card.setChart(chart, spec);
  card.setControls([
    segmented({
      label: "Metric",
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
        el("p.lede", {}, "Who brakes latest, who carries more speed to the apex and with what deceleration.")),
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
      dropped ? `${dropped} ${dropped === 1 ? "corner is" : "corners are"} left off the chart because no driver has a reliable reading; they are still in the technical detail.` : null,
      metric.derived ? DERIVED_NOTE : null,
    ].filter(Boolean).join(" "));

    if (!corners.length) {
      return {
        height: () => 180,
        draw(g) {
          g.frame();
          g.text("No reliable readings for this metric", g.width / 2, g.height / 2,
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
          ["Entry speed", isNum(c?.entry) ? `${Math.round(c.entry)} km/h` : DASH],
          ["Minimum speed", isNum(c?.apex) ? `${Math.round(c.apex)} km/h` : DASH],
          ["Peak deceleration", isNum(c?.peakDecel) ? `${c.peakDecel.toFixed(1)} g` : DASH],
        ], "Derived from speed and position");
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
    { label: "Corner", sticky: true },
    ...data.drivers.flatMap((d) => [
      { label: `${d.driver} braking` }, { label: `${d.driver} min speed` }, { label: `${d.driver} decel.` },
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
  { key: "entrySpeed", label: "Entry", unit: "km/h", digits: 0,
    title: "Speed at the first metre of the corner window" },
  { key: "minSpeed", label: "Minimum", unit: "km/h", digits: 0,
    title: "The lowest speed inside the window" },
  { key: "exitSpeed", label: "Exit", unit: "km/h", digits: 0,
    title: "Speed at the last metre of the window" },
  { key: "brakeStart", label: "Braking", unit: "m", digits: 0,
    title: "Metres BEFORE the corner reference at which the braking feeding the minimum begins" },
  { key: "brakeSeconds", label: "Brake time", unit: "s", digits: 2,
    title: "Time with the brake pedal pressed during that braking event" },
  { key: "throttleAt", label: "Throttle", unit: "m", digits: 0,
    title: "Metres relative to the corner reference where the throttle crosses 20 % and holds it for 15 m" },
  { key: "fullThrottleAt", label: "Throttle 100 %", unit: "m", digits: 0,
    title: "The same, at the 99 % threshold" },
  { key: "windowSeconds", label: "Window", unit: "s", digits: 3,
    title: "Time taken to cross the corner window" },
  { key: "deltaSeconds", label: "Δ ref", unit: "s", digits: 3,
    title: "Window time minus the same window's time in the reference series" },
];

function renderCornerTable(slot, analysis, { sync, onShowTelemetry }) {
  const { available, unavailable } = availabilityFor(analysis, "cornerTable");
  const head = el("div.section-head",
    el("div",
      el("h2", {}, "Corners"),
      el("p.lede", {}, "Each corner measured over a window that overlaps no other, so the "
        + "times can be added up without counting the same metre twice.")),
    el("div.rule"));

  if (!available.length) {
    mount(slot, head, el("section.card", el("div.card-body",
      emptyState("No corner table",
        unavailable.map((item) => `${item.label}: ${item.reason}`).join(" · ")
          || "This comparison carries no corner geometry."))));
    return;
  }

  const comparing = available.length > 1;
  const ui = { seriesId: available[0].id, corner: null };
  const seriesById = new Map(available.map((item) => [item.id, item]));
  const chosen = () => seriesById.get(ui.seriesId) || available[0];
  const rowsOf = (series) => (series?.corners || []).filter(Boolean);

  const card = chartCard({
    id: "corner-table",
    title: "Corner table",
    filename: "corner-table",
    context: () => exportContext(),
    methodology: {
      source: "FastF1 telemetry from each exactly identified lap, over the reference session's "
        + "corner geometry.",
      filtering: analysis.methodology?.cornerTable
        || "Non-overlapping corner windows, defined by the reference geometry.",
      calculation: "Entry and exit are the speed at the first and last metre of the window. The "
        + "minimum is the lowest inside it. The braking start uses the same validated detection "
        + "as the braking analysis. The delta subtracts the window time of the reference "
        + "series.",
      assumptions: "The windows come from the reference series' geometry and are applied to each "
        + "series' own distance axis, exactly as in the braking analysis. Layout differences "
        + "between seasons are reported by the compatibility block.",
      limitations: "When the minimum falls on the edge of the window there is no measurable apex "
        + "inside it, and the measurements defined \u201cafter the apex\u201d are not published. A "
        + "corner with no detected braking event has no braking start: that is missing data, not a zero.",
    },
    csv: () => available.flatMap((series) => rowsOf(series).map((row) => ({
      series_id: series.id,
      season: series.year ?? "",
      event: series.event || "",
      session: series.session || "",
      driver: series.driver,
      lap: series.lap ?? "",
      corner: row.label,
      window_start_m: row.start,
      window_end_m: row.end,
      entry_kmh: row.entrySpeed ?? "",
      minimum_kmh: row.minSpeed ?? "",
      exit_kmh: row.exitSpeed ?? "",
      apex_in_window: row.apexInWindow,
      braking_start_m_before: row.brakeStart ?? "",
      brake_time_s: row.brakeSeconds ?? "",
      brake_release_m: row.brakeRelease ?? "",
      throttle_20pct_m: row.throttleAt ?? "",
      throttle_99pct_m: row.fullThrottleAt ?? "",
      window_time_s: row.windowSeconds ?? "",
      delta_vs_reference_s: row.deltaSeconds ?? "",
    }))),
  });

  const body = el("div");
  card.setBody(body);
  if (comparing) {
    card.setControls([
      segmented({
        label: "Series",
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
      comparing ? `Δ vs ${(available[0].fullLabel || available[0].label)}` : "single series",
    ].filter(Boolean));
    card.setNote(comparing
      ? "The delta compares the SAME window across both series. An empty cell is a measurement "
        + "this lap does not support, never a zero."
      : "A single lap: every absolute measurement is there; only the delta needs a second series.");

    mount(body, dataTable({
      head: [
        { label: "Corner", sticky: true, title: "Click a row to take the telemetry to that corner" },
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
      title: `${row.start}–${row.end} m${row.apexInWindow ? "" : " · no apex inside the window"}`,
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
        ? "This is the reference series"
        : "One of the two windows could not be measured";
    }
    if (column.key === "brakeStart" || column.key === "brakeSeconds") {
      return "No braking event was detected in this window";
    }
    if (column.key === "throttleAt" || column.key === "fullThrottleAt") {
      return row.apexInWindow
        ? "The throttle does not cross the threshold and hold it inside the window"
        : "The minimum falls on the edge of the window: there is no apex to measure from";
    }
    return "Measurement not available on this lap";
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
    card.setNote(`Telemetry centred on T${row.label} · ${row.start}–${row.end} m. `
      + "The lap selection and the reference do not change.");
    if (onShowTelemetry) {
      card.setControls([
        ...(comparing ? [seriesControl()] : []),
        el("button.btn.btn-ghost", {
          type: "button", onclick: () => onShowTelemetry(),
        }, `See T${row.label} in Comparison`),
      ]);
    }
  }

  function seriesControl() {
    return segmented({
      label: "Series",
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
/* Where the time is won — deterministic, from the segment partition          */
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
    title: "Where the time is won",
    filename: "where-the-time-is-won",
    context: () => exportContext(),
    methodology: {
      source: "Transit times for each series over the lap's partition into corners and links.",
      filtering: analysis.methodology?.timeGain
        || "Segments covering the whole lap without overlapping; consecutive ones with the same winner are grouped.",
      calculation: "Each segment is won by the series with the lowest time, and the margin is the "
        + "gap to the SECOND, not to the reference \u2014 so the result does not change meaning "
        + "with whichever series is the reference. Margins of grouped segments are summed.",
      assumptions: "The segments come from the reference series' corner geometry.",
      limitations: "It describes WHERE the time was won, not why. A segment some series does not cover "
        + "is awarded to nobody and breaks the grouping. Below 5 ms the difference comes from "
        + "the interpolation, not from the driver, and is not published.",
    },
    csv: () => regions.map((region, index) => ({
      rank: index + 1,
      region: region.label,
      series_id: region.seriesId,
      driver: byId.get(region.seriesId)?.driver || "",
      season: byId.get(region.seriesId)?.year ?? "",
      lap: byId.get(region.seriesId)?.lap ?? "",
      gains_s: region.seconds,
      start_m: region.startDistance,
      end_m: region.endDistance,
      segments: region.segments.join(" + "),
    })),
  });

  const list = el("ol.time-gain");
  for (const region of regions.slice(0, 3)) {
    const series = byId.get(region.seriesId);
    list.append(el("li.time-gain-row",
      el("span.bar", { style: { background: readable(series?.color) } }),
      el("strong.region", {}, region.label),
      el("span.who", {}, nameOf(region.seriesId)),
      el("span.mono.gain", {}, `gains ${region.seconds.toFixed(3)} s`),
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
      bits.push(`Mean min speed: ${who} ${signed(entry.meanMinSpeedDelta, 1)} km/h`);
    }
    if (entry.brakingZonesComparable > 0) {
      bits.push(`Braking: ${who} brakes later in ${entry.brakesLaterIn}/${entry.brakingZonesComparable} `
        + "comparable zones");
    }
    if (bits.length) facts.append(el("div.gain-fact", {}, bits.join(" · ")));
  }

  card.setBody(
    regions.length ? list : emptyState("No publishable differences",
      "No region clears the 5 ms threshold."),
    facts);
  card.setMeta([
    `${regions.length} ${regions.length === 1 ? "region" : "regions"}`,
    summary ? `vs ${nameOf(summary.referenceSeriesId)}` : null,
  ].filter(Boolean));
  card.setNote("Where, not why. The margin is against the second fastest series in each segment, "
    + "and the segments do not overlap, so the same gain never appears twice.");
  mount(slot,
    el("div.section-head",
      el("div", el("h2", {}, "Where the time is won")),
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
      el("h2", {}, ["G forces ", el("span.badge-derived", {}, "Derived")]),
      el("p.lede", {}, "How hard and in which direction the car accelerates, derived from speed and from the curvature of the line.")),
    el("div.rule"));

  if (!withG.length) {
    return el("div", head, el("section.card", el("div.card-body",
      emptyState("No position data",
        "The selected laps carry no usable path, so lateral acceleration cannot be derived."))));
  }

  /* Selection is by STABLE SERIES ID. Keying it by driver abbreviation made
     three Alonso laps from three seasons one entry: they filtered as a set,
     drew under one name, and the chart could not be asked for just one of
     them. The abbreviation is a label, not an identity. */
  const ui = { series: withG.slice(0, 3).map((d) => d.id) };

  const card = chartCard({
    id: "gg-diagram",
    title: "G-G diagram",
    filename: "gg-diagram",
    methodology: {
      source: "Speed and position channels from the selected laps (FastF1).",
      filtering: "The same laps as the channel comparison are used; no extra telemetry is loaded.",
      calculation: "Longitudinal g = the derivative of speed with respect to time, divided by g. Lateral g = v\u00b2 \u00b7 curvature / g, with the curvature taken from the recorded line. Position is noisy and is differentiated twice, so it is smoothed before and after; the longitudinal channel takes only a light smoothing so braking peaks are not flattened.",
      assumptions: "Positive on the vertical axis is acceleration; negative is braking. The horizontal axis is a left or right turn according to the sign of the curvature.",
      limitations: DERIVED_NOTE + " Values are clipped at \u00b16 g: above that the signal is noise, not physics.",
    },
    context: () => exportContext(),
    csv: () => shown().flatMap((d) => compare.distance.map((dist, i) => ({
      series_id: d.id,
      driver: d.driver,
      season: d.year ?? "",
      lap: d.lap ?? "",
      distance_m: dist,
      g_longitudinal: d.aLong[i],
      g_lateral: d.aLat[i],
      speed_kmh: d.speed[i],
    }))),
  });

  const box = el("div.chart");
  card.setBody(box, el("div.card-note", { style: { border: 0, padding: "12px 0 0" } }, DERIVED_NOTE));
  const chart = trackChart(createChart(box, spec()));
  card.setChart(chart, spec);
  if (withG.length > 1) {
    card.setControls([
      segmented({
        label: "Laps",
        options: [
          ...withG.slice(0, 3).map((d) => ({ value: d.id, label: seriesLabel(d), title: seriesLabel(d) })),
          { value: "__all", label: `All (${withG.length})` },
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
      `${list.length} ${list.length === 1 ? "lap" : "laps"}`,
      `${compare.distance.length} samples per lap`,
      "derived",
    ]);
    card.setNote("Each point is one instant of the lap. The cloud traces the envelope of what the car actually did.");
    return ggSpec({
      series: list.map((d) => ({
        id: d.id, label: seriesLabel(d), color: d.color,
        x: d.aLat, y: d.aLong, speed: d.speed, distance: compare.distance,
      })),
      tooltip: ({ series: s, index }) => tipHtml(s.label, s.color, [
        ["Distance", `${Math.round(s.distance[index])} m`],
        ["Lateral g", `${num(s.x[index], 2)} g`],
        ["Longitudinal g", `${num(s.y[index], 2)} g`],
        ["Speed", `${Math.round(s.speed[index])} km/h`],
      ], "Derived \u00b7 not IMU telemetry"),
    });
  }

  return el("div", head, card.node);
}
