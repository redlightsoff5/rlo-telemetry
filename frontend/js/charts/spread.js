/* ==========================================================================
   Spread ranking — the replacement for the density ridge.
   --------------------------------------------------------------------------
   One row per driver, and only three marks on it:

     ●   the median          — the row's headline, and what the list is sorted by
     ◆   the best value      — the peak, kept visually separate from the typical
     —   the middle 50 %     — a thin line, so consistency is a length, not a shape

   A density curve answered a question nobody was asking. This answers the two
   that people actually ask of a session — "who is quickest on typical pace"
   and "how repeatable is it" — and it answers them at a glance, in a form that
   survives being 22 rows long on a phone.

   Individual laps are available but never the default: they are texture, and
   they belong behind "Mostrar vueltas".
   ========================================================================== */

import { scaleLinear, extent, ticks } from "./engine.js";
import { readable, alpha, glyphFor } from "../format.js";

const ROW_H = 34;
const ROW_H_COMPACT = 27;

/**
 * @param {object} opts
 *   rows        [{ id, label, sublabel, color, styleIndex, team,
 *                  median, best, p25, p75, n, value, delta, points }]
 *               points: [{ value, color, payload }] — only drawn when showPoints
 *   valueLabel  axis title
 *   format      (v) => string
 *   deltaFormat (v) => string  for the right-hand column
 *   reference   { value, label } vertical rule
 *   showPoints  boolean
 *   bestLabel   what ◆ means in this chart ("mejor vuelta" / "máximo")
 *   tooltip     (payload) => html
 */
