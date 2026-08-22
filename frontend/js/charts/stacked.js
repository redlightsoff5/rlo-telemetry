/* ==========================================================================
   Stacked shares — one horizontal bar per driver, adding up to 100 %.
   --------------------------------------------------------------------------
   Used for the driving state: how a lap was spent, in four mutually exclusive
   parts. The bar is the whole lap, so a segment's length is directly readable
   as "this much of the lap", and two drivers can be compared by looking down a
   column rather than by doing arithmetic.

   A driver whose channel is missing gets a row too, saying so. Dropping the row
   would hide the gap; drawing it as 0 % would invent a fact.
   ========================================================================== */

import { scaleLinear, TYPE } from "./engine.js";
import { readable, getContrastText, alpha } from "../format.js";

/**
 * @param {object} opts
 *   rows      [{ id, label, sublabel, color, available, missingLabel,
 *                parts: [{ key, value }] }]
 *   segments  [{ key, label, color }]  — the legend order, left to right
 *   format    (v) => string            — how a share is written
 *   tooltip   (payload) => html
 */
export function stackedSpec(opts) {
  const rows = opts.rows || [];
  const segments = opts.segments || [];
  const rowH = opts.rowHeight || 30;

  return {
    height: () => rows.length * rowH + 58,
    tooltip: opts.tooltip,
    draw(g) {
      // The legend lives inside the canvas, in a band reserved at the top, so
      // it travels with the image. Four colours with no key is a puzzle.
      const legendH = segments.length ? TYPE.sub * 2.2 : 0;
      const p = g.reserve({
        gutterText: rows.flatMap((r) => [r.label, r.sublabel]).filter(Boolean),
        gutterSize: TYPE.label,
        left: 14,
        right: 14,
        xTicks: ["100 %"],
        xTitle: opts.valueLabel || "% de la vuelta",
        top: 14 + legendH,
      });
      g.frame();

      if (segments.length) {
        let lx = p.x0 - g.margin.left + g.s(12);
        const ly = p.y0 - g.s(legendH * 0.55);
        for (const seg of segments) {
          const sw = g.s(9);
          g.rect(lx, ly - sw / 2, sw, sw, { fill: seg.color, radius: g.s(2) });
          const w = g.text(seg.label, lx + sw + g.s(6), ly, {
            size: TYPE.sub, weight: 600, color: g.t.text,
          });
          lx += sw + g.s(6) + w + g.s(16);
        }
      }
      const gutterPx = g.margin.left;
      // Rows keep a readable height instead of stretching to fill the canvas: a
      // three-row ranking in a 4:5 card would otherwise draw bars taller than
      // they are long. The block is centred in whatever space is left.
      const maxBarH = g.s(opts.maxRowHeight || 52);
      const barH = rows.length ? Math.min(p.h / rows.length, maxBarH) : p.h;
      const yTop = p.y0 + Math.max(0, (p.h - barH * rows.length) / 2);
      const x = scaleLinear([0, 100], [p.x0, p.x1]);

      g.axisX(x, {
        values: [0, 25, 50, 75, 100],
        format: (v) => `${Math.round(v)} %`,
        title: opts.valueLabel || "% de la vuelta",
      });

      // Two lines of identity need room for two lines. Below that the second
      // one is dropped rather than overlapped — a crushed sublabel costs the
      // label its legibility too, and the lap time is the less important half.
      const twoLine = barH >= g.s(TYPE.label + TYPE.micro + 7);

      rows.forEach((row, index) => {
        const y = yTop + index * barH;
        const h = Math.max(g.s(8), barH - g.s(9));
        const top = y + (barH - h) / 2;

        g.text(row.label, p.x0 - gutterPx + g.s(12),
          y + barH * (row.sublabel && twoLine ? 0.36 : 0.5), {
            size: TYPE.label, weight: 700, mono: true, color: g.t.text,
          });
        if (row.sublabel && twoLine) {
          g.text(row.sublabel, p.x0 - gutterPx + g.s(12), y + barH * 0.74, {
            size: TYPE.micro, color: g.t.text2,
          });
        }
        g.rect(p.x0 - gutterPx + g.s(4), top, g.s(3), h, { fill: readable(row.color), radius: 1.5 });

        if (!row.available) {
          g.rect(p.x0, top, p.w, h, {
            fill: "rgba(255,255,255,0.03)", stroke: g.t.border, radius: g.s(3),
          });
          g.text(row.missingLabel || "Sin dato", p.x0 + g.s(10), y + barH / 2, {
            size: TYPE.sub, weight: 600, color: g.t.text2,
          });
          return;
        }

        let cursor = 0;
        for (const seg of segments) {
          const part = (row.parts || []).find((s) => s.key === seg.key);
          const value = part ? part.value : 0;
          if (!Number.isFinite(value) || value <= 0) continue;
          const x0 = x(cursor);
          const x1 = x(cursor + value);
          const w = Math.max(1, x1 - x0);
          const active = g.active && g.active.rowId === row.id && g.active.key === seg.key;
          g.rect(x0, top, w, h, { fill: seg.color, alpha: active ? 1 : 0.9 });
          if (active) g.rect(x0, top, w, h, { stroke: "#fff", lineWidth: g.s(1.4) });
          g.hitRect({ rowId: row.id, row, key: seg.key, segment: seg, value }, x0, top, w, h);

          // The number goes inside its own segment when it fits, with ink
          // measured against that segment's colour — these are light fills.
          const label = opts.format ? opts.format(value) : `${value}`;
          if (w > g.measure(label, TYPE.micro, 700) + g.s(12)) {
            g.text(label, x0 + w / 2, top + h / 2, {
              size: TYPE.micro, weight: 700, color: getContrastText(seg.color), align: "center",
            });
          }
          cursor += value;
        }
        // A hairline between rows keeps a 22-row bar chart trackable.
        if (index > 0) g.line(p.x0 - gutterPx, y, p.x1, y, { color: g.t.grid, alpha: 0.5 });
      });
    },
  };
}

/** The four driving states, in the order they read on the bar. */
export const DRIVING_SEGMENTS = [
  { key: "full", label: "A fondo", color: "#46c46a" },
  { key: "partial", label: "Gas parcial", color: "#f5c518" },
  { key: "coast", label: "Coast", color: "#46d5c8" },
  { key: "brake", label: "Freno", color: "#e2544a" },
];

export const SEGMENT_COLOR = Object.fromEntries(DRIVING_SEGMENTS.map((s) => [s.key, s.color]));
export const SEGMENT_LABEL = Object.fromEntries(DRIVING_SEGMENTS.map((s) => [s.key, s.label]));
export const segmentAlpha = alpha;
