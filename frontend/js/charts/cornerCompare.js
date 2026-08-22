/* ==========================================================================
   Corner comparison — one row per corner, the drivers inside it.
   --------------------------------------------------------------------------
   Built for braking, where the question is always "who brakes later at Turn 1"
   and never "rank all the corner/driver pairs". Giving every pair its own row
   answers the second question and buries the first: forty rows reading
   "T1 ANT", "T1 NOR", "T2 ANT"… with no visual grouping at all.

   So the corner is the row. Inside it each driver gets a bar, stacked
   vertically, and the value sits immediately after its own bar rather than in a
   column at the far edge of the canvas — a value parked 600px from a 40px bar
   is a value the eye has to hunt for.

   A corner where nobody has a reliable reading is not drawn. A corner where one
   driver is missing shows the others and an em dash for the gap.
   ========================================================================== */

import { scaleLinear, ticks, TYPE } from "./engine.js";
import { readable, alpha } from "../format.js";

/**
 * @param {object} opts
 *   corners   [{ label, entries: [{ id, driver, color, value }] }]
 *             already filtered: a corner with no usable value must not be here
 *   format    (v) => string
 *   axisLabel string
 *   lowerIsBetter  boolean — only affects which end is highlighted
 *   tooltip   (payload) => html
 */
export function cornerCompareSpec(opts) {
  const corners = opts.corners || [];
  const perCorner = Math.max(1, ...corners.map((c) => c.entries.length));
  // Each driver's bar plus a little air, then a gap between corners.
  const BAR = 17;
  const CORNER_PAD = 9;
  const cornerH = perCorner * BAR + CORNER_PAD;

  return {
    height: () => corners.length * cornerH + 56,
    tooltip: opts.tooltip,
    draw(g) {
      const values = corners.flatMap((c) => c.entries.map((e) => e.value)).filter(Number.isFinite);
      const hi = values.length ? Math.max(...values) : 1;
      const lo = opts.zeroBased === false && values.length ? Math.min(...values) : 0;
      const span = hi - lo || 1;
      const top = hi + span * 0.04;

      const valueStrings = values.map((v) => opts.format(v));
      const driverStrings = corners.flatMap((c) => c.entries.map((e) => e.driver));

      const p = g.reserve({
        gutterText: corners.map((c) => c.label),
        gutterSize: TYPE.label,
        left: 14,
        // Room for the driver code and the value that follow each bar, so the
        // scale can use the rest — about three quarters of the plot.
        right: 16,
        valueText: [`${driverStrings[0] || "XXX"}  ${valueStrings[0] || "000"}`],
        xTicks: [opts.format(top)],
        xTitle: opts.axisLabel,
        top: 14,
      });
      g.frame();

      const gutterPx = g.margin.left;
      const labelW = g.measure(driverStrings, TYPE.sub, 700, true) + g.s(8);
      const valueW = g.measure(valueStrings.concat(["—"]), TYPE.sub, 650, true) + g.s(10);
      // The bars own most of the width and the annotations trail them, so the
      // scale has to stop early enough that the longest bar's label still lands
      // inside the plot. Roughly three quarters for the data, a quarter for the
      // two words that explain it.
      const annotation = labelW + valueW + g.s(16);
      const barSpan = Math.max(g.s(60), Math.min(p.w * 0.78, p.w - annotation));
      const x = scaleLinear([lo, top], [p.x0, p.x0 + barSpan]);

      // Major grid only — one line per tick, nothing between them.
      const tickValues = ticks(lo, top, 4);
      for (const t of tickValues) {
        const tx = x(t);
        if (tx < p.x0 || tx > p.x0 + barSpan) continue;
        g.line(tx, p.y0, tx, p.y1, { color: g.t.grid, alpha: 0.65 });
        g.text(opts.format(t), tx, p.y1 + g.s(TYPE.tick), {
          size: TYPE.tick, mono: true, color: g.t.text2, align: "center",
        });
      }
      if (opts.axisLabel) {
        g.text(opts.axisLabel, p.x0 + barSpan / 2,
          g._bands ? g._bands.xTitleY : g.height - g.s(6), {
            size: TYPE.axisTitle, weight: 650, color: g.t.text,
            align: "center", baseline: "bottom",
          });
      }

      const rowH = corners.length ? Math.min(p.h / corners.length, g.s(cornerH * 1.6)) : p.h;
      const yStart = p.y0 + Math.max(0, (p.h - rowH * corners.length) / 2);

      corners.forEach((corner, index) => {
        const y0 = yStart + index * rowH;
        if (index % 2 === 1) {
          g.rect(p.x0 - gutterPx, y0, p.w + gutterPx, rowH, { fill: "rgba(255,255,255,0.016)" });
        }
        if (index > 0) {
          g.line(p.x0 - gutterPx, y0, p.x1, y0, { color: g.t.grid, alpha: 0.6 });
        }

        // The corner number, once, vertically centred on its group.
        g.text(corner.label, p.x0 - gutterPx + g.s(10), y0 + rowH / 2, {
          size: TYPE.label, weight: 700, mono: true, color: g.t.text,
        });

        const n = corner.entries.length;
        const slot = (rowH - g.s(CORNER_PAD)) / n;
        const barH = Math.min(slot - g.s(3), g.s(BAR));

        corner.entries.forEach((entry, i) => {
          const cy = y0 + g.s(CORNER_PAD) / 2 + slot * i + slot / 2;
          const color = readable(entry.color);
          const active = g.active && g.active.id === entry.id;

          if (!Number.isFinite(entry.value)) {
            g.text(entry.driver, p.x0 + g.s(2), cy, {
              size: TYPE.sub, weight: 700, mono: true, color: g.t.text2,
            });
            g.text("—", p.x0 + labelW + g.s(6), cy, {
              size: TYPE.sub, mono: true, color: g.t.text2,
            });
            return;
          }

          const w = Math.max(g.s(2), x(entry.value) - p.x0);
          g.rect(p.x0, cy - barH / 2, w, barH, {
            fill: alpha(color, active ? 0.98 : 0.8),
            stroke: alpha("#ffffff", active ? 0.45 : 0.12),
            radius: 2,
          });
          g.hitRect(entry, p.x0 - gutterPx, cy - slot / 2, p.w + gutterPx, slot);

          // Driver then value, immediately after the bar.
          g.text(entry.driver, p.x0 + w + g.s(7), cy, {
            size: TYPE.sub, weight: 700, mono: true, color: g.t.text,
          });
          g.text(opts.format(entry.value), p.x0 + w + g.s(7) + labelW, cy, {
            size: TYPE.sub, weight: 650, mono: true, color: g.t.text,
          });
        });
      });
    },
  };
}
