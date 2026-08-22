/* ==========================================================================
   RLO·TELEMETRY — canvas chart engine
   --------------------------------------------------------------------------
   Every visualisation in the app is drawn through this engine, which is what
   makes them look like one system: the same background, grid, type scale,
   margins, tooltip and export behaviour, defined once.

   A chart is a spec:
     { height, draw(g), tooltip(payload), csv(), title, subtitle }
   `draw` receives a graphics context `g` that owns the layout maths, the axes
   and the hit-test registry. The engine calls `draw` again for hover redraws
   and for exports at any pixel size, so a social card is the real chart — not
   a screenshot of it.
   ========================================================================== */

import { el } from "../dom.js";

/* ---------------- Theme ---------------- */
let themeCache = null;

export function theme() {
  if (themeCache) return themeCache;
  const css = getComputedStyle(document.documentElement);
  const v = (name, fallback) => (css.getPropertyValue(name) || fallback).trim();
  themeCache = {
    bg: v("--surface-plot", "#15181d"),
    card: v("--surface-1", "#121418"),
    grid: v("--grid", "#21262e"),
    gridStrong: v("--grid-strong", "#2e343d"),
    border: v("--border", "#262b33"),
    // Semantic ink. Every one of these clears WCAG AA against `bg`; a chart
    // that needs a quieter grey uses text3, never a one-off hex.
    text: v("--text", "#f2f5f8"),
    text2: v("--text-2", "#aab3c0"),
    text3: v("--text-3", "#838b96"),
    onLight: v("--text-on-light", "#0b0c0e"),
    red: v("--rlo-red", "#e10600"),
    accent: v("--accent", "#46d5c8"),
    neutral: v("--neutral", "#7f8794"),
    font: '"Inter", "Segoe UI", system-ui, -apple-system, sans-serif',
    mono: 'ui-monospace, "SF Mono", "Cascadia Mono", Consolas, monospace',
  };
  return themeCache;
}

export function resetTheme() { themeCache = null; }

/* ---------------- Scales & ticks ---------------- */
export function scaleLinear(domain, range) {
  let [d0, d1] = domain;
  const [r0, r1] = range;
  if (!(Number.isFinite(d0) && Number.isFinite(d1)) || d0 === d1) {
    const mid = Number.isFinite(d0) ? d0 : 0;
    d0 = mid - 0.5; d1 = mid + 0.5;
  }
  const span = d1 - d0;
  const fn = (value) => r0 + ((value - d0) / span) * (r1 - r0);
  fn.invert = (px) => d0 + ((px - r0) / (r1 - r0)) * span;
  fn.domain = [d0, d1];
  fn.range = [r0, r1];
  return fn;
}

/** Human-friendly tick values covering [min, max]. */
export function ticks(min, max, count = 6) {
  if (!Number.isFinite(min) || !Number.isFinite(max)) return [];
  // Scales are sometimes reversed on purpose (a smaller delta means faster, so
  // it belongs on the right). Tick generation works on the ordered pair.
  if (min > max) [min, max] = [max, min];
  if (min === max) return [min];
  const raw = (max - min) / Math.max(1, count);
  const mag = Math.pow(10, Math.floor(Math.log10(raw)));
  const norm = raw / mag;
  const step = (norm >= 7 ? 10 : norm >= 3 ? 5 : norm >= 1.5 ? 2 : 1) * mag;
  const out = [];
  for (let t = Math.ceil(min / step) * step; t <= max + step * 1e-6; t += step) {
    out.push(Math.round(t / step) * step);
  }
  return out;
}

export function extent(values) {
  let lo = Infinity, hi = -Infinity;
  for (const v of values) {
    if (!Number.isFinite(v)) continue;
    if (v < lo) lo = v;
    if (v > hi) hi = v;
  }
  return Number.isFinite(lo) ? [lo, hi] : [0, 1];
}

export function padExtent([lo, hi], factor = 0.06, minPad = 0) {
  const span = hi - lo || Math.abs(hi) || 1;
  const pad = Math.max(span * factor, minPad);
  return [lo - pad, hi + pad];
}

/* ---------------- Graphics context ---------------- */
class Graphics {
  constructor(ctx, width, height, opts = {}) {
    this.ctx = ctx;
    this.width = width;
    this.height = height;
    this.t = theme();
    this.exporting = !!opts.exporting;
    this.scale = opts.scale || 1;         // type scale for large exports
    this.active = opts.active || null;    // currently hovered payload
    // A social card carries the brand in its own header and footer, so the
    // chart inside must not repeat it.
    this.noBrand = !!opts.noBrand;
    this.regions = [];
    this.margin = { top: 16, right: 16, bottom: 30, left: 44 };
  }

