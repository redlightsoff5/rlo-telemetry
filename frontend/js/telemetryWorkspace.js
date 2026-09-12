/* Active Phase 2 telemetry workspace.
 *
 * One renderer consumes the canonical workspace model produced by either the
 * current-session GET adapter or the multi-session POST adapter.  Series IDs
 * drive every interaction; abbreviations and seasons are display metadata.
 */

import { el, mount } from "./dom.js";
import { exportContext } from "./state.js";
import { chartCard } from "./ui/card.js";
import { segmented } from "./ui/controls.js";
import { createChart, frameLoop } from "./charts/engine.js";
import { tracesSpec } from "./charts/traces.js";
import { trackMapSpec, speedRamp, deltaRamp, NEUTRAL } from "./charts/trackmap.js";
import { tipHtml } from "./views/pace.js";
import { mapCsv, raceContextBadges, telemetryCsv } from "./telemetryModel.js";
import { rememberRange, recallRange } from "./sessionMemory.js";
import {
  MIN_VISIBLE_M, ZOOM_STEP, clampIndexToRange, cornersInRange, fullRange,
  indexBoundsForRange, isFullRange, normalizeRange, panRangeByFraction,
  rangeForNewDomain, rangeLabel, rangeWidthLabel, zoomRange,
} from "./telemetryRange.js";
import { DASH, delta, num, isNum, readable } from "./format.js";

const CROWD = 4;
const CHANNEL_STORAGE = "rlo.telemetry.channels";
const SPLIT_STORAGE = "rlo.telemetry.workspaceSplit";
const MAP_MODE_STORAGE = "rlo.telemetry.mapMode";
const MAP_SUBJECT_STORAGE = "rlo.telemetry.mapSubject";
const DEFAULT_CHANNELS = ["delta", "speed", "throttle", "brake"];
const PHASE_VALUE = { braking: 0, coasting: 1, partial_throttle: 2, full_throttle: 3 };
const PHASE_LABEL = ["Freno", "Coast", "Parcial", "Gas total"];

const CHANNELS = [
  { key: "delta", label: "Delta", required: true },
  { key: "speed", label: "Velocidad", required: true },
  { key: "throttle", label: "Acelerador" },
  { key: "brake", label: "Freno" },
  { key: "gear", label: "Marcha" },
  { key: "rpm", label: "RPM" },
  { key: "drs", label: "DRS" },
  { key: "aLong", label: "G longitudinal" },
  { key: "aLat", label: "G lateral" },
  { key: "phase", label: "Fase" },
];

function readChannels() {
  try {
    const value = JSON.parse(localStorage.getItem(CHANNEL_STORAGE) || "null");
    if (Array.isArray(value)) return new Set(value);
  } catch { /* storage can be unavailable */ }
  return new Set(DEFAULT_CHANNELS);
}

function storedValue(key) {
  try { return localStorage.getItem(key); } catch { return null; }
}

function storeValue(key, value) {
  try { localStorage.setItem(key, value); } catch { /* storage can be unavailable */ }
}

function setCursor(sync, index) {
  if (sync.index === index) return;
  sync.index = index;
  for (const listener of sync.listeners) listener(index);
}

