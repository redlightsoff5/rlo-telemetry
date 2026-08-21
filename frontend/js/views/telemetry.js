/* ==========================================================================
   TELEMETRÍA
   --------------------------------------------------------------------------
   Answers "why is it faster". Any lap against any lap — not just the two
   fastest — aligned on distance rather than on sample index, so the delta at
   the line is exactly the lap-time difference. The track maps then place that
   difference on the circuit.
   ========================================================================== */

import { el, mount } from "../dom.js";
import { api } from "../api.js";
import { state, exportContext } from "../state.js";
import { withState, emptyState } from "../ui/states.js";
import { chartCard } from "../ui/card.js";
import { segmented, selectControl, legend } from "../ui/controls.js";
import { createChart } from "../charts/engine.js";
import { tracesSpec } from "../charts/traces.js";
import { trackMapSpec, speedRamp, deltaRamp, NEUTRAL } from "../charts/trackmap.js";
import { tipHtml } from "./pace.js";
import { DASH, lapTime, delta, num, isNum, readable } from "../format.js";

export async function renderTelemetry(target, { trackChart }) {
  return withState(target, async () => {
    const catalogue = await api.lapsCatalogue(state.base);
    return build(catalogue, trackChart);
  }, { steps: ["Descargando el catálogo de vueltas", "Preparando comparador"] });
}

function build(catalogue, trackChart) {
  const root = el("div");
  root.append(el("div.section-head",
    el("div",
      el("h2", {}, "Telemetría"),
      el("p.lede", {}, "Comparación de vueltas sincronizada por distancia y dominancia por mini-sectores medida en tiempo.")),
    el("div.rule")));

  const drivers = catalogue.drivers;
  if (drivers.length < 2) {
    root.append(emptyState("Telemetría no disponible", "Esta sesión no tiene vueltas suficientes para comparar."));
    return root;
  }

  // Default: the two quickest laps of the session, which is the comparison
  // people want first — but every slot can be pointed at any lap.
  const selection = [
    { driver: drivers[0].driver, lap: drivers[0].bestLap },
    { driver: drivers[1].driver, lap: drivers[1].bestLap },
    { driver: "", lap: null },
  ];

  const pickerRow = el("div.card-controls", { style: { borderRadius: "var(--r-lg)", border: "1px solid var(--border)", marginBottom: "var(--s-4)" } });
  const compareSlot = el("div");
  const mapSlot = el("div");
  const brakingSlot = el("div");
  root.append(pickerRow, compareSlot, mapSlot, brakingSlot);

  renderPickers();
  refresh();

  return root;

  function renderPickers() {
    const controls = selection.map((slot, index) => {
      const driverOptions = [
        ...(index === 2 ? [{ value: "", label: "— ninguno —" }] : []),
        ...drivers.map((d) => ({ value: d.driver, label: `${d.driver} · ${lapTime(d.bestSeconds)}` })),
      ];
      const lapsFor = drivers.find((d) => d.driver === slot.driver)?.laps || [];
      const lapOptions = lapsFor.map((l) => ({
        value: String(l.lap),
        label: `V${l.lap} · ${lapTime(l.seconds)}${l.clean ? "" : " ·"}`,
      }));
      return el("div.control-group", { style: { gap: "var(--s-1)" } },
        el("span.micro", {}, `Piloto ${String.fromCharCode(65 + index)}`),
        selectControl({
          options: driverOptions,
          value: slot.driver,
          onChange: (value) => {
            slot.driver = value;
            const d = drivers.find((x) => x.driver === value);
            slot.lap = d ? d.bestLap : null;
            renderPickers();
            refresh();
          },
        }),
        slot.driver ? selectControl({
          options: lapOptions,
          value: String(slot.lap ?? ""),
          onChange: (value) => { slot.lap = Number(value); refresh(); },
        }) : null);
    });
    mount(pickerRow, controls);
  }

  function activeSpec() {
    return selection.filter((s) => s.driver).map((s) => `${s.driver}:${s.lap || ""}`).join(",");
  }

  async function refresh() {
    const spec = activeSpec();
    if (spec.split(",").length < 2) {
      mount(compareSlot, el("section.card", el("div.card-body",
        emptyState("Elige dos vueltas", "Selecciona al menos dos pilotos para comparar."))));
      mount(mapSlot, el("div"));
      return;
    }
    mount(compareSlot, el("section.card", el("div.card-body", el("div.skeleton", { style: { height: "420px" } }))));
    mount(mapSlot, el("section.card", el("div.card-body", el("div.skeleton", { style: { height: "300px" } }))));

    try {
      const [compare, dominance] = await Promise.all([
        api.lapCompare(state.base, spec),
        api.dominance(state.base, spec.split(",").slice(0, 3).join(",")).catch(() => null),
      ]);
      mount(compareSlot, lapCompareCard(compare, trackChart).node);
      if (dominance) mount(mapSlot, trackMapsCard(dominance, trackChart).node);
      else mount(mapSlot, el("div"));
      loadBraking(brakingSlot, spec);
    } catch (error) {
      mount(compareSlot, el("section.card", el("div.card-body", emptyState("No disponible", error.message))));
      mount(mapSlot, el("div"));
    }
  }
}