  /** Scale a layout distance. Specs are written in CSS pixels; an export at a
   *  larger type scale needs every gap to grow with the type, or labels start
   *  colliding with the axis they belong to. */
  s(px) { return px * this.scale; }

  /** Set the plotting margins (in CSS pixels) and compute the plot rectangle. */
  setMargin(margin) {
    for (const [side, value] of Object.entries(margin)) {
      this.margin[side] = value * this.scale;
    }
    return this.plot;
  }

  get plot() {
    const m = this.margin;
    return {
      x0: m.left, y0: m.top,
      x1: Math.max(m.left + 10, this.width - m.right),
      y1: Math.max(m.top + 10, this.height - m.bottom),
      get w() { return this.x1 - this.x0; },
      get h() { return this.y1 - this.y0; },
    };
  }

  font(size, weight = 400, mono = false) {
    this.ctx.font = `${weight} ${Math.round(size * this.scale)}px ${mono ? this.t.mono : this.t.font}`;
    return this;
  }

  text(str, x, y, { size = 11, weight = 400, mono = false, color, align = "left", baseline = "middle", maxWidth } = {}) {
    const ctx = this.ctx;
    this.font(size, weight, mono);
    ctx.fillStyle = color || this.t.text2;
    ctx.textAlign = align;
    ctx.textBaseline = baseline;
    ctx.fillText(str, x, y, maxWidth);
    return ctx.measureText(str).width;
  }

  line(x1, y1, x2, y2, { color, width = 1, dash = null, alpha = 1 } = {}) {
    const ctx = this.ctx;
    ctx.save();
    ctx.globalAlpha = alpha;
    ctx.strokeStyle = color || this.t.grid;
    ctx.lineWidth = width;
    if (dash) ctx.setLineDash(dash);
    ctx.beginPath();
    ctx.moveTo(x1, y1);
    ctx.lineTo(x2, y2);
    ctx.stroke();
    ctx.restore();
  }

  rect(x, y, w, h, { fill, stroke, radius = 0, alpha = 1, lineWidth = 1 } = {}) {
    const ctx = this.ctx;
    ctx.save();
    ctx.globalAlpha = alpha;
    ctx.beginPath();
    if (radius > 0 && ctx.roundRect) ctx.roundRect(x, y, w, h, radius);
    else ctx.rect(x, y, w, h);
    if (fill) { ctx.fillStyle = fill; ctx.fill(); }
    if (stroke) { ctx.strokeStyle = stroke; ctx.lineWidth = lineWidth; ctx.stroke(); }
    ctx.restore();
  }

  /** Marker shapes — team-mates get different shapes, not just colours. */
  marker(shape, x, y, size, { fill, stroke, lineWidth = 1, alpha = 1 } = {}) {
    const ctx = this.ctx;
    const r = size;
    ctx.save();
    ctx.globalAlpha = alpha;
    ctx.beginPath();
    if (shape === "triangle") {
      ctx.moveTo(x, y - r); ctx.lineTo(x + r, y + r * 0.8); ctx.lineTo(x - r, y + r * 0.8);
      ctx.closePath();
    } else if (shape === "square") {
      ctx.rect(x - r * 0.85, y - r * 0.85, r * 1.7, r * 1.7);
    } else if (shape === "diamond") {
      ctx.moveTo(x, y - r); ctx.lineTo(x + r, y); ctx.lineTo(x, y + r); ctx.lineTo(x - r, y);
      ctx.closePath();
    } else {
      ctx.arc(x, y, r, 0, Math.PI * 2);
    }
    if (fill) { ctx.fillStyle = fill; ctx.fill(); }
    if (stroke) { ctx.strokeStyle = stroke; ctx.lineWidth = lineWidth; ctx.stroke(); }
    ctx.restore();
  }

  path(points, { color, width = 1.5, dash = null, alpha = 1, close = false, fill = null } = {}) {
    const ctx = this.ctx;
    if (!points.length) return;
    ctx.save();
    ctx.globalAlpha = alpha;
    ctx.lineJoin = "round";
    ctx.lineCap = "round";
    if (dash) ctx.setLineDash(dash);
    ctx.beginPath();
    ctx.moveTo(points[0][0], points[0][1]);
    for (let i = 1; i < points.length; i++) ctx.lineTo(points[i][0], points[i][1]);
    if (close) ctx.closePath();
    if (fill) { ctx.fillStyle = fill; ctx.fill(); }
    if (color) { ctx.strokeStyle = color; ctx.lineWidth = width; ctx.stroke(); }
    ctx.restore();
  }

