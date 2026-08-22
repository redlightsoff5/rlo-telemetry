/* ==========================================================================
   Quadrant scatter — used by Peak Pace vs Consistency and the Speed Profile.
   --------------------------------------------------------------------------
   Median lines split the field into four regions. The regions are described by
   what they measure ("mayor ritmo punta", "mayor consistencia"), never by a
   verdict: no quadrant is labelled good or bad.
   ========================================================================== */

import { scaleLinear, extent, padExtent } from "./engine.js";
import { readable, readableText, alpha, markFor } from "../format.js";

export function scatterSpec(opts) {
  const points = opts.points || [];

  return {
    height: (width) => Math.round(Math.min(Math.max(width * 0.56, 280), 520)),
    tooltip: opts.tooltip,
    draw(g) {
      g.setMargin({ top: 22, right: 20, bottom: opts.xSubLabel ? 58 : 46, left: 58 });
      const p = g.plot;
      g.frame();

      let xDomain = padExtent(extent(points.map((d) => d.x)), 0.12, 0.02);
      let yDomain = padExtent(extent(points.map((d) => d.y)), 0.12, 0.02);
      if (opts.invertX) xDomain = [xDomain[1], xDomain[0]];
      if (opts.invertY) yDomain = [yDomain[1], yDomain[0]];

      const x = scaleLinear(xDomain, [p.x0, p.x1]);
      const y = scaleLinear(yDomain, [p.y1, p.y0]);

      g.axisY(y, { format: opts.yFormat, title: opts.yLabel, count: 5 });
      g.axisX(x, { format: opts.xFormat, title: opts.xLabel, count: 5 });

      // Axis sub-labels say which direction is better, in words, so the reader
      // never has to work out whether a scale was inverted.
      if (opts.xSubLabel) {
        g.text(opts.xSubLabel, (p.x0 + p.x1) / 2, g.height - g.s(4), {
          size: 8.5, weight: 600, color: g.t.text3, align: "center", baseline: "bottom",
        });
      }
      if (opts.ySubLabel) {
        const ctx = g.ctx;
        ctx.save();
        ctx.translate(g.s(22), (p.y0 + p.y1) / 2);
        ctx.rotate(-Math.PI / 2);
        g.text(opts.ySubLabel, 0, 0, { size: 8.5, weight: 600, color: g.t.text3, align: "center" });
        ctx.restore();
      }

      // ---- quadrant guides ------------------------------------------- #
      const q = opts.quadrants;
      if (q && Number.isFinite(q.x) && Number.isFinite(q.y)) {
        const qx = x(q.x);
        const qy = y(q.y);
        g.line(qx, p.y0, qx, p.y1, { color: g.t.gridStrong, width: 1, dash: [5, 4] });
        g.line(p.x0, qy, p.x1, qy, { color: g.t.gridStrong, width: 1, dash: [5, 4] });

        const labels = q.labels || {};
        const pad = g.s(8);
        if (labels.xPos) g.text(labels.xPos, p.x1 - pad, p.y0 + g.s(10), { size: 9, weight: 650, color: g.t.text3, align: "right" });
        if (labels.xNeg) g.text(labels.xNeg, p.x0 + pad, p.y0 + g.s(10), { size: 9, weight: 650, color: g.t.text3, align: "left" });
        if (labels.yPos) g.text(labels.yPos, p.x0 + pad, p.y0 + g.s(24), { size: 9, weight: 650, color: g.t.text3, align: "left" });
        if (labels.yNeg) g.text(labels.yNeg, p.x0 + pad, p.y1 - g.s(10), { size: 9, weight: 650, color: g.t.text3, align: "left" });

        // Corner captions name what each quadrant MEANS. Deliberately faint:
        // they are a key to the plot, not a verdict printed over the cars.
        const corners = q.corners || {};
        const caption = (text, cx, cy, align, baseline) => {
          if (!text) return;
          g.text(text, cx, cy, {
            size: 8.5, weight: 600, color: alpha(g.t.text3, 0.75), align, baseline,
          });
        };
        caption(corners.topLeft, p.x0 + pad, p.y0 + g.s(9), "left", "middle");
        caption(corners.topRight, p.x1 - pad, p.y0 + g.s(9), "right", "middle");
        caption(corners.bottomLeft, p.x0 + pad, p.y1 - g.s(9), "left", "middle");
        caption(corners.bottomRight, p.x1 - pad, p.y1 - g.s(9), "right", "middle");
      }

      // ---- points ------------------------------------------------------ #
      const placed = [];
      points.forEach((point) => {
        if (!Number.isFinite(point.x) || !Number.isFinite(point.y)) return;
        const px = x(point.x);
        const py = y(point.y);
        const color = readable(point.color);
        const active = g.active && g.active.id === point.id;
        const r = g.s(active ? 8 : 6);
        g.marker(markFor(point.styleIndex), px, py, r, {
          fill: alpha(color, active ? 1 : 0.85),
          stroke: active ? "#fff" : "rgba(0,0,0,0.6)",
          lineWidth: active ? 1.6 : 1,
        });
        g.hit(point, px, py, r + g.s(3));

        // Labels prefer the right of the marker, then a few nudged positions.
        // Only when every candidate collides is a label dropped — and the
        // marker still stays, so no car ever disappears from the plot.
        const labelW = g.s(point.label.length * 6.2 + 4);
        const step = g.s(12);
        const rightX = px + r + g.s(4);
        const leftX = px - r - g.s(4) - labelW;
        const candidates = [
          [rightX, py], [rightX, py - step], [rightX, py + step],
          [leftX, py], [leftX, py - step], [leftX, py + step],
        ];
        const overlaps = (b) => placed.some((o) =>
          b.x < o.x + o.w && b.x + b.w > o.x && b.y < o.y + o.h && b.y + b.h > o.y);
        for (const [lx, ly] of candidates) {
          const box = { x: lx, y: ly - g.s(6), w: labelW, h: g.s(12) };
          if (ly < p.y0 || ly > p.y1) continue;
          // A label that would run off the canvas is worse than one nudged to
          // the other side of its marker.
          if (lx < g.s(2) || lx + labelW > g.width - g.s(2)) continue;
          if (overlaps(box) && !active) continue;
          placed.push(box);
          g.text(point.label, lx, ly, {
            size: 9.5, weight: 700, mono: true,
            color: active ? g.t.text : readableText(point.color, g.t.bg),
          });
          break;
        }
      });

      g.watermark({ placement: "margin", strength: 0.2 });
    },
  };
}
