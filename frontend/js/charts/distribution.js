/* ==========================================================================
   Distribution chart — the signature RLO visualisation.
   --------------------------------------------------------------------------
   One row per driver (or team), reading left to right:

     ▸ a density ridge  — the shape of the car's performance, not just its peak
     ▸ every single lap — one dot each, coloured by compound
     ▸ the Q1–Q3 span   — how consistent the run was
     ▸ the median       — a solid marker, the row's headline number
     ▸ the best lap     — a thin outlined tick

   Horizontal by design: driver codes stay readable, and adding cars grows the
   chart downwards, which is exactly how a phone wants to scroll.
   ========================================================================== */

import { scaleLinear, extent, padExtent, ticks } from "./engine.js";
import { readable, alpha, glyphFor } from "../format.js";

const ROW_H = 40;
const ROW_H_COMPACT = 32;

/**
 * @param {object} opts
 *   rows        [{ id, label, sublabel, color, styleIndex, stats, kde, points }]
 *               points: [{ value, color, payload }]
 *   valueLabel  axis title
 *   format      (v) => string   for axis ticks and the row value column
 *   domain      optional [min,max] override
 *   reference   optional { value, label } vertical rule (e.g. session best)
 *   higherIsBetter  boolean — flips which end is "best" for the value column
 *   tooltip     (payload) => html
 */
