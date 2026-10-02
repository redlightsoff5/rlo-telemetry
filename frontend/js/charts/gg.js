/* ==========================================================================
   G-G diagram — the envelope of what the car did.
   --------------------------------------------------------------------------
   Lateral acceleration across, longitudinal up and down, one point per sample.
   A lap traced this way is a shape: the width is how much cornering grip was
   used, the top and bottom are traction and braking, and the corners of the
   shape are where the driver combined the two.

   The axes are labelled in words — IZQUIERDA, DERECHA, FRENADA, ACELERACIÓN —
   because "negative longitudinal g" is not something anyone reads at a glance.
   ========================================================================== */

import { scaleLinear, ticks, TYPE } from "./engine.js";
import { readable, alpha } from "../format.js";

export function ggSpec(opts) {
  const series = opts.series || [];

  // A symmetric square domain: the diagram only reads as a shape if one g
  // across is the same distance on screen as one g up.
  //
  // The scale comes from a high percentile rather than the maximum. These are
  // derived values, and one surviving artefact at the far edge would push the
  // whole envelope into the middle of the frame — the shape would still be
  // correct and nobody could read it. Points beyond the scale are still drawn,
  // pinned to the edge, so nothing is silently dropped.
  const magnitudes = [];
  for (const s of series) {
    for (const v of s.x) if (Number.isFinite(v)) magnitudes.push(Math.abs(v));
    for (const v of s.y) if (Number.isFinite(v)) magnitudes.push(Math.abs(v));
  }
  magnitudes.sort((a, b) => a - b);
  const p995 = magnitudes.length
    ? magnitudes[Math.min(magnitudes.length - 1, Math.floor(magnitudes.length * 0.995))]
    : 1;
  const limit = Math.max(1, Math.ceil(p995 * 1.04 * 2) / 2);

  return {
    height: (width) => Math.round(Math.min(Math.max(width * 0.72, 340), 620)),
    tooltip: opts.tooltip,
    draw(g) {
      const tickList = ticks(-limit, limit, 5);
      const p = g.reserve({
        yTicks: tickList.map((v) => v.toFixed(1)),
        yTitle: "G longitudinal",
        xTicks: tickList.map((v) => v.toFixed(1)),
        xTitle: "G lateral",
        top: 18,
        right: 18,
      });
      g.frame();

      // Keep the plot square inside whatever rectangle it was given.
      const size = Math.min(p.w, p.h);
      const cx = (p.x0 + p.x1) / 2;
      const cy = (p.y0 + p.y1) / 2;
      const x = scaleLinear([-limit, limit], [cx - size / 2, cx + size / 2]);
      const y = scaleLinear([-limit, limit], [cy + size / 2, cy - size / 2]);

      // Rings at whole g values: a scale you can count rather than read.
      for (const r of tickList) {
        if (r <= 0) continue;
        g.ctx.save();
        g.ctx.globalAlpha = 0.5;
        g.ctx.strokeStyle = g.t.grid;
        g.ctx.lineWidth = 1;
        g.ctx.beginPath();
        g.ctx.arc(x(0), y(0), Math.abs(x(r) - x(0)), 0, Math.PI * 2);
        g.ctx.stroke();
        g.ctx.restore();
      }
      g.line(x(0), y(-limit), x(0), y(limit), { color: g.t.gridStrong, width: 1 });
      g.line(x(-limit), y(0), x(limit), y(0), { color: g.t.gridStrong, width: 1 });

      for (const t of tickList) {
        if (Math.abs(t) < 1e-9) continue;
        g.text(t.toFixed(1), x(t), y(0) + g.s(11), {
          size: TYPE.tick, mono: true, color: g.t.text2, align: "center",
        });
        g.text(t.toFixed(1), x(0) - g.s(7), y(t), {
          size: TYPE.tick, mono: true, color: g.t.text2, align: "right",
        });
      }

      // ---- the four directions, in words --------------------------------- #
      const edge = (text, ex, ey, align, baseline) => g.text(text, ex, ey, {
        size: TYPE.micro, weight: 700, color: g.t.text, align, baseline,
      });
      edge("ACCELERATION", cx, cy - size / 2 - g.s(5), "center", "bottom");
      edge("FRENADA", cx, cy + size / 2 + g.s(13), "center", "middle");
      edge("IZQUIERDA", cx - size / 2, cy - size / 2 - g.s(5), "left", "bottom");
      edge("DERECHA", cx + size / 2, cy - size / 2 - g.s(5), "right", "bottom");

      // ---- the clouds ---------------------------------------------------- #
      series.forEach((s) => {
        const color = readable(s.color);
        const active = g.active && g.active.id === s.id;
        const r = g.s(active ? 2.1 : 1.7);
        const clamp = (v) => Math.max(-limit, Math.min(limit, v));
        for (let i = 0; i < s.x.length; i++) {
          const vx = s.x[i];
          const vy = s.y[i];
          if (!Number.isFinite(vx) || !Number.isFinite(vy)) continue;
          g.marker("circle", x(clamp(vx)), y(clamp(vy)), r, {
            fill: alpha(color, series.length > 2 ? 0.42 : 0.55),
          });
        }
      });

      // Hit targets are sub-sampled: 600 points per car is more precision than
      // a pointer has, and every one of them would be a wasted comparison.
      const step = Math.max(1, Math.floor((series[0]?.x.length || 1) / 220));
      series.forEach((s) => {
        for (let i = 0; i < s.x.length; i += step) {
          if (!Number.isFinite(s.x[i]) || !Number.isFinite(s.y[i])) continue;
          g.hit({ id: s.id, series: s, index: i }, x(s.x[i]), y(s.y[i]), g.s(5));
        }
      });

      // ---- legend inside the plot, where the space is empty anyway -------- #
      series.forEach((s, i) => {
        const ly = p.y0 + g.s(12) + i * g.s(15);
        g.marker("circle", p.x0 + g.s(10), ly, g.s(4), { fill: readable(s.color) });
        g.text(s.label, p.x0 + g.s(19), ly, {
          size: TYPE.sub, weight: 700, mono: true, color: g.t.text,
        });
      });
    },
  };
}