export function telemetryWorkspace(data, dominance, lift, sel, trackChart, { sync, onRankRange }) {
  const savedMapMode = storedValue(MAP_MODE_STORAGE);
  const savedMapSubject = storedValue(MAP_SUBJECT_STORAGE);
  const channels = readChannels();
  channels.add("delta");
  channels.add("speed");
  const ui = {
    channels,
    mapMode: ["dominance", "delta", "speed", "throttle", "brake", "gear", "liftcoast"].includes(savedMapMode)
      ? savedMapMode : (dominance ? "dominance" : "speed"),
    // Corrected below once the available modes are known: a stored preference
    // for dominance or delta cannot survive into a single-lap workspace.
    mapSubject: data.drivers.some((series) => series.id === savedMapSubject)
      ? savedMapSubject : data.reference,
    corners: true,
    speed: 1,
  };
  const playback = { playing: false, t: 0, total: 0, stop: null, last: 0 };
  const refTime = data.referenceTime || [];
  playback.total = refTime.length ? refTime[refTime.length - 1] : 0;
  let hovered = null;

  /* ---- the one visible range ------------------------------------------
     It lives on `sync`, which outlives this workspace, so a re-render after a
     reference switch or a focus change keeps the window the user chose. A new
     circuit has a different distance domain and resets it. No chart holds a
     zoom state: they all read this on every draw. */
  const lapDistance = Number(data.lapDistance)
    || (data.distance?.length ? data.distance[data.distance.length - 1] : 0);
  /* Which circuit this window is a window ONTO. Lap distance alone was not
     enough: two different tracks within 2 % of each other's length would have
     inherited one another's range, and "2.4-3.1 km" would have pointed at a
     corner that only exists on the other one. */
  const circuitKey = data.compatibility?.eventKey
    || (data.drivers || [])[0]?.eventKey
    || (data.series || [])[0]?.eventKey
    || null;
  sync.range = sync.range === undefined && circuitKey
    // First workspace of this page: pick up where this circuit was left.
    ? recallRange(circuitKey, lapDistance) ?? fullRange(lapDistance)
    : rangeForNewDomain(sync.range, sync.rangeDomain, lapDistance);
  if (circuitKey !== sync.rangeCircuit && sync.rangeCircuit != null) {
    // A different circuit entirely: its own remembered window, or all of it.
    sync.range = recallRange(circuitKey, lapDistance) ?? fullRange(lapDistance);
  }
  sync.rangeDomain = lapDistance;
  sync.rangeCircuit = circuitKey;
  if (circuitKey) rememberRange(circuitKey, sync.range, lapDistance);
  const currentRange = () => normalizeRange(sync.range, lapDistance);
  const atFullRange = () => isFullRange(sync.range, lapDistance);
  const rangeIndices = () => indexBoundsForRange(data.distance || [], currentRange(), lapDistance);

  /* Guard against a re-entrant loop: a chart emits a range, the workspace
     re-renders every chart, and a re-rendered chart must not emit again. */
  let applyingRange = false;

  function setRange(next, { fromPlayback = false } = {}) {
    if (applyingRange) return;
    const normalized = normalizeRange(next, lapDistance);
    const [d0, d1] = currentRange();
    if (Math.abs(normalized[0] - d0) < 0.01 && Math.abs(normalized[1] - d1) < 0.01) return;
    applyingRange = true;
    sync.range = normalized;
    // Parked as it changes, so the window survives a reload as well as a
    // re-render. Nothing is fetched to restore it.
    if (circuitKey) rememberRange(circuitKey, normalized, lapDistance);
    // Changing what you are looking at while the lap plays is ambiguous, so
    // playback pauses and the cursor is brought into the new window.
    if (!fromPlayback && playback.playing) stop();
    const clamped = clampIndexToRange(sync.index, data.distance || [], normalized, lapDistance);
    if (clamped !== sync.index) setCursor(sync, clamped);
    applyingRange = false;
    redrawForRange();
  }

  /* The one way in from outside this workspace. The corner table lives in
     another tab and must be able to point the telemetry at a corner without
     owning a second zoom implementation: it hands over a distance window and
     everything that reads `sync.range` follows, exactly as the zoom buttons
     and the wheel already do. Republished on every render because the closure
     it points at is the one belonging to the data currently on screen. */
  sync.setRange = (next) => setRange(next);
  sync.focusDistance = (metres) => {
    const list = data.distance || [];
    if (!list.length || !Number.isFinite(Number(metres))) return;
    let nearest = 0;
    for (let i = 1; i < list.length; i += 1) {
      if (Math.abs(list[i] - metres) < Math.abs(list[nearest] - metres)) nearest = i;
    }
    setCursor(sync, nearest);
  };
  sync.lapDistance = lapDistance;

  function redrawForRange() {
    tracesChart.draw();
    mapChart.draw();
    renderRangeBar();
    updateClock();
  }

  const isHidden = (id) => sel.hidden.has(id) && id !== data.reference;
  const crowded = () => data.drivers.length > CROWD;
  const isEmphasised = (id) => {
    if (hovered) return id === hovered;
    if (sel.focus.size) return sel.focus.has(id) || id === data.reference;
    return !crowded();
  };
  const alphaFor = (id) => {
    if (id === data.reference || isEmphasised(id)) return 1;
    return hovered || sel.focus.size || crowded() ? 0.32 : 1;
  };
  const visibleSeries = () => data.drivers.filter((series) => !isHidden(series.id));
  /* Whether this workspace can answer comparative questions at all. The backend
     states it; the fallback covers an older cached payload. */
  const comparative = () => data.comparative?.available ?? (data.drivers.length > 1);
  const reference = () => data.drivers.find((series) => series.id === data.reference) || data.drivers[0];
  const subject = () => data.drivers.find((series) => series.id === ui.mapSubject) || reference();

  const readout = el("div.readout");
  const hud = createHud(data, visibleSeries);
  const clock = el("span.clock", {}, "0:00.0 / 0:00.0");
  const scrub = el("input.scrub", {
    type: "range", min: "0", max: "1000", value: "0", step: "1",
    "aria-label": "Posición en la vuelta",
    oninput: (event) => {
      stop();
      const [start, end] = playbackBounds();
      playback.t = start + (Number(event.target.value) / 1000) * (end - start);
      setCursor(sync, indexForTime(playback.t));
      updateClock();
    },
  });
  const playButton = el("button.play", {
    type: "button", title: "Reproducir la vuelta", onclick: togglePlayback,
  }, "▶");
  let speedControl = null;
  const rangeLabelNode = el("span.range-readout", { role: "status", "aria-live": "polite" });
  const resetRangeButton = el("button.tool-btn.range-reset", {
    type: "button", title: "Restablecer zoom a la vuelta completa",
    "aria-label": "Restablecer zoom a la vuelta completa",
    onclick: () => setRange(fullRange(lapDistance)),
  }, "⟲");
  /* The window on screen is a section of the circuit, and "who is quickest
     here" is a question about the whole field rather than about the laps
     selected in this workspace. So it is handed to the ranking in Sectores
     rather than answered here with the two or three cars that happen to be
     loaded. Only the metres travel; nothing about this comparison changes. */
  const rankRangeButton = el("button.tool-btn", {
    type: "button", title: "Ver quién es el más rápido en este tramo",
    onclick: () => {
      const [start, end] = currentRange();
      onRankRange?.({ start, end, domain: lapDistance });
    },
  }, "Ranking del tramo");

  const tracesBox = el("div.chart");
  const focusBar = el("div.focus-legend");
  const tracesCard = chartCard({
    id: "lap-compare",
    title: "Canales sincronizados",
    filename: "comparacion-vueltas",
    methodology: data.methodology,
    context: () => exportContext(),
    csv: () => telemetryCsv(data),
  });
  tracesCard.node.querySelector(".card-controls")
    .insertAdjacentElement("beforebegin", transport());
  speedControl?.setAttribute("aria-label", "Velocidad de reproducción");
  tracesCard.setBody(
    compatibilityNotice(data.compatibility),
    comparisonSummary(data),
    hud.node,
    tracesBox,
    focusBar,
  );
  tracesCard.setCompanion(mapSpecFor);
  tracesCard.setExpandHook((chart, extras) => {
    const expandedHud = createHud(data, visibleSeries);
    extras.append(expandedHud.node);
    const relay = () => { chart.draw(); expandedHud.update(sync.index); };
    sync.listeners.add(relay);
    expandedHud.update(sync.index);
    return () => sync.listeners.delete(relay);
  });
  const tracesSpecWithInput = () => ({
    ...tracesSpecFor(),
    /* Wheel over the plot zooms about the pointer. `probe` asks whether the
       gesture would change anything; when it would not — already showing the
       whole lap and being asked to zoom out further — the answer is false and
       the engine leaves the event alone so the PAGE scrolls instead. That is
       what keeps a tall chart from becoming a scroll trap. */
    onZoom: ({ factor, focal, probe }) => {
      const next = zoomRange(currentRange(), lapDistance, factor, focal);
      if (probe) {
        const [d0, d1] = currentRange();
        return Math.abs(next[0] - d0) > 0.01 || Math.abs(next[1] - d1) > 0.01;
      }
      setRange(next);
      return true;
    },
    onPan: ({ fraction }) => setRange(panRangeByFraction(currentRange(), lapDistance, fraction)),
  });
  const tracesChart = trackChart(createChart(tracesBox, tracesSpecWithInput()));
  tracesCard.setChart(tracesChart, tracesSpecWithInput);
  tracesCard.setControls([
    channelControl(),
    rangeControl(),
    segmented({
      label: "Curvas",
      options: [{ value: "on", label: "Mostrar" }, { value: "off", label: "Ocultar" }],
      value: "on",
      onChange: (value) => {
        ui.corners = value === "on";
        tracesChart.update(tracesSpecWithInput());
      },
    }),
  ]);
  tracesCard.setMeta([
    `referencia ${reference()?.label || data.reference}`,
    `${data.drivers.length} vueltas`,
    "sincronizadas por distancia",
  ]);
  // The long form: with two laps of one driver on screen, the short label
  // names both of them.
  tracesCard.setNote(`El delta es tiempo transcurrido de cada serie menos ${reference()?.fullLabel || reference()?.label || "la referencia"}; la referencia termina exactamente en 0.000 s.`);
  renderFocusBar();

  const liftZones = (lift?.drivers || []).flatMap((driver) => {
    const series = data.drivers.find((item) => item.id === driver.id || item.driver === driver.driver);
    return (driver.liftCoast?.events || []).map((event) => ({
      id: series?.id || driver.id,
      label: series?.label || driver.driver,
      color: series?.color || driver.color,
      from: event.liftDistance,
      to: event.brakeDistance,
      event,
    }));
  });

  const allowedMapModes = new Set(["delta", "speed", "throttle", "brake", "gear"]);
  if (dominance) allowedMapModes.add("dominance");
  if (liftZones.length) allowedMapModes.add("liftcoast");
  if (!allowedMapModes.has(ui.mapMode)) ui.mapMode = dominance ? "dominance" : "speed";

  const mapBox = el("div.chart.trackmap");
  const mapLegend = el("div.map-legend");
  const mapCard = chartCard({
    id: "track-map",
    title: "Circuito",
    filename: "mapa-circuito",
    methodology: dominance?.methodology || data.methodology,
    context: () => exportContext(),
    csv: () => mapCsv(data, dominance, ui.mapMode, subject()),
  });
  mapCard.setBody(mapBox, mapLegend);
  const mapChart = trackChart(createChart(mapBox, mapSpecFor()));
  mapCard.setChart(mapChart, mapSpecFor);
  const mapModes = [
    { value: "dominance", label: "Dominancia", title: "Quién tarda menos en cada mini-sector" },
    { value: "delta", label: "Delta" },
    { value: "speed", label: "Velocidad" },
    { value: "throttle", label: "Acelerador" },
    { value: "brake", label: "Freno" },
    { value: "gear", label: "Marcha" },
    { value: "liftcoast", label: "Lift & Coast", title: "Estimación de levantar antes de frenar" },
  ].filter((mode) => (mode.value !== "dominance" || dominance)
    // Colouring the circuit by delta needs a lap to take the delta against.
    && (mode.value !== "delta" || comparative())
    && (mode.value !== "liftcoast" || liftZones.length));
  const mapSubjectSelect = el("select", {
    "aria-label": "Serie mostrada en el mapa",
    onchange: (event) => {
      ui.mapSubject = event.target.value;
      mapChart.update(mapSpecFor());
      renderMapLegend();
      storeValue(MAP_SUBJECT_STORAGE, ui.mapSubject);
    },
  }, data.drivers.map((series) => el("option", {
    value: series.id, selected: series.id === ui.mapSubject,
  }, series.fullLabel || series.label || series.driver)));
  const mapSubjectControl = el("div.control-group.map-subject",
    el("span.micro", {}, "Mapa"), mapSubjectSelect);
  mapCard.setControls([
    segmented({
      label: "Modo", options: mapModes, value: ui.mapMode,
      onChange: (value) => {
        ui.mapMode = value;
        syncMapSubjectControl();
        mapChart.update(mapSpecFor());
        storeValue(MAP_MODE_STORAGE, ui.mapMode);
        renderMapLegend();
      },
    }),
    mapSubjectControl,
  ]);
  if (!mapModes.some((mode) => mode.value === ui.mapMode)) {
    ui.mapMode = mapModes[0]?.value || "speed";
    mapChart.update(mapSpecFor());
  }
  syncMapSubjectControl();
  renderMapLegend();
  renderRangeBar();

  const onCursor = () => {
    tracesChart.draw();
    mapChart.draw();
    hud.update(sync.index);
    updateReadout();
  };
  sync.listeners.add(onCursor);
  hud.update(sync.index);
  updateReadout();
  updateClock();

  const divider = el("div.workspace-divider", {
    role: "separator", "aria-label": "Redimensionar gráfico y mapa",
    "aria-orientation": "vertical",
  }, el("button.workspace-reset", { type: "button", title: "Restablecer 65 / 35" }, "↺"));
  const node = el("div.telemetry-workspace",
    el("div.workspace-traces", tracesCard.node),
    divider,
    el("div.workspace-map", mapCard.node));
  configureWorkspaceSplit(node, divider);
  return node;

  function redraw() {
    tracesChart.update(tracesSpecWithInput());
    mapChart.update(mapSpecFor());
    renderMapLegend();
  }

  function renderFocusBar() {
    const chips = data.drivers.map((series) => {
      const stateName = series.id === data.reference
        ? "reference"
        : isHidden(series.id) ? "hidden" : (sel.focus.has(series.id) ? "focus" : "normal");
      return el("button.focus-chip", {
        type: "button", dataset: { state: stateName, seriesId: series.id },
        title: `${series.fullLabel || series.label} · ${series.lapTime}\nClic: enfocar · Doble clic: mostrar u ocultar`,
        onpointerenter: () => { hovered = series.id; redraw(); },
        onpointerleave: () => { hovered = null; redraw(); },
        onclick: () => {
          if (sel.focus.has(series.id)) sel.focus.delete(series.id); else sel.focus.add(series.id);
          renderFocusBar();
          redraw();
        },
        ondblclick: () => {
          if (sel.hidden.has(series.id)) sel.hidden.delete(series.id); else sel.hidden.add(series.id);
          renderFocusBar();
          redraw();
        },
      },
      el("span.bar", { style: { background: readable(series.color) } }),
      lineKey(series.dashIndex),
      series.label || series.driver,
      el("span.lap", {}, `V${series.lap}`));
    });
    mount(focusBar,
      chips,
      el("span.spacer"),
      el("span.focus-actions",
        el("button.tool-btn", {
          type: "button", title: "Ocultar todo lo que no esté en foco",
          onclick: () => {
            if (!sel.focus.size) return;
            sel.hidden.clear();
            for (const series of data.drivers) {
              if (series.id !== data.reference && !sel.focus.has(series.id)) sel.hidden.add(series.id);
            }
            renderFocusBar();
            redraw();
          },
        }, "Solo focus"),
        el("button.tool-btn", {
          type: "button", title: "Quitar foco y volver a mostrar todas las series",
          onclick: () => {
            sel.focus.clear();
            sel.hidden.clear();
            renderFocusBar();
            redraw();
          },
        }, "Mostrar todas")));
  }

  function channelControl() {
    const row = el("div.channel-picker");
    const render = () => {
      mount(row, CHANNELS.map((channel) => {
        const available = data.drivers.filter((series) => series.channelAvailability?.[channel.key]?.available !== false);
        const unavailable = data.drivers.filter((series) => series.channelAvailability?.[channel.key]?.available === false);
        const suffix = available.length === data.drivers.length ? "" : ` · ${available.length}/${data.drivers.length}`;
        const title = unavailable.length
          ? `${channel.label} no disponible para ${unavailable.map((series) => series.label || series.driver).join(", ")}`
          : channel.label;
        return el("button.channel-chip", {
          type: "button",
          title,
          disabled: available.length === 0,
          "aria-pressed": String(channels.has(channel.key)),
          dataset: { partial: String(unavailable.length > 0), required: String(!!channel.required) },
          onclick: () => {
            if (channel.required) return;
            if (channels.has(channel.key)) channels.delete(channel.key); else channels.add(channel.key);
            try { localStorage.setItem(CHANNEL_STORAGE, JSON.stringify([...channels])); } catch { /* no-op */ }
            render();
            tracesChart.update(tracesSpecWithInput());
          },
        }, `${channel.label}${suffix}`);
      }));
    };
    render();
    return el("div.control-group.channels-control", el("span.micro", {}, "Canales"), row);
  }

  function tracesSpecFor() {
    const definitions = {
      delta: { key: "delta", label: `Δ vs ${reference()?.label || "REF"} (s)`, h: 145, type: "line", format: (value) => value.toFixed(2) },
      speed: { key: "speed", label: "Velocidad (km/h)", h: 200, type: "line", format: (value) => String(Math.round(value)) },
      throttle: { key: "throttle", label: "Acelerador (%)", h: 135, type: "line", domain: [0, 105], ticks: [0, 50, 100], format: (value) => String(Math.round(value)) },
      brake: { key: "brake", label: "Freno", h: 95, type: "step", domain: [0, 1.15], ticks: [0, 1], format: (value) => (value >= 1 ? "ON" : "OFF") },
      gear: { key: "gear", label: "Marcha", h: 105, type: "step", format: (value) => String(Math.round(value)) },
      rpm: { key: "rpm", label: "RPM", h: 120, type: "line", format: (value) => `${Math.round(value / 1000)}k` },
      drs: { key: "drs", label: "DRS", h: 85, type: "step", domain: [0, 1.15], ticks: [0, 1], format: (value) => (value >= 1 ? "ON" : "OFF") },
      aLong: { key: "aLong", label: "G longitudinal", note: "DERIVADO", h: 125, type: "line", format: (value) => value.toFixed(1) },
      aLat: { key: "aLat", label: "G lateral", note: "DERIVADO", h: 125, type: "line", format: (value) => value.toFixed(1) },
      phase: { key: "phase", label: "Fase de conducción", note: "CLASIFICACIÓN DERIVADA", h: 115, type: "step", domain: [-0.2, 3.2], ticks: [0, 1, 2, 3], format: (value) => PHASE_LABEL[Math.round(value)] || DASH },
    };
    const panels = CHANNELS.filter((channel) => channels.has(channel.key))
      .filter((channel) => data.drivers.some((series) => series.channelAvailability?.[channel.key]?.available !== false))
      .map((channel) => definitions[channel.key]);
    return {
      ...tracesSpec({
        distance: data.distance,
        panels,
        series: data.drivers.map((series) => ({
          id: series.id,
          // The canvas legend is what survives into a PNG, where none of the
          // surrounding DOM goes with it, so it carries the lap too.
          label: series.fullLabel || series.label,
          color: series.color,
          styleIndex: series.styleIndex,
          dashIndex: series.dashIndex,
          alpha: alphaFor(series.id),
          emphasis: isEmphasised(series.id) || series.id === data.reference,
          hidden: isHidden(series.id),
          values: {
            delta: series.delta,
            speed: series.speed,
            throttle: series.throttle,
            brake: series.brake,
            gear: series.gear,
            rpm: series.rpm,
            drs: series.drs,
            aLong: series.aLong,
            aLat: series.aLat,
            phase: series.phase?.map((value) => PHASE_VALUE[value] ?? null),
          },
        })),
        corners: ui.corners ? data.corners : [],
        sectors: data.sectorBounds,
        cursor: () => sync.index,
        range: currentRange,
        tooltip: ({ index }) => channelTooltip(index),
      }),
      onActive: (payload) => setCursor(sync, payload ? payload.index : null),
    };
  }

  function mapSpecFor() {
    const ref = reference();
    const selected = subject();
    const rate = selected?.delta?.map((value, index) => (index === 0 ? 0 : value - selected.delta[index - 1])) || [];
    const finiteRate = rate.filter(isNum);
    const rateScale = finiteRate.length ? Math.max(...finiteRate.map(Math.abs)) || 1 : 1;
    const selectedSpeed = (selected?.speed || []).filter(isNum);
    const speedRange = selectedSpeed.length
      ? [Math.min(...selectedSpeed), Math.max(...selectedSpeed)] : [0, 1];
    const colorAt = (index) => {
      const value = selected;
      switch (ui.mapMode) {
        case "speed":
          return isNum(value?.speed?.[index])
            ? speedRamp((value.speed[index] - speedRange[0]) / (speedRange[1] - speedRange[0] || 1)) : NEUTRAL;
        case "throttle":
          return isNum(value?.throttle?.[index]) ? speedRamp(value.throttle[index] / 100) : NEUTRAL;
        case "brake":
          return isNum(value?.brake?.[index]) ? (value.brake[index] ? "#e2544a" : NEUTRAL) : NEUTRAL;
        case "gear":
          return isNum(value?.gear?.[index]) ? speedRamp((value.gear[index] - 1) / 7) : NEUTRAL;
        case "delta":
          return isNum(rate[index]) ? deltaRamp(-rate[index], rateScale * 0.5) : NEUTRAL;
        case "liftcoast":
          return liftZoneAt(data.distance[index], value?.id) ? readable(value?.color) : NEUTRAL;
        default: {
          if (!dominance) return NEUTRAL;
          const winner = dominance.miniSectors.winner[segmentAt(index)];
          return winner == null ? NEUTRAL : readable(dominance.drivers[winner]?.color);
        }
      }
    };
    mapCard.setMeta([
      dominance && ui.mapMode === "dominance" ? `${dominance.miniSectorCount} mini-sectores` : null,
      `${Math.round(data.lapDistance)} m`,
      ui.mapMode === "dominance" ? "colectivo · por tiempo" : `serie ${selected?.label || DASH}`,
    ]);
    mapCard.setNote(ui.mapMode === "dominance"
      ? "Cada mini-sector pertenece a la serie que menos tiempo tarda en recorrerlo. El selector «Mapa» no altera este modo colectivo."
      : ui.mapMode === "delta"
        ? "El color muestra la tasa local de ganancia o pérdida frente a la referencia; la escala numérica se expresa por muestra normalizada."
        : ui.mapMode === "liftcoast"
          ? "Estimación: sólo se pintan tramos donde se levanta viniendo de acelerador alto y se frena después."
          : null);
    return {
      ...trackMapSpec({
        x: ref?.x || [],
        y: ref?.y || [],
        corners: data.corners,
        colorAt,
        rangeIndices,
      markers: () => (Number.isFinite(sync.index)
          ? data.drivers.filter((series) => series.x && series.y && !isHidden(series.id)).map((series) => ({
            x: series.x[sync.index],
            y: series.y[sync.index],
            color: series.color,
            label: isEmphasised(series.id) || series.id === data.reference ? series.label : null,
            alpha: alphaFor(series.id),
            emphasis: isEmphasised(series.id) || series.id === data.reference,
          })) : []),
        tooltip: ({ index }) => channelTooltip(index),
      }),
      onActive: (payload) => setCursor(sync, payload ? payload.index : null),
    };
  }

  function syncMapSubjectControl() {
    const collective = ui.mapMode === "dominance";
    mapSubjectSelect.disabled = collective;
    mapSubjectControl.classList.toggle("is-disabled", collective);
    mapSubjectControl.title = collective
      ? "Dominancia compara todas las series y no tiene un sujeto individual" : "Afecta sólo al mapa";
  }

  function renderMapLegend() {
    const selected = subject();
    if (ui.mapMode === "dominance" && dominance) {
      const total = dominance.miniSectorCount || 1;
      const maximumMargin = Math.max(0, ...(dominance.miniSectors.margin || []).filter(isNum));
      mount(mapLegend,
        legendList(dominance.drivers.map((driver, index) => ({
          color: driver.color,
          label: `${driver.label || driver.driver} · ${dominance.miniSectors.wins?.[index] ?? 0}/${total}`,
          dashIndex: driver.dashIndex,
        }))),
        numericScale("Margen", 0, maximumMargin, "s", (value) => speedRamp(value)));
      return;
    }
    if (ui.mapMode === "delta") {
      const rate = selected?.delta?.map((value, index) => (index === 0 ? 0 : value - selected.delta[index - 1])).filter(isNum) || [];
      const lo = rate.length ? Math.min(...rate) : 0;
      const hi = rate.length ? Math.max(...rate) : 0;
      mount(mapLegend,
        legendList([
          { color: "#46d5c8", label: `${selected?.label || "serie"} gana` },
          { color: NEUTRAL, label: "sin cambio" },
          { color: "#e2544a", label: `${reference()?.label || "REF"} gana` },
        ]),
        numericScale("Δ local", lo, hi, "s/muestra", (value) => deltaRamp(value - 0.5, 0.5)));
      return;
    }
    if (ui.mapMode === "speed") {
      const values = (selected?.speed || []).filter(isNum);
      mount(mapLegend, numericScale("Velocidad", Math.min(...values), Math.max(...values), "km/h", speedRamp));
      return;
    }
    if (ui.mapMode === "throttle") {
      mount(mapLegend, numericScale("Acelerador", 0, 100, "%", speedRamp));
      return;
    }
    if (ui.mapMode === "gear") {
      const values = (selected?.gear || []).filter(isNum);
      mount(mapLegend, numericScale("Marcha", Math.min(...values), Math.max(...values), "", speedRamp));
      return;
    }
    if (ui.mapMode === "brake") {
      mount(mapLegend, legendList([
        { color: "#e2544a", label: `${selected?.label || "serie"} · freno ON` },
        { color: NEUTRAL, label: "freno OFF" },
      ]));
      return;
    }
    const zones = liftZones.filter((zone) => zone.id === selected?.id);
    mount(mapLegend, legendList([
      { color: selected?.color, label: `${selected?.label || "serie"} · ${zones.length} eventos` },
      { color: NEUTRAL, label: "sin lift detectado" },
    ]));
  }

  function channelTooltip(index) {
    if (!Number.isFinite(index)) return "";
    const shown = visibleSeries().filter((series) => series.id === data.reference
      || isEmphasised(series.id) || sel.focus.has(series.id)).slice(0, 6);
    const list = shown.length > 1 ? shown : visibleSeries().slice(0, 6);
    const rows = [["Distancia", `${Math.round(data.distance[index])} m`]];
    for (const series of list) {
      rows.push([`${series.label} vel.`, isNum(series.speed?.[index]) ? `${Math.round(series.speed[index])} km/h` : DASH]);
    }
    for (const series of list) {
      if (series.id !== data.reference) rows.push([`Δ ${series.label}`, isNum(series.delta?.[index]) ? `${delta(series.delta[index])} s` : DASH]);
    }
    if (channels.has("aLong")) {
      for (const series of list) rows.push([`${series.label} G long.`, isNum(series.aLong?.[index]) ? `${num(series.aLong[index], 1)} g` : DASH]);
    }
    const corner = nearestCorner(data.corners, data.distance[index]);
    return tipHtml("Punto de la vuelta", "#46d5c8", rows, corner ? `Curva ${corner.label}` : null);
  }

  function segmentAt(index) {
    if (!dominance) return 0;
    const fraction = data.distance[index] / data.lapDistance;
    return Math.min(dominance.miniSectorCount - 1, Math.max(0, Math.floor(fraction * dominance.miniSectorCount)));
  }

  function liftZoneAt(distanceValue, seriesId) {
    return liftZones.find((zone) => zone.id === seriesId && distanceValue >= zone.from && distanceValue <= zone.to) || null;
  }

  function transport() {
    return el("div.transport",
      playButton,
      scrub,
      clock,
      // No visible label: `segmented` renders one as a span, and at 375px that
      // string pushed the 4x button past the right edge of the screen. The
      // group is named for assistive tech below instead.
      speedControl = segmented({
        options: [
          { value: 0.5, label: "0.5×" }, { value: 1, label: "1×" },
          { value: 2, label: "2×" }, { value: 4, label: "4×" },
        ],
        value: 1,
        // Playback advances by elapsed time, not by frame count, so changing
        // speed mid-lap simply changes the multiplier — nothing is rebuilt and
        // the cursor does not jump.
        onChange: (value) => { ui.speed = Number(value); updateClock(); },
      }),
      readout);
  }

  /* Zoom controls. Buttons rather than gesture-only, because a wheel is not
     available on a phone and a gesture is not reachable from a keyboard. */
  function rangeControl() {
    const button = (label, title, onclick) => el("button.tool-btn", {
      type: "button", title, "aria-label": title, onclick,
    }, label);
    const zoomBy = (factor) => setRange(zoomRange(currentRange(), lapDistance, factor, 0.5));
    return el("div.control-group.range-control",
      el("span.micro", {}, "Zoom"),
      button("−", "Alejar el rango visible", () => zoomBy(ZOOM_STEP)),
      button("+", "Acercar el rango visible", () => zoomBy(1 / ZOOM_STEP)),
      resetRangeButton,
      rankRangeButton,
      rangeLabelNode);
  }

  function renderRangeBar() {
    const range = currentRange();
    const full = atFullRange();
    resetRangeButton.classList.toggle("hidden", full);
    // A whole lap is not a section; there is nothing to rank but the lap.
    rankRangeButton.classList.toggle("hidden", full || !onRankRange);
    const corners = cornersInRange(data.corners, range, lapDistance);
    mount(rangeLabelNode,
      el("span.range-span", {}, full ? "vuelta completa" : rangeLabel(range, lapDistance)),
      full ? null : el("span.range-width", {}, rangeWidthLabel(range, lapDistance)),
      full || !corners ? null : el("span.range-corners", {}, corners));
    rangeLabelNode.setAttribute("title", full
      ? `Vuelta completa · ${Math.round(lapDistance)} m`
      : `Rango visible ${rangeLabel(range, lapDistance)}${corners ? ` · ${corners}` : ""}`);
  }

  /* Playback plays what is on screen. With the whole lap visible that is the
     whole lap; zoomed to a sector it is that sector, and it stops at the edge
     rather than running on invisibly outside the window. */
  function playbackBounds() {
    const [low, high] = rangeIndices();
    const start = refTime[low] ?? 0;
    const end = refTime[high] ?? playback.total;
    return end > start ? [start, end] : [0, playback.total];
  }

  function indexForTime(time) {
    if (!refTime.length) return null;
    let low = 0;
    let high = refTime.length - 1;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (refTime[middle] < time) low = middle + 1; else high = middle;
    }
    return low;
  }

  function formatClock(seconds) {
    const value = Math.max(0, seconds || 0);
    const minutes = Math.floor(value / 60);
    return `${minutes}:${(value - minutes * 60).toFixed(1).padStart(4, "0")}`;
  }

  function updateClock() {
    const [start, end] = playbackBounds();
    const span = end - start;
    // The scrubber spans the ACTIVE window, so dragging inside a 600 m zoom is
    // as controllable as dragging across a whole lap.
    clock.textContent = `${formatClock(playback.t - start)} / ${formatClock(span)}`;
    if (span > 0) {
      scrub.value = String(Math.round(((playback.t - start) / span) * 1000));
    }
    scrub.setAttribute("aria-valuetext",
      `${formatClock(playback.t - start)} de ${formatClock(span)}${atFullRange() ? "" : " del rango visible"}`);
  }

  function updateReadout() {
    const index = sync.index;
    if (!Number.isFinite(index)) {
      mount(readout, el("span.micro", {}, "pasa el cursor por cualquier canal o por el circuito"));
      return;
    }
    const list = visibleSeries();
    mount(readout,
      el("span.r", el("span.micro", {}, `${Math.round(data.distance[index])} m`)),
      ...list.slice(0, 5).map((series) => el("span.r",
        el("span.bar", { style: { background: readable(series.color) } }),
        `${series.label} ${isNum(series.speed?.[index]) ? `${Math.round(series.speed[index])} km/h` : DASH}`,
        series.id !== data.reference && isNum(series.delta?.[index]) ? ` (${delta(series.delta[index], 2)})` : "")),
      list.length > 5 ? el("span.r", el("span.micro", {}, `+${list.length - 5} más`)) : null);
  }

  function playbackStep(now) {
    if (!playback.playing) return;
    if (!playback.last) playback.last = now;
    // Distance advances with real elapsed time, so 4x covers the lap in a
    // quarter of the wall clock whatever the frame rate manages to be. A
    // dropped frame costs a drawn position, never a step of progress.
    playback.t += ((now - playback.last) / 1000) * ui.speed;
    playback.last = now;
    const [start, end] = playbackBounds();
    if (playback.t >= end) {
      playback.t = end;
      setCursor(sync, indexForTime(playback.t));
      updateClock();
      stop();
      return;
    }
    if (playback.t < start) playback.t = start;
    setCursor(sync, indexForTime(playback.t));
    updateClock();
  }

  function play() {
    if (!playback.total) return;
    const [start, end] = playbackBounds();
    if (playback.t >= end || playback.t < start) playback.t = start;
    playback.playing = true;
    playback.last = 0;
    playButton.textContent = "⏸";
    playButton.setAttribute("aria-label", "Pausar la reproducción");
    playback.stop = frameLoop(playbackStep);
  }

  function stop() {
    playback.playing = false;
    playback.stop?.();
    playback.stop = null;
    playButton.textContent = "▶";
    playButton.setAttribute("aria-label", "Reproducir la vuelta");
  }

  function togglePlayback() { if (playback.playing) stop(); else play(); }
}

