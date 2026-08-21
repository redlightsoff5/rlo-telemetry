/* ==========================================================================
   TELEMETRÍA — a synchronised workspace, not a stack of charts.
   --------------------------------------------------------------------------
   Traces on the left, the circuit sticky on the right, and one cursor shared
   between them: hovering any channel moves the crosshair on every other
   channel and moves each car's marker around the track; hovering the track
   does the same in reverse. Playback drives that same cursor, so the cars run
   the lap while every value updates.

   Lap selection is a heatmap of the whole session rather than a dropdown: the
   compound, the pit laps, the deleted laps and the personal bests are all
   visible, and one click sends a lap to the comparison.
   ========================================================================== */

import { el, mount } from "../dom.js";
import { api } from "../api.js";
import { state, exportContext } from "../state.js";
import { withState, emptyState } from "../ui/states.js";
import { chartCard } from "../ui/card.js";
import { segmented, legend } from "../ui/controls.js";
import { createChart, frameLoop } from "../charts/engine.js";
import { tracesSpec } from "../charts/traces.js";
import { trackMapSpec, speedRamp, deltaRamp, NEUTRAL } from "../charts/trackmap.js";
import { tableSpec } from "../charts/tableChart.js";
import { dataTable } from "../ui/table.js";
import { tipHtml } from "./pace.js";
import {
  DASH, lapTime, delta, num, isNum, readable, compoundColor, compoundLabel, compoundShort,
} from "../format.js";

/* The shared cursor. One index into the distance grid, read by every chart in
   the workspace and written by hover or by playback. */
const sync = { index: null, listeners: new Set() };

function setCursor(index) {
  if (sync.index === index) return;
  sync.index = index;
  for (const fn of sync.listeners) fn(index);
}

export async function renderTelemetry(target, { trackChart }) {
  return withState(target, async () => {
    const catalogue = await api.lapsCatalogue(state.base);
    return build(catalogue, trackChart);
  }, { steps: ["Descargando el catálogo de vueltas", "Preparando el workspace"] });
}

function build(catalogue, trackChart) {
  sync.listeners.clear();
  sync.index = null;

  const root = el("div");
  root.append(el("div.section-head",
    el("div",
      el("h2", {}, "Telemetría"),
      el("p.lede", {}, "Un workspace sincronizado: canales, circuito y reproducción comparten el mismo punto de la vuelta.")),
    el("div.rule")));

  const drivers = catalogue.drivers;
  if (drivers.length < 2) {
    root.append(emptyState("Telemetría no disponible", "Esta sesión no tiene vueltas suficientes para comparar."));
    return root;
  }

  const selection = [
    { driver: drivers[0].driver, lap: drivers[0].bestLap },
    { driver: drivers[1].driver, lap: drivers[1].bestLap },
  ];

  const explorerSlot = el("div");
  const workspaceSlot = el("div");
  const brakingSlot = el("div");
  root.append(explorerSlot, workspaceSlot, brakingSlot);

  const explorer = lapExplorerCard(catalogue, selection, () => {
    explorer.refreshSelection();
    refresh();
  });
  mount(explorerSlot, explorer.node);
  refresh();
  return root;

  function activeSpec() {
    return selection.filter((s) => s.driver).map((s) => `${s.driver}:${s.lap || ""}`).join(",");
  }

  async function refresh() {
    const spec = activeSpec();
    mount(workspaceSlot, el("section.card", el("div.card-body",
      el("div.skeleton", { style: { height: "460px" } }))));
    try {
      const [compare, dominance] = await Promise.all([
        api.lapCompare(state.base, spec),
        api.dominance(state.base, spec).catch(() => null),
      ]);
      mount(workspaceSlot, workspace(compare, dominance, trackChart));
      loadBraking(brakingSlot, spec);
    } catch (error) {
      mount(workspaceSlot, el("section.card", el("div.card-body",
        emptyState("No disponible", error.message))));
    }
  }
}