export function spreadSpec(opts) {
  const rows = opts.rows || [];
  const compact = opts.compact ?? rows.length > 14;
  const baseRowH = compact ? ROW_H_COMPACT : ROW_H;

  const values = [];
  for (const row of rows) {
    for (const key of ["median", "best", "p25", "p75"]) {
      if (Number.isFinite(row[key])) values.push(row[key]);
    }
    if (opts.showPoints) {
      for (const p of row.points || []) if (Number.isFinite(p.value)) values.push(p.value);
    }
  }
  let domain = opts.domain || extent(values);
  // Padding in data units, not a percentage: the markers have a fixed pixel
  // radius, so the room they need does not scale with the range.
  const span = (domain[1] - domain[0]) || Math.abs(domain[1]) || 1;
  domain = [domain[0] - span * 0.06, domain[1] + span * 0.06];

  return {
    height: () => rows.length * baseRowH + 56,
    tooltip: opts.tooltip,
    draw(g) {
      // On a phone the identity gutter and the value column would eat the plot
      // alive, so both shrink and the delta column — which the axis already
      // shows — steps aside rather than squeezing the data into a sliver.
      const narrow = g.width < 460;
      const gutter = opts.gutter ?? (narrow ? 56 : 80);
      const valueCol = opts.valueCol ?? (narrow ? 72 : 132);
      const showDelta = !!opts.deltaFormat && !narrow;

      g.setMargin({ top: 14, right: valueCol + 10, bottom: 34, left: gutter });
      const p = g.plot;
      g.frame();
      const rowH = rows.length ? p.h / rows.length : p.h;
      const gutterPx = g.margin.left;
      const valuePx = g.margin.right;

      const x = scaleLinear(domain, [p.x0, p.x1]);
      g.axisX(x, {
        values: ticks(domain[0], domain[1], Math.max(3, Math.round(p.w / 100))),
        format: opts.format,
        title: opts.valueLabel,
      });

      if (opts.reference && Number.isFinite(opts.reference.value)) {
        const rx = x(opts.reference.value);
        g.line(rx, p.y0, rx, p.y1, { color: g.t.red, width: 1, dash: [4, 3], alpha: 0.55 });
        if (opts.reference.label) {
          g.text(opts.reference.label, rx + g.s(4), p.y0 + g.s(7), {
            size: 9, weight: 700, color: g.t.red, align: "left",
          });
        }
      }

      rows.forEach((row, index) => {
        const top = p.y0 + index * rowH;
        const mid = top + rowH / 2;
        const active = g.active && g.active.rowId === row.id;
        const color = readable(row.color);

        if (index % 2 === 1) g.rect(p.x0, top, p.w, rowH, { fill: "rgba(255,255,255,0.016)" });
        if (active) g.rect(p.x0, top, p.w, rowH, { fill: alpha(row.color || "#888", 0.08) });
        g.hitRect({ rowId: row.id, row, kind: "row" }, p.x0 - gutterPx, top, p.w + gutterPx + valuePx, rowH);

        // ---- individual laps, only on request --------------------------- #
        if (opts.showPoints) {
          const jitter = rowH * 0.16;
          (row.points || []).forEach((point, i) => {
            if (!Number.isFinite(point.value)) return;
            const px = x(point.value);
            const py = mid - rowH * 0.24 + (((i * 2654435761) % 1000) / 1000 - 0.5) * 2 * jitter;
            g.marker("circle", px, py, g.s(2.3), {
              fill: point.color || color, alpha: 0.7,
              stroke: "rgba(0,0,0,0.5)", lineWidth: 0.6,
            });
            g.hit({ rowId: row.id, row, point, kind: "lap" }, px, py, g.s(4.5));
          });
        }

        // ---- the middle 50 % -------------------------------------------- #
        const barY = opts.showPoints ? mid + rowH * 0.2 : mid;
        if (Number.isFinite(row.p25) && Number.isFinite(row.p75)) {
          const x1 = x(row.p25);
          const x2 = x(row.p75);
          g.line(x1, barY, x2, barY, { color: alpha(color, active ? 0.95 : 0.6), width: g.s(1.6) });
          for (const v of [row.p25, row.p75]) {
            g.line(x(v), barY - g.s(3.4), x(v), barY + g.s(3.4), {
              color: alpha(color, active ? 0.95 : 0.6), width: g.s(1.2),
            });
          }
        }

        // ---- best ------------------------------------------------------- #
        if (Number.isFinite(row.best)) {
          g.marker("diamond", x(row.best), barY, g.s(4.4), {
            stroke: g.t.text, lineWidth: g.s(1.3), alpha: active ? 1 : 0.85,
          });
        }

        // ---- median: the headline --------------------------------------- #
        if (Number.isFinite(row.median)) {
          g.marker("circle", x(row.median), barY, g.s(5), {
            fill: color, stroke: "#0b0c0e", lineWidth: g.s(1.6),
          });
          g.marker("circle", x(row.median), barY, g.s(5), {
            stroke: "rgba(255,255,255,0.9)", lineWidth: g.s(1),
          });
        }

        // ---- left gutter: identity -------------------------------------- #
        g.rect(p.x0 - gutterPx + g.s(4), top + rowH * 0.24, g.s(3), rowH * 0.52,
          { fill: color, radius: 1.5 });
        // Ink is always a text token: the team colour is carried by the bar and
        // the markers, never by the letters.
        g.text(row.label, p.x0 - gutterPx + g.s(12), top + rowH * (row.sublabel ? 0.4 : 0.5), {
          size: compact ? 10.5 : 11.5, weight: 700, mono: true, color: g.t.text,
        });
        if (row.styleIndex) {
          g.text(glyphFor(row.styleIndex), p.x0 - g.s(10), top + rowH * 0.5, {
            size: 8, color: alpha(color, 0.9), align: "right",
          });
        }
        if (row.sublabel) {
          g.text(row.sublabel, p.x0 - gutterPx + g.s(12), top + rowH * 0.74, {
            size: 9, color: g.t.text3,
          });
        }

        // ---- right column: value + delta --------------------------------- #
        const deltaX = p.x1 + valuePx - g.s(8);
        if (row.delta != null && showDelta) {
          g.text(opts.deltaFormat(row.delta), deltaX, mid, {
            size: compact ? 10 : 10.5, mono: true, align: "right",
            color: index === 0 ? g.t.text2 : g.t.text3,
          });
        }
        if (row.value != null) {
          g.text(row.value, deltaX - (showDelta ? g.s(62) : 0), mid, {
            size: compact ? 10.5 : 11.5, weight: 650, mono: true, align: "right",
            color: index === 0 ? g.t.red : g.t.text,
          });
        }

        if (index > 0) g.line(p.x0 - gutterPx, top, p.x1 + valuePx, top, { color: g.t.grid, alpha: 0.5 });
      });

      g.watermark({ placement: "margin", strength: 0.2 });
    },
  };
}
