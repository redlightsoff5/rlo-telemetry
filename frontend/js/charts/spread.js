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

import { scaleLinear, extent, ticks, TYPE } from "./engine.js";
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
      // alive, so the delta column — which the axis already shows — steps aside
      // rather than squeezing the data into a sliver.
      const narrow = g.width < 460;
      const showDelta = !!opts.deltaFormat && !narrow;

      // Both side bands are measured from the strings that will be drawn: a
      // grid of three-letter codes needs a narrower gutter than a list of team
      // names, and "1:15.584" needs a wider value column than "319".
      const tickValues = ticks(domain[0], domain[1], Math.max(3, Math.round(g.width / 140)));
      const gutterText = rows.flatMap((r) => [r.label, r.sublabel]).filter(Boolean);
      const valueText = rows.flatMap((r) => [
        r.value,
        showDelta && r.delta != null ? opts.deltaFormat(r.delta) : null,
      ]).filter(Boolean);

      const p = g.reserve({
        left: 16,
        gutterText: gutterText.map((t) => `${t}  `),
        gutterSize: TYPE.label,
        valueText: rows.map((r) => r.value).filter(Boolean),
        deltaText: showDelta
          ? rows.map((r) => (r.delta != null ? opts.deltaFormat(r.delta) : ""))
          : null,
        right: 14,
        xTicks: tickValues.map((v) => (opts.format ? opts.format(v) : String(v))),
        xTitle: opts.valueLabel,
        top: 16,
      });
      g.frame();
      // Rows keep a readable height instead of stretching to fill the canvas: a
      // three-row ranking in a 4:5 card would otherwise draw bars taller than
      // they are long. The block is centred in whatever space is left.
      const maxRowH = g.s(opts.maxRowHeight || 54);
      const rowH = rows.length ? Math.min(p.h / rows.length, maxRowH) : p.h;
      const yTop = p.y0 + Math.max(0, (p.h - rowH * rows.length) / 2);
      const gutterPx = g.margin.left;
      const valuePx = g.margin.right;

      const x = scaleLinear(domain, [p.x0, p.x1]);
      g.axisX(x, {
        values: tickValues,
        format: opts.format,
        title: opts.valueLabel,
      });

      if (opts.reference && Number.isFinite(opts.reference.value)) {
        const rx = x(opts.reference.value);
        g.line(rx, p.y0, rx, p.y1, { color: g.t.red, width: 1, dash: [4, 3], alpha: 0.55 });
        if (opts.reference.label) {
          g.text(opts.reference.label, rx + g.s(5), p.y0 + g.s(8), {
            size: TYPE.micro, weight: 700, color: g.t.red, align: "left",
          });
        }
      }

      rows.forEach((row, index) => {
        const top = yTop + index * rowH;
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
        g.text(row.label, p.x0 - gutterPx + g.s(12), top + rowH * (row.sublabel ? 0.38 : 0.5), {
          size: compact ? TYPE.sub : TYPE.label, weight: 700, mono: true, color: g.t.text,
        });
        if (row.styleIndex) {
          g.text(glyphFor(row.styleIndex), p.x0 - g.s(9), top + rowH * 0.5, {
            size: TYPE.micro, color: alpha(color, 0.95), align: "right",
          });
        }
        if (row.sublabel) {
          g.text(row.sublabel, p.x0 - gutterPx + g.s(12), top + rowH * 0.76, {
            size: TYPE.micro, color: g.t.text2,
          });
        }

        // ---- right column: value + delta --------------------------------- #
        const deltaX = p.x1 + valuePx - g.s(8);
        // The delta hugs the right edge; the value sits clear of the widest
        // delta this chart will draw, measured rather than assumed.
        const deltaW = showDelta
          ? g.measure(rows.map((r) => (r.delta != null ? opts.deltaFormat(r.delta) : "")),
            compact ? TYPE.sub : TYPE.label, 500, true) + g.s(10)
          : 0;
        if (row.delta != null && showDelta) {
          g.text(opts.deltaFormat(row.delta), deltaX, mid, {
            size: compact ? TYPE.sub : TYPE.label, mono: true, align: "right",
            color: g.t.text2,
          });
        }
        if (row.value != null) {
          g.text(row.value, deltaX - deltaW, mid, {
            size: compact ? TYPE.sub : TYPE.label, weight: 650, mono: true, align: "right",
            color: index === 0 ? g.t.red : g.t.text,
          });
        }

        if (index > 0) g.line(p.x0 - gutterPx, top, p.x1 + valuePx, top, { color: g.t.grid, alpha: 0.5 });
      });
    },
  };
}
