/* ==========================================================================
   Horizontal ranking bars — the quick-read companion to a distribution.
   --------------------------------------------------------------------------
   Bars start at the axis minimum rather than at zero: a 300–330 km/h field
   plotted from zero is a wall of identical bars. The axis says where it starts,
   so the scale is never implied to be zero-based.
   ========================================================================== */

import { scaleLinear, extent, ticks, TYPE } from "./engine.js";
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
      const showDelta = !!opts.deltaFormat && !narrow;
      // A row with no value is a real case — a driver whose channel is missing
      // — and it must not blow up the measurement pass that sizes the columns.
      const fmt = (v) => (Number.isFinite(v) ? (opts.format ? opts.format(v) : String(v)) : "");

      const p = g.reserve({
        left: 14,
        // The team-mate glyph sits between the label and the plot, so it is
        // part of what the gutter has to hold — otherwise it lands on the last
        // letter of a three-character driver code.
        gutterText: rows.map((r) => r.label + (r.styleIndex ? " ▲" : "")),
        gutterSize: TYPE.label,
        // One column's width is its widest entry. Joining every row's value
        // into a single string made the band as wide as the whole dataset and
        // left the bars a few pixels of plot to live in.
        valueText: rows.map((r) => fmt(r.value)).concat(
          rows.map((r) => r.emptyLabel).filter(Boolean)),
        deltaText: showDelta
          ? rows.map((r) => (Number.isFinite(r.delta) ? opts.deltaFormat(r.delta) : ""))
          : null,
        right: 14,
        xTicks: [fmt(rows.reduce((a, r) => (Number.isFinite(r.value) && r.value > a ? r.value : a), 0)) || "000.0"],
        xTitle: opts.axisLabel,
        top: 12,
      });
      g.frame();
      // Rows keep a readable height instead of stretching to fill the canvas: a
      // three-row ranking in a 4:5 card would otherwise draw bars taller than
      // they are long. The block is centred in whatever space is left.
      const maxBarH = g.s(opts.maxRowHeight || 46);
      const barH = rows.length ? Math.min(p.h / rows.length, maxBarH) : p.h;
      const yTop = p.y0 + Math.max(0, (p.h - barH * rows.length) / 2);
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

      const tickValues = ticks(lo, hi, Math.max(3, Math.round(p.w / 120)));
      g.axisX(x, { values: tickValues, format: opts.format, title: opts.axisLabel });
      const deltaW = showDelta
        ? g.measure(rows.map((r) => (Number.isFinite(r.delta) ? opts.deltaFormat(r.delta) : "")),
          TYPE.sub, 500, true) + g.s(10)
        : 0;

      rows.forEach((row, index) => {
        const y = yTop + index * barH;
        const h = barH - g.s(6);
        if (!Number.isFinite(row.value)) {
          g.text(row.label, p.x0 - gutterPx + g.s(12), y + barH / 2, {
            size: TYPE.label, weight: 700, mono: true, color: g.t.text2,
          });
          g.text(row.emptyLabel || "sin dato", p.x0 + g.s(8), y + barH / 2, {
            size: TYPE.sub, color: g.t.text2,
          });
          return;
        }
        const color = readable(row.color);
        const active = g.active && g.active.id === row.id;
      // A zero-length bar is not a bar. When the quantity is genuinely zero —
        // a driver with no detected events — the row still reports its value,
        // but drawing a rectangle for it would put a mark on the chart that
        // says "some" where the data says "none".
        const isZero = Math.abs(row.value) <= (opts.zeroEpsilon ?? 0);
        const w = Math.max(2, x(row.value) - p.x0);
        if (!isZero) {
          g.rect(p.x0, y + g.s(3), w, h, {
            fill: alpha(color, active ? 0.95 : 0.72),
            stroke: alpha("#ffffff", active ? 0.4 : 0.16),
            radius: 2,
          });
        }
        g.hitRect(row, p.x0 - gutterPx, y, p.w + gutterPx + g.margin.right, barH);

        g.text(row.label, p.x0 - gutterPx + g.s(12), y + barH / 2, {
          size: TYPE.label, weight: 700, mono: true, color: g.t.text,
        });
        if (row.styleIndex) {
          g.text(glyphFor(row.styleIndex), p.x0 - g.s(8), y + barH / 2, {
            size: TYPE.micro, color: alpha(color, 0.95), align: "right",
          });
        }
        const rightEdge = p.x1 + g.margin.right - g.s(10);
        if (Number.isFinite(row.delta) && showDelta) {
          g.text(opts.deltaFormat(row.delta), rightEdge, y + barH / 2, {
            size: TYPE.sub, mono: true, color: g.t.text2, align: "right",
          });
        }
        g.text(fmt(row.value), rightEdge - deltaW, y + barH / 2, {
          size: TYPE.label, weight: 650, mono: true, color: g.t.text, align: "right",
        });
      });
    },
  };
}