function lineKey(index = 0) {
  return el("span.line-key", { dataset: { dash: String(index) } });
}

function compatibilityNotice(compatibility) {
  if (!compatibility || !["warning", "caution"].includes(compatibility.status)) return null;
  const warnings = compatibility.warnings || [];
  const maximumDifference = Math.max(0, ...(compatibility.layouts || [])
    .map((layout) => layout.distanceDifferenceRatio).filter(isNum));
  const detail = warnings.map((warning) => warning.message).filter(Boolean).join(" ");
  return el("div.compatibility-note.caution",
    el("strong", {}, "Comparación normalizada"),
    el("span", {}, `El trazado presenta diferencias entre temporadas${maximumDifference ? ` (hasta ${(maximumDifference * 100).toFixed(1)}% de longitud registrada)` : ""}. ${detail}`));
}

function comparisonSummary(data) {
  const reference = data.drivers.find((series) => series.id === data.reference) || data.drivers[0];
  const headers = ["Serie", "Vuelta", "Δ", "S1", "S2", "S3", "Vmax"];
  const body = data.drivers.map((series) => {
    const finalDelta = series.delta?.[series.delta.length - 1];
    const sector = (key) => {
      const own = series.sectorTimes?.[key];
      const base = reference?.sectorTimes?.[key];
      if (series.id === data.reference) return DASH;
      return isNum(own) && isNum(base) ? signed(own - base, 3) : DASH;
    };
    const maximumSpeed = Math.max(...(series.speed || []).filter(isNum));
    return el("tr", { class: series.id === data.reference ? "is-reference" : "" },
      el("th", {}, el("span.summary-series",
        el("span.bar", { style: { background: readable(series.color) } }),
        lineKey(series.dashIndex),
        series.label || series.driver,
        series.id === data.reference ? el("span.ref-tag", {}, "REF") : null,
        ...raceContextBadges(series).map((badge) => el("span.race-badge", {
          dataset: { kind: badge.kind },
          title: `Vuelta ${series.lap} · ${badge.label} · dato por vuelta, sin posición exacta en la vuelta`,
        }, badge.label)))),
      el("td", {}, series.lapTime || DASH),
      el("td", {}, series.id === data.reference ? "REF" : (isNum(finalDelta) ? signed(finalDelta, 3) : DASH)),
      el("td", {}, sector("s1")),
      el("td", {}, sector("s2")),
      el("td", {}, sector("s3")),
      el("td", {}, Number.isFinite(maximumSpeed) ? String(Math.round(maximumSpeed)) : DASH));
  });
  return el("div.comparison-summary.table-wrap",
    el("table.data.compact",
      el("thead", el("tr", headers.map((header) => el("th", {}, header)))),
      el("tbody", body)));
}