  clipPlot(fn) {
    const p = this.plot;
    this.ctx.save();
    this.ctx.beginPath();
    this.ctx.rect(p.x0, p.y0, p.w, p.h);
    this.ctx.clip();
    fn();
    this.ctx.restore();
  }

  /** Background + plot panel. Always the same, in every chart. */
  frame() {
    const p = this.plot;
    this.rect(0, 0, this.width, this.height, { fill: this.t.bg });
    this.rect(p.x0, p.y0, p.w, p.h, { fill: "rgba(255,255,255,0.012)" });
  }

  /** Horizontal grid + left axis labels. */
  axisY(scale, { format = String, count = 6, title = null, side = "left", values = null } = {}) {
    const p = this.plot;
    const list = values || ticks(scale.domain[0], scale.domain[1], count);
    for (const t of list) {
      const y = scale(t);
      if (y < p.y0 - 0.5 || y > p.y1 + 0.5) continue;
      this.line(p.x0, y, p.x1, y, { color: this.t.grid });
      this.text(format(t), side === "left" ? p.x0 - this.s(8) : p.x1 + this.s(8), y, {
        size: 10, mono: true, color: this.t.text3,
        align: side === "left" ? "right" : "left",
      });
    }
    if (title) {
      const ctx = this.ctx;
      ctx.save();
      ctx.translate(this.s(11), (p.y0 + p.y1) / 2);
      ctx.rotate(-Math.PI / 2);
      this.text(title, 0, 0, { size: 10, weight: 600, color: this.t.text3, align: "center" });
      ctx.restore();
    }
  }

  /** Vertical grid + bottom axis labels. */
  axisX(scale, { format = String, count = 6, title = null, values = null, grid = true } = {}) {
    const p = this.plot;
    const list = values || ticks(scale.domain[0], scale.domain[1], count);
    for (const t of list) {
      const x = scale(t);
      if (x < p.x0 - 0.5 || x > p.x1 + 0.5) continue;
      if (grid) this.line(x, p.y0, x, p.y1, { color: this.t.grid });
      this.text(format(t), x, p.y1 + this.s(13), { size: 10, mono: true, color: this.t.text3, align: "center" });
    }
    if (title) {
      this.text(title, (p.x0 + p.x1) / 2, this.height - this.s(5), {
        size: 10, weight: 600, color: this.t.text3, align: "center", baseline: "bottom",
      });
    }
  }

  /** Register a hover target. Circles use a radius, panels use a rectangle. */
  hit(payload, x, y, r = 7) { this.regions.push({ kind: "point", payload, x, y, r }); }
  hitRect(payload, x, y, w, h) { this.regions.push({ kind: "rect", payload, x, y, w, h }); }
  /** Vertical strip: matches on X alone. Stacked traces share one X axis, so
   *  the reader points at a distance, not at a particular curve. */
  hitColumn(payload, x, halfWidth = 4) { this.regions.push({ kind: "col", payload, x, w: halfWidth }); }

  isActive(payload, key = "id") {
    const a = this.active;
    if (!a || !payload) return false;
    return a === payload || (a[key] != null && a[key] === payload[key]);
  }

  /** Discreet brand mark. Only ever RLO's own — never anyone else's. */
  watermark({ corner = "br", strength = 0.16, placement = "plot" } = {}) {
    if (this.noBrand) return;
    const p = this.plot;
    const size = Math.max(9, Math.min(this.width * 0.014, 13)) * this.scale;
    const pad = this.s(8);
    const x = corner === "br" ? p.x1 - pad : p.x0 + pad;
    // "margin" keeps the mark off the data entirely — used by the dense charts
    // where a corner of the plot is never empty.
    const y = placement === "margin"
      ? this.height - this.s(3)
      : p.y1 - pad;
    this.ctx.save();
    this.ctx.globalAlpha = strength;
    this.text("RLO·TELEMETRY", x, y, {
      size: size / this.scale, weight: 800, color: this.t.text,
      align: corner === "br" ? "right" : "left",
      baseline: placement === "margin" ? "bottom" : "bottom",
    });
    this.ctx.restore();
  }
}

/* Schedule work on the next frame.
 *
 * requestAnimationFrame does not run while the document is hidden, and a
 * ResizeObserver is delivered on the same rendering lifecycle. A chart created
 * in a background tab would therefore keep its fallback size for ever, so the
 * hidden case falls back to a timer. */
function nextFrame(fn) {
  if (typeof document !== "undefined" && document.visibilityState === "hidden") {
    return setTimeout(fn, 60);
  }
  return requestAnimationFrame(fn);
}

