/* Phase 3: synchronisation — every channel renders the SAME x domain.
 *
 * This drives the real tracesSpec through a recording stand-in for Graphics,
 * so it tests the code that actually paints rather than a description of it.
 * The engine touches `document` at module scope, hence the minimal stubs. */

import rawAssert from "node:assert/strict";

let checks = 0;
const assert = new Proxy(rawAssert, {
  apply(t, self, args) { checks += 1; return Reflect.apply(t, self, args); },
  get(t, prop) {
    const v = t[prop];
    if (typeof v !== "function") return v;
    return (...args) => { checks += 1; return v.apply(t, args); };
  },
});

/* ---- just enough browser for the engine module to load ---- */
const stubElement = () => ({
  style: {}, dataset: {}, classList: { add() {}, remove() {}, toggle() {} },
  appendChild() {}, append() {}, remove() {}, setAttribute() {}, removeAttribute() {},
  addEventListener() {}, removeEventListener() {}, getContext: () => null,
  getBoundingClientRect: () => ({ left: 0, top: 0, width: 900, height: 600 }),
  querySelector: () => null, querySelectorAll: () => [], children: [], firstChild: null,
});
globalThis.document = {
  createElement: stubElement, createElementNS: stubElement,
  body: stubElement(), documentElement: stubElement(),
  addEventListener() {}, querySelector: () => null, querySelectorAll: () => [],
};
globalThis.window = {
  innerWidth: 1440, innerHeight: 900, devicePixelRatio: 1,
  addEventListener() {}, removeEventListener() {},
  getComputedStyle: () => ({ getPropertyValue: () => "#888888" }),
};
globalThis.getComputedStyle = globalThis.window.getComputedStyle;
globalThis.ResizeObserver = class { observe() {} disconnect() {} };
globalThis.requestAnimationFrame = (fn) => setTimeout(() => fn(performance.now()), 0);
globalThis.cancelAnimationFrame = clearTimeout;

const { tracesSpec } = await import("../js/charts/traces.js");

/* ---- a Graphics that records instead of painting ---- */
function recorder() {
  const plot = { x0: 80, y0: 40, x1: 880, y1: 560, w: 800, h: 520 };
  const rec = { xs: [], columns: [], paths: [], texts: [] };
  const g = {
    width: 960, height: 620, scale: 1, ctx: {
      save() {}, restore() {}, beginPath() {}, rect() {}, clip() {},
      moveTo() {}, lineTo() {}, stroke() {}, set strokeStyle(v) {}, set lineWidth(v) {},
      set globalAlpha(v) {}, set lineCap(v) {}, set lineJoin(v) {},
    },
    t: { text: "#fff", text2: "#ccc", text3: "#999", grid: "#333", gridStrong: "#555", accent: "#4dd", border: "#444" },
    active: null, plot, regions: [],
    s: (v) => v,
    reserve: () => plot,
    frame() {}, measure: () => 40, setMargin() {},
    rect() {}, marker() {},
    line(x0, y0, x1, y1) { rec.xs.push(x0); },
    path(points) { rec.paths.push(points); },
    text(value, x) { rec.texts.push({ value: String(value), x }); },
    axisX(scale, o) { rec.axis = { scale, o }; },
    hitColumn(payload, x) { rec.columns.push({ index: payload.index, x }); },
    hit() {}, hitRect() {}, watermark() {},
  };
  return { g, rec, plot };
}

const LAP = 5891;
const N = 600;
const distance = Array.from({ length: N }, (_, i) => (i / (N - 1)) * LAP);
const wave = (amp, phase) => distance.map((d) => amp * Math.sin((d / LAP) * Math.PI * 6 + phase) + amp);

const series = [
  { id: "A", label: "ALO · 2026", color: "#00a19b", dashIndex: 0, emphasis: true,
    values: { delta: distance.map(() => 0), speed: wave(120, 0), throttle: wave(50, 1), brake: wave(0.5, 2) } },
  { id: "B", label: "ALO · 2025", color: "#ff8700", dashIndex: 1,
    values: { delta: wave(0.4, 0.3), speed: wave(118, 0.2), throttle: wave(50, 1.2), brake: wave(0.5, 2.2) } },
];
const panels = [
  { key: "delta", label: "Δ", h: 140 },
  { key: "speed", label: "Velocidad", h: 160 },
  { key: "throttle", label: "Acelerador", h: 100 },
  { key: "brake", label: "Freno", h: 90, type: "fill" },
];

function drawWith(range) {
  const { g, rec, plot } = recorder();
  const spec = tracesSpec({
    distance, panels, series,
    corners: [{ distance: 2500, label: "6" }, { distance: 2800, label: "7" }],
    sectors: [{ distance: 1900, label: "S1" }],
    range: range ? () => range : undefined,
    cursor: () => null,
  });
  spec.draw(g);
  return { rec, plot };
}