function signed(value, digits) {
  if (!isNum(value)) return DASH;
  return `${value > 0 ? "+" : ""}${value.toFixed(digits)}`;
}

function legendList(items) {
  return el("div.legend", items.map((item) => el("span.item",
    el("span.swatch.round", { style: { background: readable(item.color) } }),
    item.dashIndex != null ? lineKey(item.dashIndex) : null,
    item.label)));
}

function numericScale(label, minimum, maximum, unit, ramp) {
  const lo = isNum(minimum) ? minimum : 0;
  const hi = isNum(maximum) ? maximum : lo;
  const format = (value) => {
    if (unit === "km/h" || unit === "%" || !unit) return `${Math.round(value)}${unit ? ` ${unit}` : ""}`;
    return `${value.toFixed(3)} ${unit}`;
  };
  const colors = [0, 0.25, 0.5, 0.75, 1].map((value) => ramp(value));
  return el("div.numeric-scale",
    el("span.scale-title", {}, label),
    el("span.scale-value", {}, format(lo)),
    el("span.scale-ramp", { style: { background: `linear-gradient(90deg, ${colors.join(",")})` } }),
    el("span.scale-value", {}, format(hi)));
}

function createHud(data, visible) {
  const context = el("div.hud-context");
  const gridWrap = el("div.hud-grid-wrap");
  const grid = el("div.hud-grid");
  gridWrap.append(grid);
  const node = el("div.hud", context, gridWrap);
  // With one lap selected there is nothing to take a delta against, so the row
  // is dropped rather than showing every sample as 0.000 — a number that would
  // say only that a lap equals itself.
  const canCompare = data.comparative?.available ?? ((data.drivers?.length || 0) > 1);
  const channels = [
    ...(canCompare ? [{ key: "delta", label: "Delta", unit: "s", format: (series, index) => (series.id === data.reference ? "0.000" : delta(series.delta?.[index])) }] : []),
    { key: "speed", label: "Speed", unit: "km/h", format: (series, index) => round(series.speed?.[index]) },
    { key: "throttle", label: "Throttle", unit: "%", format: (series, index) => round(series.throttle?.[index]) },
    { key: "brake", label: "Brake", unit: "", format: (series, index) => (isNum(series.brake?.[index]) ? (series.brake[index] ? "ON" : "OFF") : DASH) },
  ];
  function round(value) { return isNum(value) ? String(Math.round(value)) : DASH; }
  function update(index) {
    const list = Number.isFinite(index) ? visible().slice(0, 5) : [];
    if (!list.length) {
      mount(context,
        el("div.hud-cell", el("span.k", {}, "Distancia"), el("span.v", {}, DASH)),
        el("div.hud-cell", el("span.k", {}, "Curva"), el("span.v", {}, DASH)),
        el("div.hud-cell", el("span.k", {}, "Sector"), el("span.v", {}, DASH)));
      // The transport's readout, one row above, already says to hover. Two
      // copies of the same instruction ninety pixels apart is not twice as
      // helpful.
      mount(grid);
      return;
    }
    const corner = nearestCorner(data.corners, data.distance[index]);
    mount(context,
      el("div.hud-cell", el("span.k", {}, "Distancia"), el("span.v", {}, `${Math.round(data.distance[index])} m`)),
      el("div.hud-cell", el("span.k", {}, "Curva"), el("span.v", {}, corner ? `T${corner.label}` : DASH)),
      el("div.hud-cell", el("span.k", {}, "Sector"), el("span.v", {}, sectorAt(data, data.distance[index]))));
    grid.style.gridTemplateColumns = `minmax(70px, auto) repeat(${list.length}, minmax(88px, 1fr))`;
    const cells = [el("span.hud-corner", {}, "")];
    for (const series of list) {
      cells.push(el("span.hud-driver", {},
        el("span.bar", { style: { background: readable(series.color) } }),
        series.label || series.driver));
    }
    for (const channel of channels) {
      cells.push(el("span.hud-label", {}, channel.label));
      for (const series of list) {
        const value = channel.format(series, index);
        cells.push(el("span.hud-value", { class: value === DASH ? "none" : "" },
          value, channel.unit && value !== DASH ? el("span.u", {}, channel.unit) : null));
      }
    }
    mount(grid, cells);
  }
  update(null);
  return { node, update };
}