/* ========================================================================== */
/* Lap explorer                                                                */
/* ========================================================================== */
function lapExplorerCard(catalogue, selection, onChange) {
  const sessionBest = catalogue.sessionBest;
  const maxLap = Math.max(...catalogue.drivers.flatMap((d) => d.laps.map((l) => l.lap || 0)));
  const grid = el("div.lap-grid");

  const card = chartCard({
    id: "lap-explorer",
    title: "Explorador de vueltas",
    filename: "explorador-vueltas",
    methodology: {
      source: "Todas las vueltas cronometradas de la sesión (FastF1).",
      filtering: "No se filtra nada: se dibuja cada vuelta y se marca por qué quedaría fuera de un análisis de ritmo.",
      calculation: "Sin cálculo. El color es el compuesto, la barra inferior marca un mejor personal y el borde blanco, la vuelta más rápida de la sesión.",
      assumptions: "Las vueltas atenuadas son las que el filtro de ritmo excluye (box, anulada, bandera, fuera de ritmo).",
      limitations: "Una vuelta sin tiempo publicado no aparece.",
    },
    context: () => exportContext(),
    csv: () => catalogue.drivers.flatMap((d) => d.laps.map((l) => ({
      piloto: d.driver, vuelta: l.lap, tiempo: l.seconds, compuesto: l.compound || "",
      vidaNeumatico: l.tyreAge ?? "", representativa: l.clean, box: l.pit,
      anulada: l.deleted, amarilla: l.yellow, scVsc: l.neutral, mejorPersonal: l.personalBest,
    }))),
  });

  card.setBody(grid, legendRow());
  card.setExportSpec(() => explorerExportSpec(catalogue));
  card.setMeta([`${catalogue.drivers.length} pilotos`, `${maxLap} vueltas`, "clic para comparar"]);
  card.setNote("Clic en una vuelta para asignarla al piloto A; el siguiente clic en otro piloto la asigna a B. Una vuelta ya elegida se puede reemplazar volviendo a hacer clic.");

  render();
  return { node: card.node, refreshSelection: render };

  function render() {
    const headRow = el("tr",
      el("th.driver", {}, el("span.micro", {}, "Piloto")),
      ...Array.from({ length: maxLap }, (_, i) =>
        el("th.lapno", {}, (i + 1) % 5 === 0 || i === 0 ? String(i + 1) : "")));

    const body = catalogue.drivers.map((d) => {
      const byLap = new Map(d.laps.map((l) => [l.lap, l]));
      return el("tr",
        el("th.driver", {},
          el("div.driver-cell",
            el("span.bar", { style: { background: readable(d.color) } }),
            el("span.abbr", {}, d.driver))),
        ...Array.from({ length: maxLap }, (_, i) => {
          const lap = byLap.get(i + 1);
          if (!lap) return el("td", {}, el("span", { style: { display: "block", width: "17px", height: "19px" } }));
          const slot = selection.findIndex((s) => s.driver === d.driver && s.lap === lap.lap);
          const isSessionBest = isNum(sessionBest) && Math.abs(lap.seconds - sessionBest) < 0.0005;
          const classes = ["lap-cell"];
          if (!lap.clean) classes.push("excluded");
          if (lap.personalBest) classes.push("pb");
          if (isSessionBest) classes.push("session-best");
          return el("td", {},
            el("button", {
              class: classes.join(" "),
              type: "button",
              dataset: slot >= 0 ? { sel: slot === 0 ? "a" : "b" } : {},
              style: { background: lap.compound ? compoundColor(lap.compound) : "#4a5058" },
              title: `${d.driver} · V${lap.lap} · ${lapTime(lap.seconds)}`
                + (lap.compound ? ` · ${compoundLabel(lap.compound)}` : "")
                + (lap.pit ? " · box" : "") + (lap.deleted ? " · anulada" : "")
                + (lap.neutral ? " · SC/VSC" : "") + (lap.yellow ? " · amarilla" : ""),
              onclick: () => pick(d.driver, lap.lap),
            }, lap.pit ? "P" : lap.deleted ? "✕" : ""));
        }));
    });

    mount(grid, el("table", el("thead", headRow), el("tbody", body)));
  }

  function pick(driver, lap) {
    const existing = selection.findIndex((s) => s.driver === driver);
    if (existing >= 0) selection[existing].lap = lap;
    else {
      // Replace the slot that is not the other driver, keeping a real pair.
      selection[1] = { driver, lap };
    }
    onChange();
  }

  function legendRow() {
    return el("div.lap-legend",
      ...["SOFT", "MEDIUM", "HARD", "INTERMEDIATE", "WET"].map((c) =>
        el("span.item", el("span.sw", { style: { background: compoundColor(c) } }), compoundLabel(c))),
      el("span.item", el("span.sw", { style: { background: "#4a5058", opacity: .35 } }), "excluida del filtro de ritmo"),
      el("span.item", el("span.sw", { style: { background: "#4a5058", border: "1px solid #fff" } }), "mejor de la sesión"),
      el("span.item", "P = box · ✕ = anulada · barra inferior = mejor personal"));
  }
}

