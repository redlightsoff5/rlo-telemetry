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

/* The handle, written once. Canvas charts, exported tables, social frames and
   the DOM signature under a table all read it from here, so the app cannot end
   up publishing two different spellings of its own name. */
export const WATERMARK_HANDLE = "@RedLightsOff5";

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

/* ---------------- Type scale ----------------
   One hierarchy for every chart in the app, in CSS pixels. A spec that wants a
   size reaches for one of these rather than inventing 8.5px, which is how the
   old charts ended up with six different "small" labels that were all slightly
   too small to read. */
export const TYPE = {
  title: 16,        // chart title, when a chart draws its own
  axisTitle: 12.5,  // "Lap time", "Lap distance (m)"
  tick: 11.5,       // axis numbers
  annotation: 12,   // quadrant captions, reference-line labels
  label: 11.5,      // row identities, series names
  sub: 10.5,        // secondary line under a row label
  micro: 9.5,       // the smallest thing allowed on a chart
};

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

/**
 * Human-friendly tick values covering [min, max].
 *
 * `count` is a REQUEST, not a promise. Callers derive it from the plot width,
 * which says how many labels would fit — it says nothing about how many the
 * data deserves. A 0–122 m axis given 17 slots does not want 17 gridlines; it
 * wants one every 20 m. So the step is snapped to 1/2/5 x 10^n and then walked
 * coarser until the result lands inside `maxCount`, which keeps every chart in
 * the app in the four-to-eight range a reader can actually count.
 */