function sectorAt(data, distanceValue) {
  for (const mark of data.sectorBounds || []) {
    if (distanceValue <= mark.distance) return mark.label;
  }
  const bounds = data.sectorBounds || [];
  return bounds.length ? bounds[bounds.length - 1].label : DASH;
}

function nearestCorner(corners, distanceValue) {
  if (!corners?.length) return null;
  let best = null;
  let distance = Infinity;
  for (const corner of corners) {
    const gap = Math.abs(corner.distance - distanceValue);
    if (gap < distance) { distance = gap; best = corner; }
  }
  return distance < 120 ? best : null;
}

function configureWorkspaceSplit(node, divider) {
  let split = 65;
  try {
    const saved = Number(localStorage.getItem(SPLIT_STORAGE));
    if (saved >= 45 && saved <= 75) split = saved;
  } catch { /* no-op */ }
  const apply = (value) => {
    split = value;
    node.style.setProperty("--trace-pct", String(value));
    divider.setAttribute("aria-valuenow", String(Math.round(value)));
  };
  apply(split);
  let dragging = false;
  divider.addEventListener("pointerdown", (event) => {
    if (event.target.closest("button")) return;
    dragging = true;
    divider.setPointerCapture?.(event.pointerId);
    node.classList.add("is-resizing");
    event.preventDefault();
  });
  divider.addEventListener("pointermove", (event) => {
    if (!dragging) return;
    const box = node.getBoundingClientRect();
    const minimumTrace = Math.min(520, box.width * 0.56);
    const minimumMap = Math.min(320, box.width * 0.32);
    const minimum = (minimumTrace / box.width) * 100;
    const maximum = 100 - (minimumMap / box.width) * 100;
    apply(Math.max(minimum, Math.min(maximum, ((event.clientX - box.left) / box.width) * 100)));
  });
  const finish = (event) => {
    if (!dragging) return;
    dragging = false;
    divider.releasePointerCapture?.(event.pointerId);
    node.classList.remove("is-resizing");
    try { localStorage.setItem(SPLIT_STORAGE, String(split)); } catch { /* no-op */ }
  };
  divider.addEventListener("pointerup", finish);
  divider.addEventListener("pointercancel", finish);
  divider.querySelector("button").addEventListener("click", () => {
    apply(65);
    try { localStorage.removeItem(SPLIT_STORAGE); } catch { /* no-op */ }
  });
}
