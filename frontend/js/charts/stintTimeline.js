/* ==========================================================================
   Stint timeline — every driver's tyre strategy on one lap axis.
   ========================================================================== */

import { scaleLinear, ticks, TYPE } from "./engine.js";
import { readable, compoundColor, compoundShort, textOn } from "../format.js";

/**
 * @param {object} opts
 *   rows    [{ id, label, color, stints: [{compound, startLap, endLap, laps, fresh, ageStart}] }]
 *   totalLaps
 *   bands   [{from, to, type}]   SC / VSC / red shading
 */
export function stintTimelineSpec(opts) {
  const rows = opts.rows || [];
  const baseRowH = 24;

  return {
    height: () => rows.length * baseRowH + 46,
    tooltip: opts.tooltip,
    draw(g) {
      const p = g.reserve({
        gutterText: rows.map((r) => r.label),
        gutterSize: TYPE.label,
        xTicks: ["000"],
        xTitle: "Vuelta",
        left: 14,
        right: 18,
        top: 12,
      });
      g.frame();
      const rowH = rows.length ? p.h / rows.length : p.h;
      const gutterPx = g.margin.left;

      const maxLap = opts.totalLaps || Math.max(1, ...rows.flatMap((r) => r.stints.map((s) => s.endLap)));
      const x = scaleLinear([0.5, maxLap + 0.5], [p.x0, p.x1]);

      if (opts.bands?.length) {
        for (const band of opts.bands) {
          const fill = band.type === "red" ? "rgba(226,84,74,0.16)"
            : band.type === "sc" ? "rgba(233,161,59,0.16)" : "rgba(233,161,59,0.08)";
          g.rect(x(band.from - 0.5), p.y0, Math.max(1, x(band.to + 0.5) - x(band.from - 0.5)), p.h, { fill });
        }
      }

      const tickValues = ticks(1, maxLap, Math.max(3, Math.round(p.w / 70)));
      g.axisX(x, { values: tickValues, format: (v) => String(Math.round(v)), title: "Vuelta" });

      rows.forEach((row, index) => {
        const y = p.y0 + index * rowH;
        const h = rowH - g.s(7);
        g.rect(p.x0, y, p.w, rowH, { fill: index % 2 ? "rgba(255,255,255,0.015)" : null });
        g.rect(p.x0 - gutterPx + g.s(4), y + rowH * 0.22, g.s(3), rowH * 0.54, { fill: readable(row.color), radius: 1.5 });
        g.text(row.label, p.x0 - gutterPx + g.s(12), y + rowH / 2, { size: 11, weight: 700, mono: true, color: g.t.text });

        for (const stint of row.stints) {
          const x1 = x(stint.startLap - 0.5);
          const x2 = x(stint.endLap + 0.5);
          const w = Math.max(2, x2 - x1);
          const color = compoundColor(stint.compound);
          const active = g.active && g.active.stint === stint;
          g.rect(x1, y + g.s(3), w, h, {
            fill: color,
            alpha: active ? 1 : 0.9,
            stroke: active ? "#fff" : "rgba(0,0,0,0.45)",
            lineWidth: g.s(active ? 1.6 : 1),
            radius: g.s(2),
          });
          // A used set gets a hatched edge, so "new vs used" is visible without
          // adding another colour to the compound palette.
          if (stint.fresh === false) {
            g.line(x1 + g.s(2), y + g.s(3), x1 + g.s(2), y + g.s(3) + h, { color: "rgba(0,0,0,0.55)", width: g.s(2) });
          }
          if (w > g.s(22)) {
            g.text(compoundShort(stint.compound), x1 + w / 2, y + rowH / 2, {
              size: TYPE.micro, weight: 800, color: textOn(color), align: "center",
            });
          }
          g.hitRect({ row, stint }, x1, y, w, rowH);
        }
      });
    },
  };
}
