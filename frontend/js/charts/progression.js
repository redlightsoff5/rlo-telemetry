/* ==========================================================================
   Lap progression — every lap of the session on one time axis.
   --------------------------------------------------------------------------
   Excluded laps are drawn, not hidden: a pit lap, a deleted lap, a lap under
   yellow and an off-pace lap each get their own treatment, so the reader can
   see what the pace filter removed instead of having to trust it.
   ========================================================================== */

import { scaleLinear, extent, padExtent, ticks, TYPE } from "./engine.js";
import { readable, alpha } from "../format.js";

export const CATEGORY_STYLE = {
  clean:    { label: "Vuelta representativa", opacity: 1,    size: 3.2, ring: false },
  offpace:  { label: "Fuera de ritmo",        opacity: 0.34, size: 2.4, ring: false },
  pit:      { label: "Entrada / salida box",  opacity: 0.5,  size: 2.6, ring: true },
  yellow:   { label: "Bandera amarilla",      opacity: 0.45, size: 2.6, ring: true },
  neutral:  { label: "SC / VSC / roja",       opacity: 0.45, size: 2.6, ring: true },
  deleted:  { label: "Vuelta anulada",        opacity: 0.5,  size: 2.8, ring: true },
};

/**
 * @param {object} opts
 *   series     [{ id, label, color, styleIndex, laps: [{x, value, category, color, payload}] }]
 *   envelope   [{x, value}]  running session best (optional)
 *   trend      {from:{x,value}, to:{x,value}} track-evolution line (optional)
 *   xLabel, yLabel, format, xFormat
 *   bands      [{from, to, type}] SC/VSC shading over the x axis (optional)
 */
export function progressionSpec(opts) {
  const series = opts.series || [];
  const values = [];
  const cleanValues = [];
  const xs = [];
  for (const s of series) {
    for (const lap of s.laps) {
      if (Number.isFinite(lap.value) && lap.category !== "hidden") {
        values.push(lap.value);
        if (lap.category === "clean") cleanValues.push(lap.value);
      }
      if (Number.isFinite(lap.x)) xs.push(lap.x);
    }
  }

  return {
    height: (width) => Math.round(Math.min(Math.max(width * 0.46, 260), 460)),
    tooltip: opts.tooltip,
    draw(g) {
      // The left band is measured from real lap times, not guessed: "1:15.6"
      // and "24.9" are very different amounts of margin.
      const sampleY = () => {
        const all = series.flatMap((item) => item.laps.map((l) => l.value)).filter(Number.isFinite);
        if (!all.length) return ["0.000"];
        const [lo, hi] = extent(all);
        return ticks(lo, hi, 6).map((v) => (opts.format ? opts.format(v) : String(v)));
      };
      const p = g.reserve({
        yTicks: sampleY(),
        yTitle: opts.yLabel,
        xTicks: ["000"],
        xTitle: opts.xLabel,
        top: 16,
        right: 18,
      });
      g.frame();

      // Scale to the representative laps. Cool-down laps 60 s off the pace are
      // still drawn (and clipped) but they must not flatten the part of the
      // chart that carries the information.
      const scaleValues = cleanValues.length >= 5 ? cleanValues : values;
      const yDomain = opts.yDomain || padExtent(extent(scaleValues), 0.10, 0.05);
      const xDomain = opts.xDomain || padExtent(extent(xs), 0.02, 0.5);
      const x = scaleLinear(xDomain, [p.x0, p.x1]);
      const y = scaleLinear(yDomain, [p.y1, p.y0]);

      // Neutralised periods sit behind everything else.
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

      g.axisY(y, { format: opts.format, title: opts.yLabel, count: 6 });
      g.axisX(x, { format: opts.xFormat, title: opts.xLabel, count: Math.max(3, Math.round(p.w / 80)) });

      // Track-evolution trend
      if (opts.trend) {
        g.clipPlot(() => {
          g.path([[x(opts.trend.from.x), y(opts.trend.from.value)],
                  [x(opts.trend.to.x), y(opts.trend.to.value)]],
            { color: g.t.accent, width: g.s(1.6), dash: [g.s(6), g.s(4)], alpha: 0.8 });
        });
      }

      // Session-best envelope
      if (opts.envelope?.length > 1) {
        g.clipPlot(() => {
          g.path(opts.envelope.map((d) => [x(d.x), y(d.value)]),
            { color: alpha(g.t.red, 0.85), width: g.s(1.6) });
        });
      }

      // Laps
      g.clipPlot(() => {
        for (const s of series) {
          const color = readable(s.color);
          for (const lap of s.laps) {
            if (!Number.isFinite(lap.value) || !Number.isFinite(lap.x)) continue;
            const style = CATEGORY_STYLE[lap.category] || CATEGORY_STYLE.clean;
            const px = x(lap.x);
            const py = y(lap.value);
            if (py < p.y0 - 6 || py > p.y1 + 6) continue;
            const active = g.active && g.active.lap === lap;
            if (style.ring) {
              g.marker("circle", px, py, g.s(active ? 4.5 : style.size + 0.6), {
                stroke: alpha(lap.color || color, style.opacity + 0.2), lineWidth: g.s(1.1),
              });
            } else {
              g.marker("circle", px, py, g.s(active ? 4.5 : style.size), {
                fill: alpha(lap.color || color, style.opacity),
                stroke: active ? "#fff" : "rgba(0,0,0,0.5)", lineWidth: g.s(active ? 1.4 : 0.6),
              });
            }
            g.hit({ lap, series: s }, px, py, g.s(5));
          }
        }
      });
    },
  };
}