/* ========================================================================== */
/* Lap compare                                                                 */
/* ========================================================================== */
function lapCompareCard(data, trackChart) {
  const ui = { corners: true, channels: "core" };

  const card = chartCard({
    id: "lap-compare",
    title: "Comparación de vueltas",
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
        row[`${s.driver}_delta`] = s.delta[i];
      }
      return row;
    }),
  });

  const box = el("div.chart");
  card.setBody(box, legend(data.drivers.map((d, i) => ({
    color: d.color, label: `${d.driver} · V${d.lap} · ${d.lapTime}${i === 0 ? " (referencia)" : ""}`, line: true, dash: d.styleIndex > 0,
  }))));

  const chart = trackChart(createChart(box, spec()));
  card.setChart(chart);
  card.setControls([
    segmented({
      label: "Canales",
      options: [
        { value: "core", label: "Delta · Vel · Acel · Freno · Marcha" },
        { value: "full", label: "+ RPM · DRS" },
      ],
      value: ui.channels,
      onChange: (v) => { ui.channels = v; chart.update(spec()); },
    }),
    segmented({
      label: "Curvas",
      options: [{ value: "on", label: "Mostrar" }, { value: "off", label: "Ocultar" }],
      value: ui.corners ? "on" : "off",
      onChange: (v) => { ui.corners = v === "on"; chart.update(spec()); },
    }),
  ]);

  card.setMeta([
    `referencia ${data.reference}`,
    `${data.drivers.length} vueltas`,
    "sincronizadas por distancia",
  ]);
  card.setNote(`Convención del delta: por encima de 0, ${data.reference} va por delante; por debajo de 0, va por detrás. En la línea de meta el delta coincide exactamente con la diferencia de tiempo de vuelta.`);

  return card;

  function spec() {
    const panels = [
      { key: "delta", label: `Δ tiempo vs ${data.reference} (s)`, weight: 1.5, type: "line", format: (v) => v.toFixed(2) },
      { key: "speed", label: "Velocidad (km/h)", weight: 2, type: "line", format: (v) => String(Math.round(v)) },
      { key: "throttle", label: "Acelerador (%)", weight: 1.1, type: "line", domain: [0, 105], ticks: [0, 50, 100], format: (v) => String(Math.round(v)) },
      { key: "brake", label: "Freno", weight: 0.7, type: "step", domain: [0, 1.15], ticks: [0, 1], format: (v) => (v >= 1 ? "ON" : "OFF") },
      { key: "gear", label: "Marcha", weight: 1, type: "step", format: (v) => String(Math.round(v)) },
    ];
    if (ui.channels === "full") {
      panels.push({ key: "rpm", label: "RPM", weight: 1.1, type: "line", format: (v) => `${Math.round(v / 1000)}k` });
      panels.push({ key: "drs", label: "DRS", weight: 0.6, type: "step", domain: [0, 1.15], ticks: [0, 1], format: (v) => (v >= 1 ? "ON" : "OFF") });
    }

    return tracesSpec({
      distance: data.distance,
      panels,
      series: data.drivers.map((d) => ({
        id: d.driver, label: d.driver, color: d.color, styleIndex: d.styleIndex,
        values: { delta: d.delta, speed: d.speed, throttle: d.throttle, brake: d.brake, gear: d.gear, rpm: d.rpm, drs: d.drs },
      })),
      corners: ui.corners ? data.corners : [],
      sectors: data.sectorBounds,
      tooltip: ({ index }) => {
        const rows = [["Distancia", `${Math.round(data.distance[index])} m`]];
        for (const d of data.drivers) {
          rows.push([`${d.driver} velocidad`, `${Math.round(d.speed[index])} km/h`]);
        }
        for (const d of data.drivers.slice(1)) {
          rows.push([`Δ ${d.driver}`, `${delta(d.delta[index])} s`]);
        }
        const near = nearestCorner(data.corners, data.distance[index]);
        return tipHtml("Punto de la vuelta", "#46d5c8", rows, near ? `Curva ${near.label}` : null);
      },
    });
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
/* Track maps: dominance | speed | delta                                       */
/* ========================================================================== */
function trackMapsCard(data, trackChart) {
  const ui = { mode: "dominance" };
  const card = chartCard({
    id: "track-map",
    title: "Mapa del circuito",
    filename: "mapa-circuito",
    methodology: data.methodology,
    context: () => exportContext(),
    csv: () => data.miniSectors.winner.map((w, i) => ({
      miniSector: i + 1,
      ganador: w === -1 ? "empate" : data.drivers[w]?.driver,
      margen: data.miniSectors.margin[i],
      ...Object.fromEntries(data.drivers.map((d, j) => [`t_${d.driver}`, data.miniSectors.times[j][i]])),
    })),
  });

  const box = el("div.chart.trackmap");
  const legendBox = el("div");
  card.setBody(box, legendBox);
  const chart = trackChart(createChart(box, spec()));
  card.setChart(chart);

  card.setControls([
    segmented({
      label: "Vista",
      options: [
        { value: "dominance", label: "Dominancia", title: "Quién es más rápido en cada mini-sector, medido en tiempo" },
        { value: "speed", label: "Velocidad" },
        { value: "delta", label: "Delta" },
      ],
      value: ui.mode,
      onChange: (v) => { ui.mode = v; chart.update(spec()); renderLegend(); },
    }),
  ]);
  renderLegend();
  return card;

  function renderLegend() {
    if (ui.mode === "dominance") {
      mount(legendBox, legend([
        ...data.drivers.map((d) => ({ color: d.color, label: `${d.driver} · ${d.lapTime}` })),
        { color: NEUTRAL, label: `empate (< ${num(data.miniSectors.threshold, 3)} s)` },
      ]));
    } else if (ui.mode === "speed") {
      mount(legendBox, legend([
        { color: speedRamp(0), label: "más lento" },
        { color: speedRamp(0.5), label: "" },
        { color: speedRamp(1), label: "más rápido" },
      ]));
    } else {
      mount(legendBox, legend([
        { color: "#46d5c8", label: `${data.drivers[1]?.driver} gana tiempo` },
        { color: NEUTRAL, label: "sin diferencia" },
        { color: "#e2544a", label: `${data.drivers[0]?.driver} gana tiempo` },
      ]));
    }
  }

  function spec() {
    const speeds = data.speed[0] || [];
    const speedRange = [Math.min(...speeds), Math.max(...speeds)];
    // The delta map paints the RATE of gain, so a long straight where nothing
    // happens does not accumulate colour from an earlier corner.
    const rate = data.delta.map((v, i) => (i === 0 ? 0 : v - data.delta[i - 1]));
    const rateScale = Math.max(...rate.map(Math.abs)) || 1;

    card.setMeta([
      `${data.miniSectorCount} mini-sectores`,
      `${Math.round(data.lapDistance)} m`,
      ui.mode === "dominance" ? "decidido por tiempo, no por velocidad punta" : null,
    ]);
    card.setNote(ui.mode === "dominance"
      ? `Un mini-sector se pinta neutro cuando la diferencia es menor de ${num(data.miniSectors.threshold, 3)} s: por debajo de ese margen el ganador está dentro del ruido de la señal de posición.`
      : ui.mode === "delta"
        ? "El color indica dónde gana tiempo cada piloto, no la diferencia acumulada."
        : `Gradiente de velocidad de ${data.drivers[0]?.driver} a lo largo de la vuelta.`);

    return trackMapSpec({
      x: data.x,
      y: data.y,
      corners: data.corners,
      colorAt: (i) => {
        if (ui.mode === "speed") {
          const t = (speeds[i] - speedRange[0]) / (speedRange[1] - speedRange[0] || 1);
          return speedRamp(t);
        }
        if (ui.mode === "delta") return deltaRamp(-rate[i], rateScale * 0.5);
        const segment = data.segment[i];
        const winner = data.miniSectors.winner[segment];
        if (winner === -1 || winner == null) return NEUTRAL;
        return readable(data.drivers[winner]?.color);
      },
      tooltip: ({ index }) => {
        const segment = data.segment[index];
        const winner = data.miniSectors.winner[segment];
        const rows = data.drivers.map((d, j) => [
          d.driver, `${num(data.miniSectors.times[j][segment], 3)} s`,
        ]);
        rows.push(["Δ", `${num(data.miniSectors.margin[segment], 3)} s`]);
        if (ui.mode === "speed" || ui.mode === "delta") {
          data.drivers.forEach((d, j) => {
            if (data.speed[j]) rows.push([`${d.driver} vel.`, `${Math.round(data.speed[j][index])} km/h`]);
          });
        }
        return tipHtml(
          `Mini-sector ${segment + 1}`,
          winner === -1 ? NEUTRAL : data.drivers[winner]?.color,
          rows,
          winner === -1 ? "Empate dentro del margen" : `Más rápido: ${data.drivers[winner]?.driver}`);
      },
    });
  }
}

/* ========================================================================== */
/* Braking analysis                                                            */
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

  const head = ["Curva", ...data.drivers.flatMap((d) => [
    `${d.driver} frenada`, `${d.driver} v. mín`, `${d.driver} decel.`,
  ])];

  const headRow = el("tr", head.map((h, i) =>
    el("th", { class: i === 0 ? "col-driver" : "" }, h)));

  const bodyRows = data.corners.map((corner, index) => {
    const cells = data.drivers.flatMap((d) => {
      const row = d.corners[index];
      return [
        cell(row?.brakePoint, (v) => `${Math.round(v)} m`),
        cell(row?.apex, (v) => `${Math.round(v)} km/h`),
        cell(row?.peakDecel, (v) => `${v.toFixed(1)} g`),
      ];
    });
    return el("tr", el("td.col-driver", {}, `T${corner}`), cells);
  });

  const table = el("table.data", el("thead", headRow), el("tbody", bodyRows));

  mount(slot, el("section.card",
    el("header.card-head",
      el("div.head-text",
        el("h3", {}, "Frenadas por curva"),
        el("div.meta",
          el("span", {}, "vuelta rápida de cada piloto"),
          el("span", {}, "derivado de velocidad y trayectoria")))),
    el("div.card-body.flush", el("div.table-wrap", table)),
    el("div.card-note", {},
      "Punto de frenada: metros antes de la referencia de curva en los que se detecta el primer toque de freno de la vuelta. Cuando la señal no permite determinar una métrica con fiabilidad se muestra «—» en lugar de estimarla.")));

  function cell(value, format) {
    return isNum(value) ? el("td", {}, format(value)) : el("td.none", {}, DASH);
  }
}