/**
 * An animation loop that keeps running even when requestAnimationFrame does
 * not. A document that is hidden — or, in an embedded viewer, simply not
 * compositing — never delivers frames, and a playback head driven purely by
 * rAF silently freezes. Each tick races a frame against a timer; whichever
 * arrives first advances the clock and cancels the other.
 *
 * @param {(now:number)=>void} step
 * @returns {() => void} stop
 */
export function frameLoop(step) {
  let stopped = false;
  let rafId = null;
  let timerId = null;

  const tick = (now) => {
    if (stopped) return;
    step(now ?? performance.now());
    schedule();
  };

  const schedule = () => {
    if (stopped) return;
    rafId = requestAnimationFrame((ts) => { clearTimeout(timerId); tick(ts); });
    timerId = setTimeout(() => { cancelAnimationFrame(rafId); tick(); }, 100);
  };

  schedule();
  return () => {
    stopped = true;
    cancelAnimationFrame(rafId);
    clearTimeout(timerId);
  };
}

/* ---------------- Chart instance ---------------- */
export class Chart {
  constructor(container, spec) {
    this.container = container;
    this.spec = spec;
    this.canvas = el("canvas");
    this.container.append(this.canvas);
    this.ctx = this.canvas.getContext("2d");
    this.active = null;
    this.regions = [];
    this._pending = false;

    this._onPointer = this._onPointer.bind(this);
    this._onLeave = this._onLeave.bind(this);
    this.canvas.addEventListener("pointermove", this._onPointer);
    this.canvas.addEventListener("pointerdown", this._onPointer);
    this.canvas.addEventListener("pointerleave", this._onLeave);

    // Views build their cards detached and attach them afterwards. A
    // ResizeObserver started on a detached element never reports the size it
    // gets once it lands in the layout, so the first measurement has to wait
    // until the container is actually connected and laid out — otherwise every
    // chart would keep the fallback width for its whole life.
    this._observer = new ResizeObserver(() => this.schedule());
    this._onWindowResize = () => this.schedule();
    window.addEventListener("resize", this._onWindowResize);
    this._attached = false;
    this._waitForLayout();
    this.draw();
  }

  _waitForLayout(attempt = 0) {
    if (this._destroyed) return;
    if (this.container.isConnected && this.container.clientWidth > 0) {
      this._observer.observe(this.container);
      this._attached = true;
      this.draw();
      return;
    }
    // Give up after a few seconds and observe anyway: better a fallback size
    // than a chart that never draws.
    if (attempt > 180) {
      this._observer.observe(this.container);
      this._attached = true;
      return;
    }
    nextFrame(() => this._waitForLayout(attempt + 1));
  }

  destroy() {
    this._destroyed = true;
    this._observer.disconnect();
    window.removeEventListener("resize", this._onWindowResize);
    this.canvas.removeEventListener("pointermove", this._onPointer);
    this.canvas.removeEventListener("pointerdown", this._onPointer);
    this.canvas.removeEventListener("pointerleave", this._onLeave);
    hideTip();
    this.canvas.remove();
  }

  update(spec) {
    Object.assign(this.spec, spec);
    this.active = null;
    this.draw();
  }

  schedule() {
    if (this._pending) return;
    this._pending = true;
    nextFrame(() => { this._pending = false; this.draw(); });
  }

  measure() {
    const width = Math.max(240, Math.floor(this.container.clientWidth || 640));
    const h = this.spec.height;
    const height = Math.max(120, Math.round(typeof h === "function" ? h(width) : h || 320));
    return { width, height };
  }

