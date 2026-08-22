/* ==========================================================================
   Watermark conformance — every component, every output size.
   --------------------------------------------------------------------------
   The rule this enforces is that @RedLightsOff5 appears on EVERY visual the
   application produces, and that it is applied by the renderer rather than by
   the thing being rendered. A rule like that cannot be kept by convention: it
   has to be a test that fails, because the failure mode is silent — a new chart
   ships, nobody notices the corner is empty, and the image is already on the
   internet.

   So the test drives the real modules through the real render paths against a
   real canvas, and reads back what was actually drawn. It does not inspect the
   source, it does not trust `brandStyle`, and it does not stub the engine.

   HOW IT READS THE RESULT
   -----------------------
   `CanvasRenderingContext2D.prototype.fillText` is wrapped so that every string
   drawn is recorded against the canvas it landed on. A cell passes when the
   handle is among the strings that canvas received. That is as close to "did a
   human see it" as a headless check can get: it fails if the mark is not drawn,
   if it is drawn at zero alpha (which would be a separate assertion — see
   below), or if a render path forgets to call the watermark at all.

   Opacity is checked too. A mark drawn at alpha 0 is not a mark, so each cell
   also records the globalAlpha in force when the handle was drawn and fails it
   outside the range the brief specifies.

   DOM components — a table, a text card, an empty state — have no canvas, so
   they are checked for the signature node instead, and for it being visible.

   RUN IT
   ------
   Open /tests/watermark.html with the app served. The page prints the matrix
   and sets `window.__watermarkResult` for a driver to read.
   ========================================================================== */

import { createChart, WATERMARK_HANDLE, exportPixelRatio } from "../js/charts/engine.js";
import { composeSocial, composeSplit, chartPNG, SOCIAL_FORMATS } from "../js/export/social.js";
import { tableImages } from "../js/export/tableImage.js";
import { chartCard } from "../js/ui/card.js";
import { emptyState, errorState } from "../js/ui/states.js";

import { rankingSpec } from "../js/charts/ranking.js";
import { spreadSpec } from "../js/charts/spread.js";
import { scatterSpec } from "../js/charts/scatter.js";
import { tracesSpec } from "../js/charts/traces.js";
import { ggSpec } from "../js/charts/gg.js";
import { trackMapSpec } from "../js/charts/trackmap.js";
import { stackedSpec } from "../js/charts/stacked.js";
import { linesSpec } from "../js/charts/lines.js";
import { progressionSpec } from "../js/charts/progression.js";
import { radarSpec } from "../js/charts/radar.js";
import { cornerCompareSpec } from "../js/charts/cornerCompare.js";
import { stintTimelineSpec } from "../js/charts/stintTimeline.js";
import { stintTraceSpec } from "../js/charts/stintTrace.js";
import { energyTraceSpec } from "../js/charts/energyTrace.js";
import { waterfallSpec } from "../js/charts/waterfall.js";

/* ---------------- The recorder ---------------- */
const drawn = new WeakMap();     // canvas -> { texts:[], alphas:{text:alpha} }

function record(canvas) {
  let entry = drawn.get(canvas);
  if (!entry) { entry = { texts: [], alphas: [] }; drawn.set(canvas, entry); }
  return entry;
}

const nativeFillText = CanvasRenderingContext2D.prototype.fillText;
CanvasRenderingContext2D.prototype.fillText = function (text, ...rest) {
  const entry = record(this.canvas);
  entry.texts.push(String(text));
  if (String(text).includes(WATERMARK_HANDLE)) entry.alphas.push(this.globalAlpha);
  return nativeFillText.call(this, text, ...rest);
};

/* Composition has to be followed, or the test lies about the thing it exists
   to check. A social card does not draw the chart's watermark itself: the chart
   is rendered onto its own canvas, watermark and all, and that canvas is then
   `drawImage`d into the frame. Recording only per-canvas therefore sees a bare
   footer and reports a missing mark that is plainly there in the file.

   So a drawImage carries the source canvas's record into the destination. The
   test then asks the same question a reader would: is the handle in THIS
   image — however it got there. */