export function distributionSpec(opts) {
  const rows = opts.rows || [];
  const compact = opts.compact ?? false;
  const baseRowH = compact ? ROW_H_COMPACT : ROW_H;
  const gutter = opts.gutter ?? 74;
  const valueCol = opts.valueCol ?? 66;

  const allValues = [];
  for (const row of rows) {
    for (const p of row.points || []) if (Number.isFinite(p.value)) allValues.push(p.value);
    if (row.kde) { allValues.push(row.kde.x[0], row.kde.x[row.kde.x.length - 1]); }
  }
  const domain = opts.domain || padExtent(extent(allValues), 0.03, 0.02);

  return {
    height: () => rows.length * baseRowH + 54,
    tooltip: opts.tooltip,
    draw(g) {
      g.setMargin({ top: 12, right: valueCol + 12, bottom: 34, left: gutter });
      const p = g.plot;
      g.frame();
      // Rows fill the plot rather than assuming a fixed pixel height, so an
      // export at any size lays out exactly like the live chart.
      const rowH = rows.length ? p.h / rows.length : p.h;
      const gutterPx = g.margin.left;
      const valuePx = g.margin.right;

      const x = scaleLinear(domain, [p.x0, p.x1]);

      // Grid + axis
      const tickValues = ticks(domain[0], domain[1], Math.max(3, Math.round(p.w / 90)));
      g.axisX(x, { values: tickValues, format: opts.format, title: opts.valueLabel });

      // Reference rule (session benchmark)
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
        const bottom = top + rowH;
        if (bottom < p.y0 || top > p.y1) return;
        const active = g.active && g.active.rowId === row.id;

        // Row banding: alternate a barely-there tint so long lists stay trackable.
        if (index % 2 === 1) {
          g.rect(p.x0, top, p.w, rowH, { fill: "rgba(255,255,255,0.016)" });
        }
        if (active) g.rect(p.x0, top, p.w, rowH, { fill: alpha(row.color || "#888", 0.07) });
        g.hitRect({ rowId: row.id, row, kind: "row" }, p.x0, top, p.w, rowH);

        const color = readable(row.color);
        const ridgeBase = top + rowH * 0.62;
        const ridgeTop = top + rowH * 0.10;

        // ---- density ridge -------------------------------------------- #
        if (row.kde && row.kde.x.length > 2) {
          const pts = row.kde.x.map((vx, i) => [
            x(vx),
            ridgeBase - row.kde.y[i] * (ridgeBase - ridgeTop),
          ]);
          const area = [[pts[0][0], ridgeBase], ...pts, [pts[pts.length - 1][0], ridgeBase]];
          g.path(area, { fill: alpha(row.color || "#888", active ? 0.34 : 0.2), color: null, close: true });
          g.path(pts, { color: alpha(color, active ? 0.95 : 0.65), width: 1.2 });
        }

        // ---- individual laps ------------------------------------------- #
        const stripY = top + rowH * 0.76;
        const jitterRange = rowH * 0.11;
        const points = row.points || [];
        points.forEach((point, i) => {
          if (!Number.isFinite(point.value)) return;
          const px = x(point.value);
          // Deterministic jitter: redrawing must not reshuffle the dots.
          const jitter = (((i * 2654435761) % 1000) / 1000 - 0.5) * 2 * jitterRange;
          const py = stripY + jitter;
          const isActivePoint = g.active && g.active.point === point;
          g.marker("circle", px, py, g.s(isActivePoint ? 4 : 2.6), {
            fill: point.color || color,
            stroke: isActivePoint ? "#fff" : "rgba(0,0,0,0.55)",
            lineWidth: isActivePoint ? 1.4 : 0.7,
            alpha: isActivePoint ? 1 : 0.88,
          });
          g.hit({ rowId: row.id, row, point, kind: "lap" }, px, py, g.s(5));
        });

        // ---- IQR span + median ------------------------------------------ #
        const stats = row.stats;
        if (stats) {
          const barY = top + rowH * 0.955;
          if (Number.isFinite(stats.q1) && Number.isFinite(stats.q3)) {
            g.line(x(stats.q1), barY, x(stats.q3), barY, { color: alpha(color, 0.85), width: g.s(3) });
            for (const v of [stats.q1, stats.q3]) {
              g.line(x(v), barY - g.s(3), x(v), barY + g.s(3), { color: alpha(color, 0.85), width: g.s(1.5) });
            }
          }
          if (Number.isFinite(stats.min)) {
            g.marker("circle", x(stats.min), barY, g.s(2.6), {
              stroke: "#fff", lineWidth: 1.1, alpha: 0.8,
            });
          }
          if (Number.isFinite(stats.median)) {
            // The median is the row's headline: a filled diamond outlined in
            // white so it is unmistakable on top of the ridge and the dots.
            g.marker("diamond", x(stats.median), stripY, g.s(5.2), {
              fill: color, stroke: "#0b0c0e", lineWidth: g.s(1.4),
            });
            g.marker("diamond", x(stats.median), stripY, g.s(5.2), {
              stroke: "rgba(255,255,255,0.85)", lineWidth: g.s(0.9),
            });
          }
        }

        // ---- left gutter: identity -------------------------------------- #
        g.rect(p.x0 - gutterPx + g.s(4), top + rowH * 0.24, g.s(3), rowH * 0.52, { fill: color, radius: 1.5 });
        g.text(row.label, p.x0 - gutterPx + g.s(12), top + rowH * 0.42, {
          size: compact ? 10.5 : 11.5, weight: 700, mono: true,
          color: active ? g.t.text : g.t.text,
        });
        if (row.styleIndex) {
          g.text(glyphFor(row.styleIndex), p.x0 - g.s(12), top + rowH * 0.42, {
            size: 8, color: alpha(color, 0.9), align: "right",
          });
        }
        const sub = row.sublabel || (stats ? `n=${stats.n}` : "");
        if (sub) {
          g.text(sub, p.x0 - gutterPx + g.s(12), top + rowH * 0.72, {
            size: 9, color: g.t.text3,
          });
        }

        // ---- right column: the headline number --------------------------- #
        if (row.value != null) {
          g.text(row.value, p.x1 + valuePx - g.s(8), top + rowH * 0.5, {
            size: compact ? 10.5 : 11.5, weight: 650, mono: true, align: "right",
            color: index === 0 ? g.t.red : g.t.text2,
          });
        }

        if (index > 0) g.line(p.x0 - gutterPx, top, p.x1 + valuePx, top, { color: g.t.grid, alpha: 0.5 });
      });

      g.watermark({ placement: "margin", strength: 0.2 });
    },
  };
}