/* ---- one domain for every panel ------------------------------------------
   The x scale is built once and every panel draws through it, so "all channels
   share a range" is structural rather than something four call sites have to
   remember. The axis records the scale actually used. */
const full = drawWith(null);
const zoomed = drawWith([2450, 3100]);

const domainOf = ({ rec, plot }) => {
  // Invert the recorded axis scale at the plot edges to recover the domain.
  const s = rec.axis.scale;
  const lo = s.invert ? s.invert(plot.x0) : null;
  const hi = s.invert ? s.invert(plot.x1) : null;
  return [lo, hi];
};
const fullDomain = domainOf(full);
const zoomDomain = domainOf(zoomed);
assert.ok(Math.abs(fullDomain[0] - 0) < 1, `full lo ${fullDomain[0]}`);
assert.ok(Math.abs(fullDomain[1] - LAP) < 1, `full hi ${fullDomain[1]}`);
assert.ok(Math.abs(zoomDomain[0] - 2450) < 1, `zoom lo ${zoomDomain[0]}`);
assert.ok(Math.abs(zoomDomain[1] - 3100) < 1, `zoom hi ${zoomDomain[1]}`);

/* ---- hit columns follow the window, so hover resolution improves ---- */
assert.ok(full.rec.columns.length > 0);
assert.ok(zoomed.rec.columns.length > 0);
const zoomIdx = zoomed.rec.columns.map((c) => c.index);
const zoomDist = zoomIdx.map((i) => distance[i]);
assert.ok(Math.min(...zoomDist) >= 2400, `min hit ${Math.min(...zoomDist)}`);
assert.ok(Math.max(...zoomDist) <= 3150, `max hit ${Math.max(...zoomDist)}`);
// The full-lap view still reaches both ends of the lap.
const fullDist = full.rec.columns.map((c) => distance[c.index]);
assert.ok(Math.min(...fullDist) < 100 && Math.max(...fullDist) > LAP - 100);

/* ---- every panel is clipped to the same window ----------------------------
   Each series contributes one path per panel; in a zoomed view every point of
   every path has to fall inside the plot rect (plus the one-sample margin the
   spec keeps so lines cross the frame rather than stopping short). */
const inset = 40;
for (const points of zoomed.rec.paths) {
  for (const [px] of points) {
    assert.ok(px >= zoomed.plot.x0 - inset && px <= zoomed.plot.x1 + inset,
      `point at ${px} escapes the zoomed plot`);
  }
}
// All four panels still drew: zooming must not silently drop a channel.
assert.ok(zoomed.rec.paths.length >= panels.length,
  `only ${zoomed.rec.paths.length} paths for ${panels.length} panels`);

/* ---- panels rescale Y to the window ---------------------------------------
   A braking zone squashed into the bottom of a whole-lap speed axis is the
   thing zoom is supposed to fix, so the tick labels must differ. */
const tickText = (d) => d.rec.texts.map((t) => t.value).join("|");
assert.notEqual(tickText(full), tickText(zoomed));

/* ---- guides outside the window are not drawn ---- */
const cornerLabels = (d) => d.rec.texts.filter((t) => t.value === "6" || t.value === "7").length;
assert.ok(cornerLabels(full) >= 2);
// T6 (2500) and T7 (2800) are both inside 2450-3100, so both survive.
assert.ok(cornerLabels(zoomed) >= 2);
// S1 at 1900 m is outside the window and must not be painted.
const hasS1 = (d) => d.rec.texts.some((t) => t.value === "S1");
assert.equal(hasS1(full), true);
assert.equal(hasS1(zoomed), false);

/* ---- an invalid range falls back to the full lap rather than breaking ---- */
for (const bad of [[3100, 2450], [NaN, 10], [], [5, 5]]) {
  const d = domainOf(drawWith(bad));
  assert.ok(Number.isFinite(d[0]) && Number.isFinite(d[1]) && d[1] > d[0],
    `bad range ${JSON.stringify(bad)} produced ${JSON.stringify(d)}`);
}

/* ---- adding a channel while zoomed: it inherits the window ---- */
const withRpm = (() => {
  const { g, rec, plot } = recorder();
  tracesSpec({
    distance,
    panels: [...panels, { key: "rpm", label: "RPM", h: 90 }],
    series: series.map((s) => ({ ...s, values: { ...s.values, rpm: wave(5000, 0.4) } })),
    corners: [], sectors: [], range: () => [2450, 3100], cursor: () => null,
  }).draw(g);
  return { rec, plot };
})();
const rpmDomain = domainOf(withRpm);
assert.ok(Math.abs(rpmDomain[0] - 2450) < 1 && Math.abs(rpmDomain[1] - 3100) < 1);
assert.ok(withRpm.rec.paths.length > zoomed.rec.paths.length);

console.log(`telemetry sync: ${checks} checks passed`);