const nativeDrawImage = CanvasRenderingContext2D.prototype.drawImage;
CanvasRenderingContext2D.prototype.drawImage = function (source, ...rest) {
  const from = source instanceof HTMLCanvasElement ? drawn.get(source) : null;
  if (from) {
    const into = record(this.canvas);
    into.texts.push(...from.texts);
    into.alphas.push(...from.alphas);
  }
  return nativeDrawImage.call(this, source, ...rest);
};

/* Two different jobs, two different opacities, and the test knows which output
   is supposed to have which.

   A bare chart — on screen, at full screen, as a PNG — carries ONE mark and it
   is discreet: it sits over the plot and must never compete with the data.

   A framed export — any social format, and a table image, both of which go
   through `brandFrame` — carries TWO. The footer handle is the identifier the
   image travels under and is meant to be plainly legible; the one inside the
   plate is the quiet one that survives a crop. Asserting a single opacity band
   for both would force one of them to be wrong, so each is checked for the job
   it has. */
const QUIET_MIN = 0.10;
const QUIET_MAX = 0.30;
const LOUD_MIN = 0.80;

function handleAlphas(canvas) {
  const entry = drawn.get(canvas);
  if (!entry) return null;
  if (!entry.texts.some((t) => t.includes(WATERMARK_HANDLE))) return [];
  return entry.alphas;
}

/** A canvas the engine drew on its own: exactly one discreet mark. */
function checkCanvas(canvas) {
  const alphas = handleAlphas(canvas);
  if (alphas === null) return { pass: false, why: "nada dibujado en este lienzo" };
  if (!alphas.length) return { pass: false, why: "sin @RedLightsOff5" };
  const bad = alphas.filter((a) => !(a >= QUIET_MIN && a <= QUIET_MAX));
  if (bad.length) {
    return { pass: false, why: `opacidad ${bad[0].toFixed(2)} fuera de ${QUIET_MIN}–${QUIET_MAX}` };
  }
  return { pass: true, why: `discreta α ${Math.max(...alphas).toFixed(2)}` };
}

/** A composed export: a legible mark in the footer AND a quiet one in the plate. */
function checkFramed(canvas) {
  const alphas = handleAlphas(canvas);
  if (alphas === null) return { pass: false, why: "nada dibujado en este lienzo" };
  if (!alphas.length) return { pass: false, why: "sin @RedLightsOff5" };
  const loud = alphas.filter((a) => a >= LOUD_MIN);
  const quiet = alphas.filter((a) => a >= QUIET_MIN && a <= QUIET_MAX);
  if (!loud.length) return { pass: false, why: "sin handle legible en el pie" };
  if (!quiet.length) return { pass: false, why: "sin marca discreta dentro del visual" };
  return { pass: true, why: `pie α ${Math.max(...loud).toFixed(2)} · interior α ${Math.max(...quiet).toFixed(2)}` };
}

/* ---------------- Synthetic data ---------------- */
const COLORS = ["#27F4D2", "#FF8000", "#E8002D", "#3671C6"];
const DRIVERS = ["ANT", "NOR", "LEC", "VER"];
const n = 120;
const dist = Array.from({ length: n }, (_, i) => (i / (n - 1)) * 4200);
const wave = (amp, off, k) => dist.map((d) => off + amp * Math.sin((d / 4200) * Math.PI * 2 * k));