  draw() {
    const { width, height } = this.measure();
    const dpr = Math.min(window.devicePixelRatio || 1, 2.5);
    this.canvas.width = Math.round(width * dpr);
    this.canvas.height = Math.round(height * dpr);
    this.canvas.style.width = `${width}px`;
    this.canvas.style.height = `${height}px`;
    const ctx = this.ctx;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, width, height);
    const g = new Graphics(ctx, width, height, { active: this.active });
    this.spec.draw(g);
    this.regions = g.regions;
    this.width = width;
    this.height = height;
  }

  _onPointer(event) {
    const rect = this.canvas.getBoundingClientRect();
    const x = event.clientX - rect.left;
    const y = event.clientY - rect.top;
    const found = this._pick(x, y);
    if (found !== this.active) {
      this.active = found;
      // Charts that belong to a synchronised workspace announce the hovered
      // point so their siblings can follow it.
      this.spec.onActive?.(found);
      this.draw();
    }
    if (found && this.spec.tooltip) {
      showTip(this.spec.tooltip(found), event.clientX, event.clientY);
    } else {
      hideTip();
    }
  }

  _onLeave() {
    if (this.active) { this.active = null; this.spec.onActive?.(null); this.draw(); }
    hideTip();
  }

  _pick(x, y) {
    let best = null;
    let bestDist = Infinity;
    let bestColumn = null;
    let bestColumnDist = Infinity;
    for (const region of this.regions) {
      if (region.kind === "col") {
        const d = Math.abs(x - region.x);
        if (d <= region.w && d < bestColumnDist) { bestColumnDist = d; bestColumn = region.payload; }
        continue;
      }
      if (region.kind === "rect") {
        if (x >= region.x && x <= region.x + region.w && y >= region.y && y <= region.y + region.h) {
          // Rectangles are backdrops: a point on top of one still wins.
          if (bestDist === Infinity) best = region.payload;
        }
        continue;
      }
      const dx = x - region.x;
      const dy = y - region.y;
      const dist = dx * dx + dy * dy;
      const reach = (region.r + 4) ** 2;
      if (dist <= reach && dist < bestDist) { bestDist = dist; best = region.payload; }
    }
    // A precise point wins over the strip it happens to sit in.
    return bestDist < Infinity ? best : (bestColumn ?? best);
  }

  /** Re-render at an arbitrary size onto a fresh canvas (used by exports).
   *  `pixelRatio` multiplies the backing store without changing the layout, so
   *  a chart composed into a social card is drawn at the card's real device
   *  pixels rather than upscaled from the screen. */
  render(width, height, { scale = 1, background, noBrand = false, pixelRatio = 1 } = {}) {
    const canvas = document.createElement("canvas");
    canvas.width = Math.round(width * pixelRatio);
    canvas.height = Math.round(height * pixelRatio);
    const ctx = canvas.getContext("2d");
    ctx.setTransform(pixelRatio, 0, 0, pixelRatio, 0, 0);
    if (background) { ctx.fillStyle = background; ctx.fillRect(0, 0, width, height); }
    const g = new Graphics(ctx, width, height, { exporting: true, scale, noBrand });
    this.spec.draw(g);
    return canvas;
  }

  toPNG(pixelRatio = exportPixelRatio()) {
    const { width, height } = this.measure();
    const canvas = document.createElement("canvas");
    canvas.width = Math.round(width * pixelRatio);
    canvas.height = Math.round(height * pixelRatio);
    const ctx = canvas.getContext("2d");
    ctx.setTransform(pixelRatio, 0, 0, pixelRatio, 0, 0);
    const g = new Graphics(ctx, width, height, { exporting: true });
    this.spec.draw(g);
    return canvas;
  }
}

export function createChart(container, spec) {
  return new Chart(container, spec);
}

/**
 * Pixel ratio for an exported image. A "PNG at high resolution" has to be
 * sharp on the screen it was made on AND on the phone it ends up on, so the
 * floor is 2× regardless of the exporting display, and a HiDPI display raises
 * it rather than being the only thing that decides it.
 */
export function exportPixelRatio(min = 2, max = 3) {
  const dpr = (typeof window !== "undefined" && window.devicePixelRatio) || 1;
  return Math.min(max, Math.max(min, Math.round(dpr * 2) / 2));
}

/* ---------------- Shared tooltip (hover on desktop, tap on touch) ------- */
let tipNode = null;

function ensureTip() {
  if (!tipNode) {
    tipNode = el("div.tip", { role: "tooltip" });
    document.body.append(tipNode);
  }
  return tipNode;
}

export function showTip(content, clientX, clientY) {
  const node = ensureTip();
  if (content instanceof Node) { node.replaceChildren(content); }
  else node.innerHTML = content;
  node.classList.add("show");
  const rect = node.getBoundingClientRect();
  const pad = 14;
  let x = clientX + pad;
  let y = clientY + pad;
  if (x + rect.width > window.innerWidth - 8) x = clientX - rect.width - pad;
  if (y + rect.height > window.innerHeight - 8) y = clientY - rect.height - pad;
  node.style.left = `${Math.max(8, x)}px`;
  node.style.top = `${Math.max(8, y)}px`;
}

export function hideTip() {
  if (tipNode) tipNode.classList.remove("show");
}

// A tap anywhere outside a chart dismisses the tooltip — touch devices have no
// "pointerleave", so without this the last tapped tooltip would stay on screen.
document.addEventListener("pointerdown", (event) => {
  if (!(event.target instanceof Element) || !event.target.closest(".chart")) hideTip();
}, true);
window.addEventListener("scroll", () => hideTip(), { passive: true });
