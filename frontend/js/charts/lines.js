/* ==========================================================================
   Multi-series line chart — position evolution, gaps, championship curves.
   --------------------------------------------------------------------------
   Selected drivers are drawn at full strength and the rest of the field fades
   into context rather than disappearing: twenty equally-bright lines are a
   texture, not information.
   ========================================================================== */

import { scaleLinear, extent, padExtent, ticks, TYPE } from "./engine.js";
import { readable, alpha, dashFor } from "../format.js";

/**
 * @param {object} opts
 *   series    [{ id, label, color, styleIndex, highlight, points: [{x, y, payload}], markers }]
 *   invertY   boolean — positions count downwards
 *   yTicks    explicit tick values
 *   bands     [{from, to, type}]
 *   labelEnds boolean — write the series label at the end of its line
 *   pointHits boolean — also hit-test every individual point, so a caller can
 *             identify WHICH series a hover belongs to and not just which x.
 *             Off by default: the shared hover column is what most of these
 *             charts want, and 20 series of 60 laps is 1200 extra regions.
 */
export function linesSpec(opts) {
  const series = opts.series || [];
  const xs = series.flatMap((s) => s.points.map((p) => p.x));
  const ys = series.flatMap((s) => s.points.map((p) => p.y));

  return {
    height: (width) => Math.round(Math.min(Math.max(width * 0.52, 300), 560)),
    tooltip: opts.tooltip,
    // Forwarded, not swallowed: a caller that wants to know WHICH point is
    // under the pointer has nowhere else to be told. Undefined when unused, so
    // the engine skips it exactly as before.
    onActive: opts.onActive,
    draw(g) {
      // Measured from the values this chart will actually print, so a points
      // axis and a lap-time axis get the left band each of them needs.
      const yTickSample = () => {
        const list = opts.yTicks || (ys.length ? ticks(Math.min(...ys), Math.max(...ys), 6) : [0]);
        return list.map((v) => (opts.yFormat ? opts.yFormat(v) : String(v)));
      };
      const p = g.reserve({
        yTicks: yTickSample(),
        yTitle: opts.yLabel,
        xTicks: ["0000"],
        xTitle: opts.xLabel,
        right: opts.labelEnds ? 52 : 18,
        top: 16,
      });
      g.frame();

      const xDomain = opts.xDomain || padExtent(extent(xs), 0.01, 0.5);
      let yDomain = opts.yDomain || padExtent(extent(ys), 0.06, 0.2);
      if (opts.invertY) yDomain = [yDomain[1], yDomain[0]];
      const x = scaleLinear(xDomain, [p.x0, p.x1]);
      const y = scaleLinear(yDomain, [p.y1, p.y0]);

      if (opts.bands?.length) {
        g.clipPlot(() => {
          for (const band of opts.bands) {
            const x1 = x(band.from - 0.5);
            const x2 = x(band.to + 0.5);
            const fill = band.type === "red" ? "rgba(226,84,74,0.14)"
              : band.type === "sc" ? "rgba(233,161,59,0.15)" : "rgba(233,161,59,0.08)";
            g.rect(x1, p.y0, Math.max(1, x2 - x1), p.h, { fill });
          }
        });
      }

      g.axisY(y, {
        values: opts.yTicks || ticks(Math.min(...yDomain), Math.max(...yDomain), 6),
        format: opts.yFormat, title: opts.yLabel,
      });
      g.axisX(x, {
        format: opts.xFormat, title: opts.xLabel,
        count: Math.max(3, Math.round(p.w / 80)),
      });

      if (opts.zeroLine) {
        g.line(p.x0, y(0), p.x1, y(0), { color: g.t.text3, width: 1, alpha: 0.6 });
      }

      const anyHighlight = series.some((s) => s.highlight);
      g.clipPlot(() => {
        // Context first, focus on top.
        const order = [...series].sort((a, b) => Number(!!a.highlight) - Number(!!b.highlight));
        for (const s of order) {
          const dim = anyHighlight && !s.highlight;
          const color = readable(s.color);
          const pts = s.points
            .filter((d) => Number.isFinite(d.x) && Number.isFinite(d.y))
            .map((d) => [x(d.x), y(d.y)]);
          if (pts.length < 2) continue;
          g.path(pts, {
            color: dim ? alpha(color, 0.16) : color,
            width: g.s(dim ? 1 : (s.highlight ? 2.2 : 1.4)),
            dash: dashFor(s.styleIndex),
          });
          if (!dim && opts.pointHits) {
            for (const [index, point] of s.points.entries()) {
              if (!Number.isFinite(point.x) || !Number.isFinite(point.y)) continue;
              g.hit({ series: s, point, index }, x(point.x), y(point.y), g.s(5));
            }
          }
          if (!dim) {
            for (const marker of s.markers || []) {
              if (!Number.isFinite(marker.x) || !Number.isFinite(marker.y)) continue;
              g.marker(marker.shape || "diamond", x(marker.x), y(marker.y), g.s(4), {
                fill: marker.color || "#0b0c0e", stroke: color, lineWidth: g.s(1.4),
              });
              g.hit({ series: s, marker }, x(marker.x), y(marker.y), g.s(6));
            }
          }
        }
      });

      // End labels for the focused series.
      if (opts.labelEnds) {
        const placed = [];
        for (const s of series) {
          if (anyHighlight && !s.highlight) continue;
          const last = s.points.filter((d) => Number.isFinite(d.y)).pop();
          if (!last) continue;
          let ly = y(last.y);
          while (placed.some((v) => Math.abs(v - ly) < g.s(10))) ly += g.s(10);
          placed.push(ly);
          g.text(s.label, p.x1 + g.s(6), ly, {
            size: TYPE.sub, weight: 700, mono: true, color: readable(s.color),
          });
        }
      }

      // Hover columns over the shared X axis.
      const uniqueX = [...new Set(xs)].sort((a, b) => a - b);
      const step = Math.max(1, Math.floor(uniqueX.length / Math.max(40, p.w / 6)));
      for (let i = 0; i < uniqueX.length; i += step) {
        g.hitColumn({ x: uniqueX[i] }, x(uniqueX[i]), Math.max(3, p.w / uniqueX.length / 2 + 2));
      }
      if (g.active && Number.isFinite(g.active.x)) {
        g.line(x(g.active.x), p.y0, x(g.active.x), p.y1, { color: g.t.accent, width: 1, alpha: 0.7 });
      }
    },
  };
}