const SPECS = {
  ranking: () => rankingSpec({
    rows: DRIVERS.map((d, i) => ({ id: d, label: d, sublabel: "Equipo", color: COLORS[i], value: 300 - i * 4 })),
    format: (v) => `${v.toFixed(1)} km/h`, axisLabel: "Velocidad máxima",
  }),
  spread: () => spreadSpec({
    rows: DRIVERS.map((d, i) => ({
      id: d, label: d, sublabel: "10 vueltas", color: COLORS[i],
      median: 71 + i * 0.2, best: 70.8 + i * 0.2, p25: 70.9 + i * 0.2, p75: 71.3 + i * 0.2,
      n: 10, value: 71 + i * 0.2, delta: i * 0.2,
    })),
    valueLabel: "Tiempo por vuelta", format: (v) => v.toFixed(3),
    bestLabel: "mejor vuelta",
  }),
  scatter: () => scatterSpec({
    points: DRIVERS.map((d, i) => ({ id: d, label: d, color: COLORS[i], x: 70 + i, y: 0.3 + i * 0.1 })),
    xLabel: "Mejor vuelta", yLabel: "Variación central",
  }),
  traces: () => tracesSpec({
    distance: dist,
    panels: [
      { key: "delta", label: "Delta", type: "delta", h: 90, format: (v) => v.toFixed(2) },
      { key: "speed", label: "Velocidad", type: "line", h: 120, format: (v) => `${Math.round(v)}` },
    ],
    series: DRIVERS.slice(0, 2).map((d, i) => ({
      id: d, label: d, color: COLORS[i], styleIndex: i,
      values: { delta: wave(0.3, 0, 2), speed: wave(90, 220, 3) },
    })),
    corners: [{ distance: 900, label: "1" }, { distance: 2400, label: "7" }],
    sectors: [{ distance: 1400, label: "S1" }, { distance: 3000, label: "S2" }],
  }),
  gg: () => ggSpec({
    series: DRIVERS.slice(0, 2).map((d, i) => ({
      id: d, label: d, color: COLORS[i],
      x: wave(3.5, 0, 5), y: wave(2.5, -0.5, 3),
    })),
  }),
  trackmap: () => trackMapSpec({
    x: dist.map((d) => Math.cos((d / 4200) * Math.PI * 2) * 800),
    y: dist.map((d) => Math.sin((d / 4200) * Math.PI * 2) * 500),
    corners: [{ label: "1", x: 800, y: 0 }, { label: "5", x: -800, y: 0 }],
    colorAt: (i) => COLORS[i % COLORS.length],
    caption: "prueba",
  }),
  stacked: () => stackedSpec({
    rows: DRIVERS.map((d, i) => ({
      id: d, label: d, sublabel: "V20", color: COLORS[i], available: true,
      parts: [{ key: "a", value: 40 }, { key: "b", value: 25 }, { key: "c", value: 35 }],
    })),
    segments: [{ key: "a", label: "A fondo", color: "#46d5c8" },
      { key: "b", label: "Parcial", color: "#f5c518" },
      { key: "c", label: "Frenada", color: "#3671c6" }],
    format: (v) => `${v.toFixed(1)} %`,
  }),
  lines: () => linesSpec({
    series: DRIVERS.slice(0, 3).map((d, i) => ({
      id: d, label: d, color: COLORS[i],
      points: Array.from({ length: 20 }, (_, k) => ({ x: k + 1, y: 1 + i + Math.sin(k) })),
    })),
    invertY: true, labelEnds: true,
  }),
  progression: () => progressionSpec({
    series: DRIVERS.slice(0, 2).map((d, i) => ({
      id: d, label: d, color: COLORS[i],
      laps: Array.from({ length: 18 }, (_, k) => ({ x: k + 1, value: 71 + i * 0.3 + Math.random() * 0.4, category: "clean" })),
    })),
    xLabel: "Vuelta", yLabel: "Tiempo", format: (v) => v.toFixed(2),
  }),
  radar: () => radarSpec({
    axes: ["Ritmo", "Clasificación", "Consistencia", "Adelantamientos", "Salidas"],
    entries: DRIVERS.slice(0, 2).map((d, i) => ({
      id: d, label: d, color: COLORS[i], values: [80 - i * 10, 70, 65, 90, 55],
    })),
  }),
  cornerCompare: () => cornerCompareSpec({
    corners: [1, 2, 3, 7, 11].map((c) => ({
      label: String(c),
      entries: DRIVERS.slice(0, 2).map((d, i) => ({ id: d, driver: d, color: COLORS[i], value: 100 + c * 3 + i * 5 })),
    })),
    format: (v) => `${Math.round(v)} m`, axisLabel: "Distancia de frenada",
  }),
  stintTimeline: () => stintTimelineSpec({
    rows: DRIVERS.map((d, i) => ({
      id: d, label: d, color: COLORS[i],
      stints: [{ compound: "SOFT", startLap: 1, endLap: 18, laps: 18, fresh: true, ageStart: 0 },
        { compound: "HARD", startLap: 19, endLap: 50, laps: 32, fresh: true, ageStart: 0 }],
    })),
    totalLaps: 50,
  }),
  stintTrace: () => stintTraceSpec({
    stints: DRIVERS.slice(0, 2).map((d, i) => ({
      id: d, label: d, color: COLORS[i], compoundColor: "#e8302a",
      points: Array.from({ length: 15 }, (_, k) => ({ x: k + 1, value: 72 + k * 0.05 + i * 0.3 })),
    })),
    xLabel: "Vida del neumático", yLabel: "Tiempo", format: (v) => v.toFixed(2),
    showTrend: true, connect: true,
  }),
  energyTrace: () => energyTraceSpec({
    distance: dist,
    panels: [
      { key: "soc", kind: "soc", label: "SoC estimado", unit: "%", h: 130, domain: [0, 100], format: (v) => `${Math.round(v)}` },
      { key: "mguk", kind: "power", label: "MGU-K estimado", unit: "kW", h: 150, domain: [-380, 380], ticks: [-350, 0, 350], format: (v) => `${Math.round(v)}` },
    ],
    series: DRIVERS.slice(0, 2).map((d, i) => ({
      id: d, label: d, color: COLORS[i], emphasis: true, grid: dist, absolute: i === 0,
      values: { soc: wave(30, 55, 1), mguk: wave(300, 0, 6) },
      band: { soc: 9 },
      states: dist.map((_, k) => (k % 7 === 0 ? "CLIPPING" : k % 3 === 0 ? "BRAKING_REGEN" : "DEPLOY")),
      ceiling: dist.map(() => 350), floor: dist.map(() => -350),
      expected: dist.map(() => 300),
    })),
    corners: [{ distance: 900, label: "1" }],
    sectors: [{ distance: 1400, label: "S1" }],
  }),
  waterfall: () => waterfallSpec({
    steps: [
      { label: "ES inicio", value: 2.1, kind: "start" },
      { label: "Frenada", value: 3.4, kind: "rise" },
      { label: "Lift", value: 0.2, kind: "rise" },
      { label: "Despliegue", value: 4.6, kind: "fall" },
      { label: "ES final", value: 1.1, kind: "end" },
    ],
    unit: "MJ", format: (v) => v.toFixed(2), note: "Cierra: residual 0.000 MJ",
  }),
};