function explorerExportSpec(catalogue) {
  const rows = catalogue.drivers.map((d) => {
    const best = d.laps.reduce((a, l) => (a && a.seconds <= l.seconds ? a : l), null);
    const clean = d.laps.filter((l) => l.clean).length;
    return {
      accent: d.color,
      cells: [
        { text: d.driver, bold: true },
        { text: String(d.laps.length) },
        { text: String(clean) },
        { text: lapTime(best?.seconds) },
        { text: best?.lap != null ? `V${best.lap}` : DASH, dim: true },
        { text: best?.compound ? compoundShort(best.compound) : DASH, pill: best?.compound ? compoundColor(best.compound) : null },
      ],
    };
  });
  return tableSpec({
    columns: [
      { label: "Piloto", width: 1.4, align: "left" },
      { label: "Vueltas" }, { label: "Representativas" },
      { label: "Mejor" }, { label: "En" }, { label: "Comp." },
    ],
    rows,
    note: "Resumen del explorador de vueltas · RLO·TELEMETRY",
  });
}

/* ========================================================================== */
/* Workspace: traces + sticky map + transport                                  */
/* ========================================================================== */
function workspace(data, dominance, trackChart) {
  const ui = { channels: "essential", mapMode: "dominance", corners: true, speed: 1 };
  const playback = { playing: false, t: 0, total: 0, stop: null, last: 0 };
  const refTime = data.referenceTime || [];
  playback.total = refTime.length ? refTime[refTime.length - 1] : 0;

  const readout = el("div.readout");
  const clock = el("span.clock", {}, "0:00.0 / 0:00.0");
  const scrub = el("input.scrub", {
    type: "range", min: "0", max: "1000", value: "0", step: "1",
    "aria-label": "Posición en la vuelta",
    oninput: (e) => {
      stop();
      const frac = Number(e.target.value) / 1000;
      playback.t = frac * playback.total;
      setCursor(indexForTime(playback.t));
      updateClock();
    },
  });
  const playBtn = el("button.play", { type: "button", title: "Reproducir la vuelta", onclick: toggle }, "▶");

  /* ---- traces ---- */
  const tracesBox = el("div.chart");
  const tracesCard = chartCard({
    id: "lap-compare",
    title: "Canales sincronizados",
    filename: "comparacion-vueltas",
    methodology: data.methodology,
    context: () => exportContext(),
    csv: () => data.distance.map((d, i) => {
      const row = { distancia: d };
      for (const s of data.drivers) {
        row[`${s.driver}_velocidad`] = s.speed[i];
        row[`${s.driver}_acelerador`] = s.throttle[i];
        row[`${s.driver}_freno`] = s.brake[i];
        row[`${s.driver}_marcha`] = s.gear[i];
        row[`${s.driver}_rpm`] = s.rpm[i];
        row[`${s.driver}_drs`] = s.drs[i];
        row[`${s.driver}_gLong`] = s.aLong?.[i];
        row[`${s.driver}_gLat`] = s.aLat?.[i];
        row[`${s.driver}_delta`] = s.delta[i];
      }
      return row;
    }),
  });
  tracesCard.node.querySelector(".card-controls")
    .insertAdjacentElement("beforebegin", transport());
  tracesCard.setBody(tracesBox, legend(data.drivers.map((d, i) => ({
    color: d.color,
    label: `${d.driver} · V${d.lap} · ${d.lapTime}${i === 0 ? " (referencia)" : ""}`,
    line: true, dash: d.styleIndex > 0,
  }))));
  const tracesChart = trackChart(createChart(tracesBox, tracesSpecFor()));
  tracesCard.setChart(tracesChart, tracesSpecFor);
  tracesCard.setControls([
    segmented({
      label: "Canales",
      options: [
        { value: "essential", label: "Esencial", title: "Delta, velocidad, acelerador, freno y marcha" },
        { value: "expert", label: "Expert", title: "Añade RPM, DRS y aceleraciones derivadas" },
      ],
      value: ui.channels,
      onChange: (v) => { ui.channels = v; tracesChart.update(tracesSpecFor()); },
    }),
    segmented({
      label: "Curvas",
      options: [{ value: "on", label: "Mostrar" }, { value: "off", label: "Ocultar" }],
      value: "on",
      onChange: (v) => { ui.corners = v === "on"; tracesChart.update(tracesSpecFor()); },
    }),
  ]);
  tracesCard.setMeta([`referencia ${data.reference}`, `${data.drivers.length} vueltas`, "sincronizadas por distancia"]);
  tracesCard.setNote(`Por encima de 0 el delta indica que ${data.reference} va por delante. En la línea de meta coincide exactamente con la diferencia de tiempo de vuelta.`);

  /* ---- map ---- */
  const mapBox = el("div.chart.trackmap");
  const mapLegend = el("div");
  const mapCard = chartCard({
    id: "track-map",
    title: "Circuito",
    filename: "mapa-circuito",
    methodology: dominance?.methodology || data.methodology,
    context: () => exportContext(),
    csv: () => (dominance
      ? dominance.miniSectors.winner.map((w, i) => ({
        miniSector: i + 1,
        ganador: w === -1 ? "empate" : dominance.drivers[w]?.driver,
        margen: dominance.miniSectors.margin[i],
        ...Object.fromEntries(dominance.drivers.map((d, j) => [`t_${d.driver}`, dominance.miniSectors.times[j][i]])),
      }))
      : data.distance.map((d, i) => ({
        distancia: d,
        ...Object.fromEntries(data.drivers.map((s) => [`${s.driver}_velocidad`, s.speed[i]])),
      }))),
  });
  mapCard.setBody(mapBox, mapLegend);
  const mapChart = trackChart(createChart(mapBox, mapSpecFor()));
  mapCard.setChart(mapChart, mapSpecFor);
  const MAP_MODES = [
    { value: "dominance", label: "Dominancia", title: "Quién es más rápido en cada mini-sector, medido en tiempo" },
    { value: "delta", label: "Delta" },
    { value: "speed", label: "Velocidad" },
    { value: "throttle", label: "Acelerador" },
    { value: "brake", label: "Freno" },
    { value: "gear", label: "Marcha" },
  ].filter((m) => m.value !== "dominance" || dominance);
  mapCard.setControls([
    segmented({
      label: "Modo",
      options: MAP_MODES,
      value: ui.mapMode,
      onChange: (v) => { ui.mapMode = v; mapChart.update(mapSpecFor()); renderMapLegend(); },
    }),
  ]);
  renderMapLegend();

  /* ---- keep both charts on the shared cursor ---- */
  const onCursor = () => { tracesChart.draw(); mapChart.draw(); updateReadout(); };
  sync.listeners.add(onCursor);
  updateReadout();
  updateClock();

  const node = el("div.workspace",
    el("div", tracesCard.node),
    el("div.workspace-map", mapCard.node));
  return node;

  /* ---------------- specs ---------------- */
  function tracesSpecFor() {
    const panels = [
      { key: "delta", label: `Δ vs ${data.reference} (s)`, weight: 1.4, type: "line", format: (v) => v.toFixed(2) },
      { key: "speed", label: "Velocidad (km/h)", weight: 2, type: "line", format: (v) => String(Math.round(v)) },
      { key: "throttle", label: "Acelerador (%)", weight: 1.1, type: "line", domain: [0, 105], ticks: [0, 50, 100], format: (v) => String(Math.round(v)) },
      { key: "brake", label: "Freno", weight: 0.65, type: "step", domain: [0, 1.15], ticks: [0, 1], format: (v) => (v >= 1 ? "ON" : "OFF") },
      { key: "gear", label: "Marcha", weight: 0.9, type: "step", format: (v) => String(Math.round(v)) },
    ];
    if (ui.channels === "expert") {
      panels.push({ key: "rpm", label: "RPM", weight: 1, type: "line", format: (v) => `${Math.round(v / 1000)}k` });
      panels.push({ key: "drs", label: "DRS", weight: 0.55, type: "step", domain: [0, 1.15], ticks: [0, 1], format: (v) => (v >= 1 ? "ON" : "OFF") });
      if (data.drivers.some((d) => d.aLong)) {
        panels.push({ key: "aLong", label: "G longitudinal (derivado)", weight: 1, type: "line", format: (v) => v.toFixed(1) });
      }
      if (data.drivers.some((d) => d.aLat)) {
        panels.push({ key: "aLat", label: "G lateral (derivado)", weight: 1, type: "line", format: (v) => v.toFixed(1) });
      }
    }
    return {
      ...tracesSpec({
        distance: data.distance,
        panels,
        series: data.drivers.map((d) => ({
          id: d.driver, label: d.driver, color: d.color, styleIndex: d.styleIndex,
          values: {
            delta: d.delta, speed: d.speed, throttle: d.throttle, brake: d.brake,
            gear: d.gear, rpm: d.rpm, drs: d.drs, aLong: d.aLong, aLat: d.aLat,
          },
        })),
        corners: ui.corners ? data.corners : [],
        sectors: data.sectorBounds,
        cursor: () => sync.index,
        tooltip: ({ index }) => channelTooltip(index),
      }),
      onActive: (payload) => setCursor(payload ? payload.index : null),
    };
  }

  function mapSpecFor() {
    const speeds = data.drivers.map((d) => d.speed);
    const ref = data.drivers[0];
    const other = data.drivers[1];
    const allSpeed = speeds.flat().filter(isNum);
    const speedRange = [Math.min(...allSpeed), Math.max(...allSpeed)];
    // The delta map paints the RATE of gain so a straight where nothing happens
    // does not keep the colour of the corner before it.
    const rate = other ? other.delta.map((v, i) => (i === 0 ? 0 : v - other.delta[i - 1])) : [];
    const rateScale = rate.length ? Math.max(...rate.map(Math.abs)) || 1 : 1;

    const colorAt = (i) => {
      switch (ui.mapMode) {
        case "speed":
          return speedRamp((ref.speed[i] - speedRange[0]) / (speedRange[1] - speedRange[0] || 1));
        case "throttle":
          return speedRamp((ref.throttle[i] || 0) / 100);
        case "brake":
          return ref.brake[i] ? "#e2544a" : NEUTRAL;
        case "gear": {
          const g = ref.gear[i] || 1;
          return speedRamp((g - 1) / 7);
        }
        case "delta":
          return other ? deltaRamp(-rate[i], rateScale * 0.5) : NEUTRAL;
        default: {
          if (!dominance) return NEUTRAL;
          const seg = segmentAt(i);
          const winner = dominance.miniSectors.winner[seg];
          if (winner === -1 || winner == null) return NEUTRAL;
          return readable(dominance.drivers[winner]?.color);
        }
      }
    };

    mapCard.setMeta([
      dominance ? `${dominance.miniSectorCount} mini-sectores` : null,
      `${Math.round(data.lapDistance)} m`,
      ui.mapMode === "dominance" ? "por tiempo, no por punta" : MAP_MODES.find((m) => m.value === ui.mapMode)?.label,
    ]);

    return {
      ...trackMapSpec({
        x: ref.x || [],
        y: ref.y || [],
        corners: data.corners,
        colorAt,
        markers: () => (Number.isFinite(sync.index)
          ? data.drivers
            .filter((d) => d.x && d.y)
            .map((d) => ({ x: d.x[sync.index], y: d.y[sync.index], color: d.color, label: d.driver }))
          : []),
        tooltip: ({ index }) => channelTooltip(index),
      }),
      onActive: (payload) => setCursor(payload ? payload.index : null),
    };
  }

  function segmentAt(i) {
    if (!dominance) return 0;
    const frac = data.distance[i] / data.lapDistance;
    return Math.min(dominance.miniSectorCount - 1, Math.max(0, Math.floor(frac * dominance.miniSectorCount)));
  }

  function channelTooltip(index) {
    if (!Number.isFinite(index)) return "";
    const rows = [["Distancia", `${Math.round(data.distance[index])} m`]];
    for (const d of data.drivers) {
      rows.push([`${d.driver} vel.`, `${Math.round(d.speed[index])} km/h`]);
    }
    for (const d of data.drivers.slice(1)) {
      rows.push([`Δ ${d.driver}`, `${delta(d.delta[index])} s`]);
    }
    if (ui.channels === "expert" && data.drivers[0].aLong) {
      for (const d of data.drivers) {
        rows.push([`${d.driver} G long.`, `${num(d.aLong[index], 1)} g`]);
      }
    }
    const near = nearestCorner(data.corners, data.distance[index]);
    return tipHtml("Punto de la vuelta", "#46d5c8", rows, near ? `Curva ${near.label}` : null);
  }

  /* ---------------- transport ---------------- */
  function transport() {
    return el("div.transport",
      playBtn,
      scrub,
      clock,
      segmented({
        options: [
          { value: 0.5, label: "0.5×" },
          { value: 1, label: "1×" },
          { value: 2, label: "2×" },
        ],
        value: 1,
        onChange: (v) => { ui.speed = Number(v); },
      }),
      readout);
  }

  function indexForTime(t) {
    if (!refTime.length) return null;
    let lo = 0;
    let hi = refTime.length - 1;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (refTime[mid] < t) lo = mid + 1; else hi = mid;
    }
    return lo;
  }

  function fmt(seconds) {
    const s = Math.max(0, seconds || 0);
    const m = Math.floor(s / 60);
    return `${m}:${(s - m * 60).toFixed(1).padStart(4, "0")}`;
  }

  function updateClock() {
    clock.textContent = `${fmt(playback.t)} / ${fmt(playback.total)}`;
    if (playback.total) scrub.value = String(Math.round((playback.t / playback.total) * 1000));
  }

  function updateReadout() {
    const i = sync.index;
    if (!Number.isFinite(i)) {
      mount(readout, el("span.micro", {}, "pasa el cursor por cualquier canal o por el circuito"));
      return;
    }
    mount(readout,
      el("span.r", el("span.micro", {}, `${Math.round(data.distance[i])} m`)),
      ...data.drivers.map((d) => el("span.r",
        el("span.bar", { style: { background: readable(d.color) } }),
        `${d.driver} ${Math.round(d.speed[i])} km/h`,
        d.delta && d !== data.drivers[0] ? ` (${delta(d.delta[i], 2)})` : "")));
  }

  function step(now) {
    if (!playback.playing) return;
    if (!playback.last) playback.last = now;
    playback.t += ((now - playback.last) / 1000) * ui.speed;
    playback.last = now;
    if (playback.t >= playback.total) {
      playback.t = playback.total;
      setCursor(indexForTime(playback.t));
      updateClock();
      stop();
      return;
    }
    setCursor(indexForTime(playback.t));
    updateClock();
  }

  function play() {
    if (!playback.total) return;
    if (playback.t >= playback.total) playback.t = 0;
    playback.playing = true;
    playback.last = 0;
    playBtn.textContent = "⏸";
    playback.stop = frameLoop(step);
  }

  function stop() {
    playback.playing = false;
    playback.stop?.();
    playback.stop = null;
    playBtn.textContent = "▶";
  }

  function toggle() { playback.playing ? stop() : play(); }

  function renderMapLegend() {
    if (ui.mapMode === "dominance" && dominance) {
      mount(mapLegend, legend([
        ...dominance.drivers.map((d) => ({ color: d.color, label: `${d.driver} · ${d.lapTime}` })),
        { color: NEUTRAL, label: `empate (< ${num(dominance.miniSectors.threshold, 3)} s)` },
      ]));
    } else if (ui.mapMode === "delta") {
      mount(mapLegend, legend([
        { color: "#46d5c8", label: `${data.drivers[1]?.driver} gana tiempo` },
        { color: NEUTRAL, label: "sin diferencia" },
        { color: "#e2544a", label: `${data.drivers[0]?.driver} gana tiempo` },
      ]));
    } else if (ui.mapMode === "brake") {
      mount(mapLegend, legend([
        { color: "#e2544a", label: `freno de ${data.drivers[0]?.driver}` },
        { color: NEUTRAL, label: "sin freno" },
      ]));
    } else {
      const label = MAP_MODES.find((m) => m.value === ui.mapMode)?.label || "";
      mount(mapLegend, legend([
        { color: speedRamp(0), label: `${label} bajo` },
        { color: speedRamp(0.5), label: "" },
        { color: speedRamp(1), label: `${label} alto` },
      ]));
    }
  }
}

