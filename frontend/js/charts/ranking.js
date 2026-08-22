/* ==========================================================================
   Horizontal ranking bars — the quick-read companion to a distribution.
   --------------------------------------------------------------------------
   Bars start at the axis minimum rather than at zero: a 300–330 km/h field
   plotted from zero is a wall of identical bars. The axis says where it starts,
   so the scale is never implied to be zero-based.
   ========================================================================== */

import { scaleLinear, extent, ticks } from "./engine.js";
import { readable, alpha, glyphFor } from "../format.js";

/**
 * @param {object} opts
 *   rows    [{ id, label, sublabel, color, styleIndex, value, delta, payload }]
 *   format  (v) => string      bar value label
 *   deltaFormat (v) => string  secondary label
 *   axisLabel
 *   zeroBased boolean          force the axis to start at 0
 */
export function rankingSpec(opts) {
  const rows = opts.rows || [];
  const baseBarH = opts.barHeight || 22;

  return {
    height: () => rows.length * baseBarH + 46,
    tooltip: opts.tooltip,
    draw(g) {
      // Narrow screens give the bars the room instead of the two label columns.
      const narrow = g.width < 460;
      const gutter = opts.gutter ?? (narrow ? 48 : 64);
      const showDelta = !!opts.deltaFormat && !narrow;
      g.setMargin({ top: 10, right: narrow ? 58 : 96, bottom: 34, left: gutter });
      const p = g.plot;
      g.frame();
      const barH = rows.length ? p.h / rows.length : p.h;
      const gutterPx = g.margin.left;

      const values = rows.map((r) => r.value).filter(Number.isFinite);
      let [lo, hi] = extent(values);
      if (opts.zeroBased) lo = 0;
      else {
        const span = hi - lo || Math.abs(hi) || 1;
        lo = lo - span * 0.35;
      }
      hi += (hi - lo) * 0.02;
      const x = scaleLinear([lo, hi], [p.x0, p.x1]);

      const tickValues = ticks(lo, hi, Math.max(3, Math.round(p.w / 100)));
      g.axisX(x, { values: tickValues, format: opts.format, title: opts.axisLabel });

      rows.forEach((row, index) => {
        const y = p.y0 + index * barH;
        const h = barH - g.s(6);
        if (!Number.isFinite(row.value)) {
          g.text(row.label, p.x0 - gutterPx + g.s(12), y + barH / 2, { size: 11, weight: 700, mono: true, color: g.t.text3 });
          g.text("sin dato", p.x0 + g.s(6), y + barH / 2, { size: 10, color: g.t.text3 });
          return;
        }
        const color = readable(row.color);
        const active = g.active && g.active.id === row.id;
        const w = Math.max(2, x(row.value) - p.x0);
        g.rect(p.x0, y + g.s(3), w, h, {
          fill: alpha(color, active ? 0.95 : 0.72),
          stroke: alpha("#ffffff", active ? 0.4 : 0.16),
          radius: 2,
        });
        g.hitRect(row, p.x0 - gutterPx, y, p.w + gutterPx + g.s(90), barH);

        g.text(row.label, p.x0 - gutterPx + g.s(12), y + barH / 2, {
          size: 11, weight: 700, mono: true, color: g.t.text,
        });
        if (row.styleIndex) {
          g.text(glyphFor(row.styleIndex), p.x0 - g.s(8), y + barH / 2, {
            size: 8, color: alpha(color, 0.85), align: "right",
          });
        }
        g.text(opts.format ? opts.format(row.value) : String(row.value), p.x1 + g.s(8), y + barH / 2, {
          size: 11, weight: 650, mono: true, color: g.t.text,
        });
        if (row.delta != null && showDelta) {
          g.text(opts.deltaFormat(row.delta), p.x1 + g.s(90), y + barH / 2, {
            size: 10, mono: true, color: g.t.text3, align: "right",
          });
        }
      });

      g.watermark({ placement: "margin", strength: 0.2 });
    },
  };
}