const TABLE = {
  head: [{ label: "Piloto" }, { label: "Vuelta", align: "right" }, { label: "MJ", align: "right" }],
  rows: DRIVERS.map((d, i) => ({
    accent: COLORS[i], cells: [{ text: d, bold: true, color: COLORS[i] },
      { text: `1:1${i}.234` }, { text: (6 - i * 0.3).toFixed(2) }],
  })),
};

const CONTEXT = { event: "Dutch Grand Prix", session: "Clasificación", subtitle: "Prueba de marca de agua" };

/* ---------------- The matrix ---------------- */
const COLUMNS = ["web", "fullscreen", "PNG", "16:9", "4:5", "1:1"];

function runChart(name, factory, host) {
  const chart = createChart(host, factory());
  const cells = {};
  try {
    // web — the on-screen canvas the Chart drew into itself
    cells.web = checkCanvas(chart.canvas);
    // fullscreen — the same spec re-rendered into a big panel
    cells.fullscreen = checkCanvas(chart.render(1400, 780, { scale: 1.2, background: "#14171c" }));
    // PNG — the high-resolution single image
    cells.PNG = checkCanvas(chartPNG(chart));
    for (const format of Object.keys(SOCIAL_FORMATS)) {
      cells[format] = checkFramed(composeSocial(chart, { ...CONTEXT, format, title: name }));
    }
  } finally {
    chart.destroy();
  }
  return cells;
}

