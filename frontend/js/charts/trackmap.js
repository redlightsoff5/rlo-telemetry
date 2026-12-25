/* ==========================================================================
   Track map — the circuit drawn from position telemetry.
   --------------------------------------------------------------------------
   Three colouring modes over the same geometry:
     dominance  who is quickest through each mini-sector, decided by time,
                with ties drawn neutral rather than awarded to noise;
     speed      a speed gradient along the lap;
     delta      where one driver gains and loses against the other.
   ========================================================================== */

import { extent, TYPE } from "./engine.js";
import { readable, alpha } from "../format.js";

const NEUTRAL = "#5b636e";

/**
 * @param {object} opts
 *   x, y       number[]  position samples
 *   colorAt    (i) => string   colour of the segment ending at sample i
 *   corners    [{x, y, label}]
 *   startFinish  boolean
 *   tooltipAt  (i) => html
 *   lineWidth
 */
export function trackMapSpec(opts) {
  const xs = opts.x || [];
  const ys = opts.y || [];

  return {
    height: (width) => Math.round(Math.min(Math.max(width * 0.62, 260), 620)),
    tooltip: opts.tooltip,
    draw(g) {
      // The circuit needs no axes, only room for the corner numbers and the
      // watermark band at the foot.
      g.setMargin({ top: 20, right: 20, bottom: 30, left: 20 });
      const p = g.plot;
      g.frame();
      if (xs.length < 3) {
        g.text("No position data", g.width / 2, g.height / 2, { align: "center", color: g.t.text3 });
        return;
      }

      // Preserve the circuit's aspect ratio: a squashed track is a different
      // track, and corner shapes are part of what makes it recognisable.
      const [x0, x1] = extent(xs);
      const [y0, y1] = extent(ys);
      const spanX = x1 - x0 || 1;
      const spanY = y1 - y0 || 1;
      const scale = Math.min(p.w / spanX, p.h / spanY) * 0.92;
      const offsetX = p.x0 + (p.w - spanX * scale) / 2;
      const offsetY = p.y0 + (p.h - spanY * scale) / 2;
      const px = (v) => offsetX + (v - x0) * scale;
      // Canvas Y grows downwards; the telemetry frame does not.
      const py = (v) => offsetY + (y1 - v) * scale;

      const lineWidth = g.s(opts.lineWidth || Math.max(4, Math.min(11, p.w / (70 * g.scale))));

      // Casing under the coloured trace keeps thin segments readable.
      g.path(xs.map((v, i) => [px(v), py(ys[i])]), {
        color: "rgba(0,0,0,0.55)", width: lineWidth + g.s(4),
      });

      // The map stays the WHOLE circuit even when the traces are zoomed: it is
      // the spatial context that tells you where the zoomed window is. The
      // window is shown by fading the rest of the lap, never by cropping —
      // cropping would remove exactly the context the map is here to give.
      // This is an opacity overlay, so it does not touch dominance or speed
      // colouring underneath.
      const window = opts.rangeIndices ? opts.rangeIndices() : null;
      const windowed = Array.isArray(window) && window.length === 2 && window[1] > window[0]
        && !(window[0] <= 0 && window[1] >= xs.length - 1);
      const insideWindow = (i) => !windowed || (i >= window[0] && i <= window[1]);

      const ctx = g.ctx;
      ctx.save();
      ctx.lineCap = "round";
      ctx.lineJoin = "round";
      for (let i = 1; i < xs.length; i++) {
        const color = opts.colorAt(i) || NEUTRAL;
        const isActive = g.active && g.active.index != null &&
          Math.abs(g.active.index - i) <= Math.max(2, xs.length / 200);
        const dimmed = windowed && !insideWindow(i);
        ctx.beginPath();
        ctx.globalAlpha = dimmed ? 0.22 : 1;
        ctx.strokeStyle = isActive ? "#ffffff" : color;
        ctx.lineWidth = isActive ? lineWidth + g.s(2) : (dimmed ? lineWidth * 0.72 : lineWidth);
        ctx.moveTo(px(xs[i - 1]), py(ys[i - 1]));
        ctx.lineTo(px(xs[i]), py(ys[i]));
        ctx.stroke();
      }
      ctx.globalAlpha = 1;
      ctx.restore();

      // Where the visible window starts and ends, so the boundary is readable
      // even on a mode whose colours already vary along the lap.
      if (windowed) {
        for (const [edge, label] of [[window[0], "◀"], [window[1], "▶"]]) {
          const index = Math.min(xs.length - 1, Math.max(0, edge));
          g.marker("circle", px(xs[index]), py(ys[index]), g.s(4.2), {
            fill: g.t.accent, stroke: "#0b0c0e", lineWidth: g.s(1.4),
          });
        }
      }

      // Hit targets along the trace (sub-sampled: one per few pixels is plenty).
      const step = Math.max(1, Math.floor(xs.length / 260));
      for (let i = 0; i < xs.length; i += step) {
        g.hit({ index: i }, px(xs[i]), py(ys[i]), lineWidth);
      }

      // Corner numbers, offset outwards from the racing line.
      const cx = xs.reduce((a, b) => a + b, 0) / xs.length;
      const cy = ys.reduce((a, b) => a + b, 0) / ys.length;
      for (const corner of opts.corners || []) {
        if (!Number.isFinite(corner.x) || !Number.isFinite(corner.y)) continue;
        const dx = corner.x - cx;
        const dy = corner.y - cy;
        const norm = Math.hypot(dx, dy) || 1;
        const push = lineWidth * 1.9;
        const lx = px(corner.x + (dx / norm) * (push / scale));
        const ly = py(corner.y + (dy / norm) * (push / scale));
        g.marker("circle", lx, ly, g.s(7.5), { fill: "rgba(11,12,14,0.82)", stroke: g.t.border, lineWidth: g.s(1) });
        g.text(corner.label, lx, ly + g.s(0.5), {
          size: TYPE.micro, weight: 700, mono: true, color: g.t.text, align: "center",
        });
      }

      if (opts.startFinish !== false) {
        const sx = px(xs[0]);
        const sy = py(ys[0]);
        g.marker("square", sx, sy, g.s(6), { fill: g.t.red, stroke: "#fff", lineWidth: g.s(1.2) });
        g.text("S/F", sx + g.s(11), sy, { size: TYPE.micro, weight: 700, color: g.t.text });
      }

      // Cars at the shared cursor: this is what makes the map part of the
      // workspace rather than a separate picture.
      // Markers are drawn back to front so the emphasised cars sit on top of
      // the field; with 22 on track, only those carry a label.
      const markers = [...(opts.markers ? opts.markers() : [])]
        .sort((a, b) => (a.emphasis ? 1 : 0) - (b.emphasis ? 1 : 0));
      const labelled = [];
      for (const marker of markers) {
        if (!Number.isFinite(marker.x) || !Number.isFinite(marker.y)) continue;
        const mx = px(marker.x);
        const my = py(marker.y);
        const opacity = marker.alpha ?? 1;
        const r = lineWidth * (marker.emphasis === false ? 0.46 : 0.62);
        g.marker("circle", mx, my, r, {
          fill: readable(marker.color), stroke: "#0b0c0e", lineWidth: g.s(2), alpha: opacity,
        });
        g.marker("circle", mx, my, r, {
          stroke: "rgba(255,255,255,0.9)", lineWidth: g.s(1), alpha: opacity,
        });
        if (marker.label) {
          // Ink on the map is a text token, not the team colour: the marker
          // already carries the identity, and a dark livery as text would not
          // be readable over the trace.
          // Two cars side by side: the second label goes under its marker.
          let ly = my - r * 2.2;
          const taken = (y) => labelled.some((l) => Math.abs(l.x - mx) < g.s(64) && Math.abs(l.y - y) < g.s(12));
          for (let step = 0; taken(ly) && step < 4; step++) ly = my + r * 2.2 + g.s(12 * step + 6);
          labelled.push({ x: mx, y: ly });
          g.text(marker.label, mx, ly, {
            size: TYPE.sub, weight: 800, mono: true, color: g.t.text, align: "center",
          });
        }
      }

      if (opts.caption) {
        g.text(opts.caption, p.x0 + 4, p.y0 + 4, { size: TYPE.sub, color: g.t.text2, baseline: "top" });
      }
    },
  };
}

/** Blue → white → red ramp for a speed gradient. */
export function speedRamp(t) {
  const stops = [[59, 110, 168], [225, 228, 233], [225, 6, 0]];
  const c = Math.max(0, Math.min(1, t)) * (stops.length - 1);
  const i = Math.floor(c);
  const f = c - i;
  const a = stops[i];
  const b = stops[Math.min(i + 1, stops.length - 1)];
  return `rgb(${Math.round(a[0] + (b[0] - a[0]) * f)},${Math.round(a[1] + (b[1] - a[1]) * f)},${Math.round(a[2] + (b[2] - a[2]) * f)})`;
}

/** Symmetric ramp for a gain/loss delta map. */
export function deltaRamp(value, scale) {
  const t = Math.max(-1, Math.min(1, value / (scale || 1)));
  if (Math.abs(t) < 0.06) return NEUTRAL;
  const strength = 0.35 + Math.abs(t) * 0.65;
  return t > 0 ? alpha("#e2544a", strength) : alpha("#46d5c8", strength);
}

export { NEUTRAL };