export function ticks(min, max, count = 6, { maxCount = 8, minCount = 3 } = {}) {
  if (!Number.isFinite(min) || !Number.isFinite(max)) return [];
  // Scales are sometimes reversed on purpose (a smaller delta means faster, so
  // it belongs on the right). Tick generation works on the ordered pair.
  if (min > max) [min, max] = [max, min];
  if (min === max) return [min];

  const wanted = Math.min(Math.max(count, minCount), maxCount);
  const build = (step) => {
    const out = [];
    for (let t = Math.ceil(min / step) * step; t <= max + step * 1e-6; t += step) {
      out.push(Math.round(t / step) * step);
    }
    return out;
  };
  const niceStep = (target) => {
    const raw = (max - min) / Math.max(1, target);
    const mag = Math.pow(10, Math.floor(Math.log10(raw)));
    const norm = raw / mag;
    return (norm >= 7 ? 10 : norm >= 3 ? 5 : norm >= 1.5 ? 2 : 1) * mag;
  };

  let step = niceStep(wanted);
  let out = build(step);
  // Snapping to a nice step can still overshoot: walk up the 1-2-5 ladder
  // until the count fits rather than drawing lines nobody asked for.
  const LADDER = [1, 2, 5, 10];
  let guard = 0;
  while (out.length > maxCount && guard++ < 12) {
    const mag = Math.pow(10, Math.floor(Math.log10(step)));
    const norm = step / mag;
    const next = LADDER.find((v) => v > norm + 1e-9);
    step = (next ?? 10) * mag;
    out = build(step);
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
    // How loudly this drawing is signed — never WHETHER it is. A social card
    // already carries the handle in its footer, so the chart inside it signs
    // itself quietly and on the opposite side; it does not go unsigned.
    this.brandStyle = opts.brandStyle || "full";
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

  /** Width of the widest of `text`, in device pixels at the current scale. */
  measure(text, size = TYPE.tick, weight = 500, mono = false) {
    this.font(size, weight, mono);
    const list = Array.isArray(text) ? text : [text];
    let width = 0;
    for (const item of list) {
      width = Math.max(width, this.ctx.measureText(String(item ?? "")).width);
    }
    return width;
  }

  /**
   * Reserve space for the chart's furniture and return the plot rectangle.
   *
   * Fixed margins are a guess that happens to hold for one circuit and one
   * language. "Lap time" needs more left margin than "%", "1:12.949"
   * needs more than "7", and an export at 1.7x type scale needs more than the
   * screen does. So the margins are MEASURED from the strings that will
   * actually be drawn, every time, at whatever size is in force.
   *
   * @param {object} o
   *   yTicks/xTicks   sample tick strings - the longest decides the band
   *   yTitle/xTitle   axis titles; each reserves its own band OUTSIDE the plot
   *   gutterText      row labels drawn left of the plot (spread, ranking)
   *   valueText       row values drawn right of the plot
   *   top/right/bottom/left   extra breathing room, in CSS pixels
   */
  reserve(o = {}) {
    const gap = this.s(9);
    const titleBand = (size) => this.s(size) * 1.5;
    const padLeft = this.s(o.left ?? 10);
    const padBottom = this.s(o.bottom ?? 8);

    let left = padLeft;
    // A rotated title is measured by its FONT height across the band, and that
    // band was exactly 1.5x the size with nothing to spare — a zero-contact
    // measurement, which is not the same as a safe one. A couple of pixels
    // either side costs nothing and stops the descenders of a "(s)" or a "ç"
    // touching the ticks beside it.
    if (o.yTitle) left += titleBand(TYPE.axisTitle) + this.s(3);
    if (o.gutterText) left += this.measure(o.gutterText, o.gutterSize ?? TYPE.label, 700, true) + gap;
    if (o.yTicks) left += this.measure(o.yTicks, TYPE.tick, 500, true) + gap;

    let right = this.s(o.right ?? 12);
    // Each of these is ONE column: the band it needs is the width of its widest
    // entry, never the width of all of them laid end to end. Passing a joined
    // string here collapsed the plot to a sliver and stacked the axis labels on
    // top of each other.
    if (o.valueText) right += this.measure(o.valueText, o.valueSize ?? TYPE.label, 650, true) + gap;
    if (o.deltaText) right += this.measure(o.deltaText, TYPE.sub, 500, true) + gap;
    if (o.rightTicks) right += this.measure(o.rightTicks, TYPE.tick, 500, true) + gap;
    // The last tick on the X axis is centred on the plot's right edge, so half
    // of it hangs outside. Without room for that half, "100 %" comes out as
    // "100 9" — the axis has to pay for its own labels.
    if (o.xTicks && !o.valueText && !o.rightTicks) {
      right = Math.max(right, this.measure(o.xTicks, TYPE.tick, 500, true) / 2 + this.s(6));
    }

    // The bottom band stacks, from the plot downwards: tick labels, then the
    // axis title, then the sub-title, then the watermark's own line. Each one
    // is measured, because an axis title landing on top of "50 m" is the most
    // common way a chart stops being readable.
    const markBand = this.s(TYPE.micro) * 1.4;
    let bottom = padBottom + markBand;
    if (o.xSubTitle) bottom += this.s(TYPE.micro) * 1.7;
    if (o.xTitle) bottom += titleBand(TYPE.axisTitle);
    if (o.xTicks) bottom += this.s(TYPE.tick) * 1.9;

    // Labels that live above the plot — corner markers, sector names — are part
    // of the chart's furniture and get their own band. Reserving it here rather
    // than nudging a y-offset per chart is what stops the top row being clipped
    // on a circuit whose first corner happens to sit near the start line.
    const top = this.s(o.top ?? 14) + this.s(o.topLabels ?? 0);
    this.margin = { top, right, bottom, left };
    // Remembered so axisX/axisY place their titles in the band reserved for
    // them, rather than somewhere inside the data.
    this._bands = {
      yTitleX: padLeft + this.s(2) + titleBand(TYPE.axisTitle) * 0.6,
      xTitleY: this.height - padBottom - markBand
        - (o.xSubTitle ? this.s(TYPE.micro) * 1.7 : 0),
      xSubY: this.height - padBottom - markBand,
      // Where a chart may draw above the plot without being cut off.
      topLabelY: this.s(o.top ?? 14),
    };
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

  /** Horizontal grid + left axis labels.
   *
   *  Ink order matters and it is the reverse of what it used to be: the axis
   *  TITLE is the brightest thing here, the ticks come next, and the grid is
   *  the faintest. A grid line brighter than the number it belongs to turns a
   *  chart into texture. */
  axisY(scale, { format = String, count = 6, title = null, side = "left", values = null } = {}) {
    const p = this.plot;
    const list = values || ticks(scale.domain[0], scale.domain[1], count);
    for (const t of list) {
      const y = scale(t);
      if (y < p.y0 - 0.5 || y > p.y1 + 0.5) continue;
      this.line(p.x0, y, p.x1, y, { color: this.t.grid });
      this.text(format(t), side === "left" ? p.x0 - this.s(9) : p.x1 + this.s(9), y, {
        size: TYPE.tick, mono: true, color: this.t.text2,
        align: side === "left" ? "right" : "left",
      });
    }
    if (title) {
      const ctx = this.ctx;
      /* A rotated title runs along the PLOT HEIGHT, so its length is bounded by
         the axis it labels, not by the band reserved for it. "Central
         ritmo (s)" is about 355px at the on-screen size and fits a 449px plot;
         the same label in a 1.7x social export, or on a chart squeezed into a
         short card, does not. Reserving more left band cannot help — the
         constraint is vertical — so the title steps down in size until it fits,
         and is centred on whatever it ends up being. Shrinking is bounded: a
         title that would have to go below `floor` is left at `floor` and
         centre-clipped, which is still better than silently losing both ends. */
      const available = (p.y1 - p.y0) - this.s(8);
      const floor = TYPE.axisTitle * 0.72;
      let size = TYPE.axisTitle;
      while (size > floor && this.measure([title], size, 650) > available) {
        size -= 0.5;
      }
      ctx.save();
      ctx.translate(this._bands ? this._bands.yTitleX : this.s(12), (p.y0 + p.y1) / 2);
      ctx.rotate(-Math.PI / 2);
      this.text(title, 0, 0, {
        size, weight: 650, color: this.t.text, align: "center",
      });
      ctx.restore();
    }
  }

  /** Vertical grid + bottom axis labels. */
  axisX(scale, { format = String, count = 6, title = null, subtitle = null, values = null, grid = true } = {}) {
    const p = this.plot;
    const list = values || ticks(scale.domain[0], scale.domain[1], count);
    for (const t of list) {
      const x = scale(t);
      if (x < p.x0 - 0.5 || x > p.x1 + 0.5) continue;
      if (grid) this.line(x, p.y0, x, p.y1, { color: this.t.grid });
      this.text(format(t), x, p.y1 + this.s(TYPE.tick), {
        size: TYPE.tick, mono: true, color: this.t.text2, align: "center",
      });
    }
    if (title) {
      this.text(title, (p.x0 + p.x1) / 2,
        this._bands ? this._bands.xTitleY : this.height - this.s(5), {
          size: TYPE.axisTitle, weight: 650, color: this.t.text,
          align: "center", baseline: "bottom",
        });
    }
    if (subtitle) {
      this.text(subtitle, (p.x0 + p.x1) / 2,
        this._bands ? this._bands.xSubY : this.height - this.s(3), {
          size: TYPE.micro, weight: 600, color: this.t.text2,
          align: "center", baseline: "bottom",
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

  /**
   * The signature. On every visual the app draws, without exception.
   *
   * It is applied by the RENDERER, after the spec has had the canvas, rather
   * than by the specs themselves. That is the whole design: a new chart cannot
   * forget it, an old chart cannot move it, and there is no argument that turns
   * it off. `brandStyle` chooses how loud it is and which corner it takes; it
   * does not choose whether it appears.
   *
   * `reserve()` has already set aside a band at the foot of every chart for it,
   * so it never lands on a tick, a value, a legend or an axis title.
   *
   * "quiet" is for a chart composed inside a social frame that already carries
   * the handle in its footer. It moves to the bottom LEFT and drops the product
   * name, so the two marks do not stack on top of each other in the same corner
   * \u2014 the duplication the brief warns about \u2014 while the picture still travels
   * signed if it is ever cropped out of its frame.
   */
  watermark({ strength = null } = {}) {
    const quiet = this.brandStyle === "quiet";
    /* Centred in the PLOT, not tucked into a corner.

       A corner mark is the first thing a crop removes and the easiest thing to
       miss, and it competed with whatever else lived in that corner. Centred
       over the data it survives any crop of the picture, and at these
       opacities it reads as ground texture rather than as a label: the series
       are drawn before this and stay legible through it.

       The PLOT rather than the canvas, so it can never sit over an axis, a
       tick or an axis title. */
    const opacity = strength ?? (quiet ? 0.07 : this.exporting ? 0.10 : 0.08);
    const p = this.plot;
    const width = Math.max(0, p.x1 - p.x0);
    const height = Math.max(0, p.y1 - p.y0);
    // A mark wider than the plot is not subtle, it is an obstruction.
    let size = Math.max(TYPE.micro, Math.min(this.width * 0.030, 30));
    while (size > TYPE.micro && this.measure([WATERMARK_HANDLE], size, 800) > width * 0.62) {
      size -= 0.5;
    }
    const x = (p.x0 + p.x1) / 2;
    const y = (p.y0 + p.y1) / 2;

    this.ctx.save();
    this.ctx.globalAlpha = opacity;
    this.text(WATERMARK_HANDLE, x, y, {
      size, weight: 800, color: this.t.text, align: "center", baseline: "middle",
    });
    if (!quiet && height > size * 3) {
      // The product name sits under the handle, quieter again, and only when
      // there is room for it without crowding the mark.
      this.ctx.globalAlpha = opacity * 0.62;
      this.text("RLO·TELEMETRY", x, y + size * 0.95, {
        size: size * 0.62, weight: 700, color: this.t.text, align: "center", baseline: "middle",
      });
    }
    this.ctx.restore();
    this.signed = true;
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
    // Lets the pointer handler tell whether a listener already repainted this
    // chart, without the engine knowing anything about who is listening.
    this._drawCount = 0;

    this._onPointer = this._onPointer.bind(this);
    this._onLeave = this._onLeave.bind(this);
    this._onWheel = this._onWheel.bind(this);
    this._onDown = this._onDown.bind(this);
    this._onUp = this._onUp.bind(this);
    this.canvas.addEventListener("pointermove", this._onPointer);
    this.canvas.addEventListener("pointerdown", this._onDown);
    this.canvas.addEventListener("pointerup", this._onUp);
    this.canvas.addEventListener("pointercancel", this._onUp);
    this.canvas.addEventListener("pointerleave", this._onLeave);
    // Not passive: a spec that zooms has to be able to keep the page still.
    this.canvas.addEventListener("wheel", this._onWheel, { passive: false });
    /* Drag-to-pan state. A press that never moves is a click and still reaches
       the hit test, so pressing to read a value keeps working. */
    this._drag = null;
    /* Drag-to-select, for a chart that is showing everything and so has nothing
       to pan. Fingers on the glass, for a pinch. */
    this._brush = null;
    this._touches = new Map();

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
    this.canvas.removeEventListener("pointerdown", this._onDown);
    this.canvas.removeEventListener("pointerup", this._onUp);
    this.canvas.removeEventListener("pointercancel", this._onUp);
    this.canvas.removeEventListener("pointerleave", this._onLeave);
    this.canvas.removeEventListener("wheel", this._onWheel);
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
    if (this._brush?.moved) {
      const p = g.plot;
      const clamp = (px) => Math.max(p.x0, Math.min(p.x1, px));
      const a = clamp(Math.min(this._brush.x0, this._brush.x1));
      const b = clamp(Math.max(this._brush.x0, this._brush.x1));
      g.rect(a, p.y0, b - a, p.h, { fill: g.t.accent, alpha: 0.14 });
      g.line(a, p.y0, a, p.y1, { color: g.t.accent });
      g.line(b, p.y0, b, p.y1, { color: g.t.accent });
    }
    // Every drawing is signed here, once, after the spec has had the canvas.
    // A chart cannot forget it and a chart cannot move it.
    g.watermark();
    this._drawCount += 1;
    this.regions = g.regions;
    this.plot = g.plot ? { ...g.plot } : null;
    this.width = width;
    this.height = height;
  }

  /** Where a client X sits inside the plot rect, as 0..1, or null if outside. */
  _plotFraction(clientX) {
    const p = this.plot;
    if (!p || !(p.w > 0)) return null;
    const x = clientX - this.canvas.getBoundingClientRect().left;
    if (x < p.x0 || x > p.x1) return null;
    return (x - p.x0) / p.w;
  }

  /* Zoom is an INTENT, not a state: the chart says "narrow about here" and the
     owner of the shared range decides what that means. Nothing about the
     current domain is remembered on the instance. */
  _onWheel(event) {
    const zoom = this.spec.onZoom;
    if (!zoom) return;
    const focal = this._plotFraction(event.clientX);
    if (focal === null) return;
    // A trackpad pinch arrives as ctrl+wheel; treat it as the same gesture.
    const delta = event.deltaY;
    if (!delta) return;
    const factor = Math.exp(delta * (event.ctrlKey ? 0.01 : 0.0022));
    // Let the page scroll when the gesture cannot change anything — otherwise
    // a tall chart becomes a trap you can only scroll past by going around it.
    if (zoom({ factor, focal, probe: true }) === false) return;
    event.preventDefault();
    zoom({ factor, focal });
  }

  _onDown(event) {
    if (event.pointerType === "touch" && this.spec.onZoom) {
      /* One finger reads values, two fingers zoom and move. A single finger
         that sometimes pans and sometimes reads is a chart you cannot trust. */
      this._touches.set(event.pointerId, event.clientX);
      if (this._touches.size === 2) this._pinch = this._pinchState();
      if (this._touches.size === 1) this._onPointer(event);
      return;
    }
    if (this.spec.onBrush && this.spec.canPan?.() === false && event.button === 0
        && this._plotFraction(event.clientX) !== null) {
      const x = event.clientX - this.canvas.getBoundingClientRect().left;
      this._brush = { x0: x, x1: x, moved: false, id: event.pointerId };
      try { this.canvas.setPointerCapture(event.pointerId); } catch { /* not capturable */ }
      this._onPointer(event);
      return;
    }
    if (this.spec.onPan && event.isPrimary && this._plotFraction(event.clientX) !== null) {
      this._drag = { x: event.clientX, moved: false, id: event.pointerId };
      try { this.canvas.setPointerCapture(event.pointerId); } catch { /* not capturable */ }
    }
    this._onPointer(event);
  }

  _pinchState() {
    const [a, b] = [...this._touches.values()];
    return { spread: Math.max(24, Math.abs(a - b)), middle: (a + b) / 2 };
  }

  _onPinch(event) {
    this._touches.set(event.pointerId, event.clientX);
    const before = this._pinch;
    const now = this._pinchState();
    this._pinch = now;
    const focal = this._plotFraction(now.middle) ?? 0.5;
    const factor = before.spread / now.spread;
    hideTip();
    if (Math.abs(factor - 1) > 0.001) this.spec.onZoom({ factor, focal });
    const shift = (now.middle - before.middle) / (this.plot?.w || 1);
    if (Math.abs(shift) > 0.0005) this.spec.onPan?.({ fraction: -shift });
  }

  _onUp(event) {
    this._touches.delete(event.pointerId);
    if (this._touches.size < 2) this._pinch = null;
    if (event.type === "pointercancel") hideTip();   // the page took the gesture to scroll
    if (this._brush) {
      const { x0, x1, moved, id } = this._brush;
      this._brush = null;
      try { this.canvas.releasePointerCapture(id); } catch { /* already gone */ }
      const p = this.plot;
      if (moved && p?.w > 0) {
        const at = (px) => Math.max(0, Math.min(1, (px - p.x0) / p.w));
        // A twitch is not a selection.
        if (Math.abs(x1 - x0) >= 10 && event.type !== "pointercancel") {
          this.spec.onBrush({ from: at(Math.min(x0, x1)), to: at(Math.max(x0, x1)) });
        }
        this.draw();
      }
    }
    if (this._drag) {
      try { this.canvas.releasePointerCapture(this._drag.id); } catch { /* already gone */ }
      if (this._drag.moved) this.canvas.style.cursor = "";
      this._drag = null;
    }
  }

  _onPointer(event) {
    if (this._pinch && this._touches.has(event.pointerId)) { this._onPinch(event); return; }
    if (this._brush) {
      const at = event.clientX - this.canvas.getBoundingClientRect().left;
      if (this._brush.moved || Math.abs(at - this._brush.x0) >= 4) {
        this._brush.x1 = at;
        this._brush.moved = true;
        hideTip();
        this.schedule();
        return;
      }
    }
    if (this._drag) {
      const dx = event.clientX - this._drag.x;
      if (!this._drag.moved && Math.abs(dx) < 3) return;   // still a click
      this._drag.moved = true;
      this._drag.x = event.clientX;
      this.canvas.style.cursor = "grabbing";
      hideTip();
      // Dragging right shows earlier distance, so the window moves the other way.
      this.spec.onPan?.({ fraction: -dx / (this.plot?.w || 1) });
      return;
    }
    const rect = this.canvas.getBoundingClientRect();
    const x = event.clientX - rect.left;
    const y = event.clientY - rect.top;
    const found = this._pick(x, y);
    if (found !== this.active) {
      this.active = found;
      // Charts that belong to a synchronised workspace announce the hovered
      // point so their siblings can follow it. In that arrangement the owner
      // redraws EVERY chart, this one included, so drawing again here paints
      // the same frame twice. At 22 series across ten channels that second
      // pass cost about 12 ms of the ~33 ms every mouse move was taking.
      // Redraw only if announcing the point did not already do it.
      const drawn = this._drawCount;
      this.spec.onActive?.(found);
      if (this._drawCount === drawn) this.draw();
    }
    const touch = event.pointerType === "touch";
    // A chart with its own readout says so: a tooltip under a thumb hides the
    // very curve it describes.
    if (found && this.spec.tooltip && !(touch && this.spec.readsOnTouch)) {
      showTip(this.spec.tooltip(found), event.clientX, event.clientY, { above: touch });
    } else {
      hideTip();
    }
  }

  _onLeave(event) {
    // Lifting a finger is not leaving: what was tapped stays readable until the
    // next tap, or until the page scrolls.
    if (event?.pointerType === "touch") return;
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
   *  pixels rather than upscaled from the screen.
   *
   *  `brandStyle` picks "full" or "quiet". There is no third option, and in
   *  particular there is no "none": every path out of this engine is signed. */
  render(width, height, { scale = 1, background, brandStyle = "full", pixelRatio = 1 } = {}) {
    const canvas = document.createElement("canvas");
    canvas.width = Math.round(width * pixelRatio);
    canvas.height = Math.round(height * pixelRatio);
    const ctx = canvas.getContext("2d");
    ctx.setTransform(pixelRatio, 0, 0, pixelRatio, 0, 0);
    if (background) { ctx.fillStyle = background; ctx.fillRect(0, 0, width, height); }
    const g = new Graphics(ctx, width, height, { exporting: true, scale, brandStyle });
    this.spec.draw(g);
    g.watermark();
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
    g.watermark();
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

export function showTip(content, clientX, clientY, { above = false } = {}) {
  const node = ensureTip();
  if (content instanceof Node) { node.replaceChildren(content); }
  else node.innerHTML = content;
  node.classList.add("show");
  const rect = node.getBoundingClientRect();
  const pad = 14;
  let x = clientX + pad;
  let y = above ? clientY - rect.height - 28 : clientY + pad;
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
