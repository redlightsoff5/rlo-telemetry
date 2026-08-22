/* ==========================================================================
   Stint trace — lap time against tyre age, one line per stint.
   --------------------------------------------------------------------------
   The X axis is tyre age, not absolute lap number: two stints that started on
   different laps only become comparable once they are aligned on how old the
   tyre is. The real laps are always drawn; the degradation trend is a thin
   overlay that never replaces them.
   ========================================================================== */

import { scaleLinear, extent, padExtent, ticks, TYPE } from "./engine.js";
import { readable, alpha, dashFor } from "../format.js";

/**
 * @param {object} opts
 *   stints  [{ id, label, color, styleIndex, compoundColor, points: [{x, value, payload}], trend }]
 *   xLabel, yLabel, format, xFormat
 *   showTrend boolean
 *   connect   boolean — false when the points are a cloud rather than one run
 */
export function stintTraceSpec(opts) {
  const stints = opts.stints || [];
  const values = stints.flatMap((s) => s.points.map((p) => p.value));
  const xs = stints.flatMap((s) => s.points.map((p) => p.x));

  return {
    height: (width) => Math.round(Math.min(Math.max(width * 0.5, 280), 480)),
    tooltip: opts.tooltip,
    draw(g) {
      const yTickSample = () => {
        const all = stints.flatMap((st) => st.points.map((pt) => pt.value)).filter(Number.isFinite);
        if (!all.length) return ["0.000"];
        const [lo, hi] = extent(all);
        return ticks(lo, hi, 6).map((v) => (opts.format ? opts.format(v) : String(v)));
      };
      const p = g.reserve({
        yTicks: yTickSample(),
        yTitle: opts.yLabel,
        xTicks: ["00"],
        xTitle: opts.xLabel,
        right: 82,
        top: 16,
      });
      g.frame();

      const y = scaleLinear(padExtent(extent(values), 0.08, 0.05), [p.y1, p.y0]);
      const x = scaleLinear(padExtent(extent(xs), 0.04, 0.5), [p.x0, p.x1]);

      g.axisY(y, { format: opts.format, title: opts.yLabel, count: 6 });
      g.axisX(x, { format: opts.xFormat, title: opts.xLabel, count: Math.max(3, Math.round(p.w / 70)) });

      const endLabels = [];
      g.clipPlot(() => {
        for (const stint of stints) {
          const color = readable(stint.color);
          const active = g.active && g.active.stintId === stint.id;
          const dim = g.active && !active;
          const pts = stint.points
            .filter((d) => Number.isFinite(d.x) && Number.isFinite(d.value))
            .map((d) => [x(d.x), y(d.value)]);
          if (pts.length > 1 && opts.connect !== false) {
            g.path(pts, {
              color: alpha(color, dim ? 0.18 : 0.55),
              width: g.s(active ? 2 : 1.2),
              dash: dashFor(stint.styleIndex),
            });
          }
          // Degradation trend: dashed, thin, always on top of the real laps.
          if (opts.showTrend && stint.trend) {
            const [x1, x2] = [stint.trend.from.x, stint.trend.to.x];
            g.path([[x(x1), y(stint.trend.from.value)], [x(x2), y(stint.trend.to.value)]], {
              color: alpha(color, dim ? 0.2 : 0.95), width: g.s(active ? 2.2 : 1.6), dash: [g.s(5), g.s(4)],
            });
          }
          stint.points.forEach((point) => {
            if (!Number.isFinite(point.x) || !Number.isFinite(point.value)) return;
            const px = x(point.x);
            const py = y(point.value);
            const isActive = g.active && g.active.point === point;
            g.marker("circle", px, py, g.s(isActive ? 4.4 : 3), {
              fill: alpha(stint.compoundColor || color, dim ? 0.25 : 0.95),
              stroke: isActive ? "#fff" : "rgba(0,0,0,0.55)",
              lineWidth: g.s(isActive ? 1.4 : 0.7),
            });
            g.hit({ stintId: stint.id, stint, point }, px, py, g.s(5));
          });

          // End-of-line label, collected first so overlapping ones can be
          // nudged apart instead of stacking on top of each other. With the
          // connecting line off, the label follows the trend instead.
          if (pts.length && !dim) {
            const anchor = opts.connect === false && stint.trend
              ? y(stint.trend.to.value)
              : pts[pts.length - 1][1];
            endLabels.push({ y: anchor, label: stint.label, color });
          }
        }
      });

      endLabels.sort((a, b) => a.y - b.y);
      let lastY = -Infinity;
      for (const item of endLabels) {
        const labelY = Math.max(item.y, lastY + g.s(11));
        lastY = labelY;
        if (labelY > p.y1 + g.s(8)) break;
        g.text(item.label, p.x1 + g.s(5), labelY, {
          size: TYPE.sub, weight: 700, mono: true, color: alpha(item.color, 0.95),
        });
      }
    },
  };
}