function runTable(host) {
  const cells = {};
  // Every table image is composed in the branded frame, including the plain
  // high-resolution one, so all of them are checked as framed exports.
  const [png] = tableImages({ ...TABLE, ...CONTEXT, format: "png", title: "Tabla" });
  cells.PNG = checkFramed(png.canvas);
  // A table at full screen IS the PNG render, shown rather than saved.
  cells.fullscreen = cells.PNG;
  for (const format of Object.keys(SOCIAL_FORMATS)) {
    const images = tableImages({ ...TABLE, ...CONTEXT, format, title: "Tabla" });
    cells[format] = images.length ? checkFramed(images[0].canvas) : { pass: false, why: "sin imagen" };
  }
  // On screen a table is DOM, so it is the card's signature node that has to
  // be there — and it has to be visible, not merely present.
  const card = chartCard({ id: "t", title: "Tabla", context: () => CONTEXT });
  card.setBody(document.createElement("table"));
  card.setTableExport(() => TABLE);
  host.append(card.node);
  cells.web = domSigned(card.node, ".card-sign");
  return cells;
}

function runSplit(host) {
  const main = createChart(host, SPECS.traces());
  const companion = createChart(host, SPECS.trackmap());
  const cells = {};
  try {
    cells.web = checkCanvas(main.canvas);
    cells.fullscreen = checkCanvas(main.render(1200, 700, { scale: 1.2 }));
    cells.PNG = checkCanvas(chartPNG(main));
    for (const format of Object.keys(SOCIAL_FORMATS)) {
      cells[format] = checkFramed(composeSplit(main, companion, { ...CONTEXT, format, title: "Split" }));
    }
  } finally {
    main.destroy();
    companion.destroy();
  }
  return cells;
}

function domSigned(node, selector) {
  const sign = node.querySelector(selector);
  if (!sign) return { pass: false, why: `sin ${selector}` };
  if (sign.classList.contains("hidden")) return { pass: false, why: `${selector} oculto` };
  if (!sign.textContent.includes(WATERMARK_HANDLE)) return { pass: false, why: "sin handle" };
  const opacity = parseFloat(getComputedStyle(sign.querySelector(".handle") || sign).opacity);
  if (!(opacity >= QUIET_MIN && opacity <= QUIET_MAX)) {
    return { pass: false, why: `opacidad ${opacity}` };
  }
  return { pass: true, why: `α ${opacity}` };
}

/** A component with no canvas at all: it is signed in the DOM or not at all. */
function runDomOnly(name, node, selector) {
  const cell = domSigned(node, selector);
  const cells = {};
  for (const column of COLUMNS) {
    cells[column] = column === "web" || column === "fullscreen"
      ? cell
      : { pass: true, why: "n/a — no produce imagen", skipped: true };
  }
  return cells;
}

export function run() {
  const host = document.createElement("div");
  host.style.cssText = "position:absolute;left:-100000px;top:0;width:900px;";
  document.body.append(host);

  const results = [];
  for (const [name, factory] of Object.entries(SPECS)) {
    const slot = document.createElement("div");
    slot.style.width = "900px";
    host.append(slot);
    results.push({ name, cells: runChart(name, factory, slot) });
  }
  results.push({ name: "tabla", cells: runTable(host) });
  results.push({ name: "split (traces + circuito)", cells: runSplit(host) });

  const emptyCard = chartCard({ id: "e", title: "Vacío", context: () => CONTEXT });
  emptyCard.setBody(emptyState("Sin datos", "Nada que mostrar"));
  host.append(emptyCard.node);
  results.push({ name: "empty state (en tarjeta)", cells: runDomOnly("empty", emptyCard.node, ".card-sign") });

  const bare = emptyState("Sin datos", "Suelto, fuera de tarjeta");
  host.append(bare);
  results.push({ name: "empty state (suelto)", cells: runDomOnly("bare", bare, ".state-sign") });

  const bareError = errorState("Se cayó", null);
  host.append(bareError);
  results.push({ name: "error state (suelto)", cells: runDomOnly("err", bareError, ".state-sign") });

  const failures = [];
  for (const row of results) {
    for (const column of COLUMNS) {
      const cell = row.cells[column];
      if (!cell || !cell.pass) failures.push(`${row.name} · ${column}: ${cell?.why || "sin resultado"}`);
    }
  }
  host.remove();
  return { columns: COLUMNS, results, failures, pass: failures.length === 0 };
}