function nearestCorner(corners, distance) {
  if (!corners?.length) return null;
  let best = null;
  let bestDist = Infinity;
  for (const c of corners) {
    const d = Math.abs(c.distance - distance);
    if (d < bestDist) { bestDist = d; best = c; }
  }
  return bestDist < 120 ? best : null;
}

/* ========================================================================== */
/* Braking                                                                     */
/* ========================================================================== */
async function loadBraking(slot, driversSpec) {
  const abbrs = driversSpec.split(",").map((s) => s.split(":")[0]).filter(Boolean).join(",");
  mount(slot, el("section.card",
    el("header.card-head", el("div.head-text", el("h3", {}, "Frenadas"), el("div.meta", el("span", {}, "cargando…")))),
    el("div.card-body", el("div.skeleton", { style: { height: "160px" } }))));
  let data;
  try {
    data = await api.braking(state.base, abbrs);
  } catch (error) {
    mount(slot, el("section.card",
      el("header.card-head", el("div.head-text", el("h3", {}, "Frenadas"))),
      el("div.card-body", emptyState("No disponible", error.message))));
    return;
  }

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

  const card = chartCard({
    id: "braking",
    title: "Frenadas por curva",
    filename: "frenadas",
    methodology: {
      source: "Telemetría de velocidad y posición de la vuelta rápida de cada piloto (FastF1).",
      filtering: "Se busca el primer toque de freno que alimenta cada curva, cortando en un hueco real de acelerador para no confundirlo con la frenada de la curva anterior.",
      calculation: "Punto de frenada = metros antes de la referencia de curva. Velocidad mínima = mínimo dentro de la ventana de la curva. Deceleración = pico de la derivada de la velocidad, en g.",
      assumptions: "La referencia de curva es la que publica FastF1 para el circuito.",
      limitations: "Cuando la señal no permite determinar una métrica con fiabilidad se muestra «—» en lugar de estimarla. Son valores derivados, no la telemetría del equipo.",
    },
    context: () => exportContext(),
    csv: () => data.corners.flatMap((corner, i) => data.drivers.map((d) => ({
      curva: `T${corner}`, piloto: d.driver,
      frenada_m: d.corners[i]?.brakePoint ?? "",
      entrada_kmh: d.corners[i]?.entry ?? "",
      minima_kmh: d.corners[i]?.apex ?? "",
      decel_g: d.corners[i]?.peakDecel ?? "",
      gLateral: d.corners[i]?.latG ?? "",
    }))),
  });
  card.setBody(dataTable({ head, rows }));
  card.setMeta(["vuelta rápida de cada piloto", `${data.corners.length} curvas`, "derivado de velocidad y trayectoria"]);
  card.setExportSpec(() => tableSpec({
    columns: head.map((h, i) => ({ label: h.label, align: i === 0 ? "left" : "right", width: i === 0 ? 1.2 : 1 })),
    rows: rows.map((cells) => ({ cells: cells.map((td) => ({ text: td.textContent, dim: td.classList.contains("none") })) })),
    note: "Frenadas por curva · RLO·TELEMETRY",
  }));
  card.setNote("Cuando la telemetría pública no permite calcular una métrica con fiabilidad se muestra «—»: no se estima.");
  mount(slot, card.node);
}
