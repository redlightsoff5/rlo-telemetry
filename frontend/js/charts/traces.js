/* ==========================================================================
   Stacked telemetry traces, synchronised on distance.
   --------------------------------------------------------------------------
   Delta on top, then speed, throttle, brake and gear — all sharing one X axis
   in metres of the reference lap. Corner markers and sector dividers are drawn
   through every panel, so a difference in the delta can be read straight down
   to the channel that caused it.
   ========================================================================== */

import { scaleLinear, extent, padExtent, ticks } from "./engine.js";
import { readable, alpha, dashFor } from "../format.js";

/**
 * @param {object} opts
 *   distance  number[]  shared X grid (metres)
 *   panels    [{ key, label, format, weight, domain, type }]
 *             type: "line" | "step" | "fill" | "delta"
 *   series    [{ id, label, color, styleIndex, alpha, emphasis, hidden,
 *               values: { key: number[] } }]
 *             alpha/emphasis carry the focus model: with more than a handful
 *             of cars on screen, the ones not in focus stay visible but recede
 *             rather than being removed.
 *   corners   [{ distance, label }]
 *   sectors   [{ distance, label }]
 *   tooltip   ({index}) => html
 */
export function tracesSpec(opts) {
  const distance = opts.distance || [];
  const panels = opts.panels || [];
  const series = opts.series || [];
  const totalWeight = panels.reduce((a, p) => a + (p.weight || 1), 0);

  return {
    height: (width) => Math.round(Math.min(Math.max(width * 0.82, 420), 900)),
    tooltip: opts.tooltip,
    draw(g) {
      g.setMargin({ top: 12, right: 14, bottom: 34, left: 52 });
      const p = g.plot;
      g.frame();

      const x = scaleLinear([distance[0] ?? 0, distance[distance.length - 1] ?? 1], [p.x0, p.x1]);
      const gap = g.s(10);
      const usable = p.h - gap * (panels.length - 1);
      let top = p.y0;
      const layout = [];
      for (const panel of panels) {
        const h = (usable * (panel.weight || 1)) / totalWeight;
        layout.push({ panel, top, bottom: top + h });
        top += h + gap;
      }

      // Corner + sector guides run through every panel.
      const guides = [];
      for (const corner of opts.corners || []) guides.push({ ...corner, kind: "corner" });
      for (const sector of opts.sectors || []) guides.push({ ...sector, kind: "sector" });

      // Hidden series leave the plot entirely, including the axis domain: a
      // car you have switched off must not keep stretching the scale.
      const visible = series.filter((s) => !s.hidden);

      for (const { panel, top: y0, bottom: y1 } of layout) {
        const values = visible.flatMap((s) => s.values[panel.key] || []).filter(Number.isFinite);
        const domain = panel.domain || padExtent(extent(values), 0.08, 0.01);
        const y = scaleLinear(domain, [y1, y0]);

        // Panel background + label
        g.rect(p.x0, y0, p.w, y1 - y0, { fill: "rgba(255,255,255,0.014)" });
        for (const guide of guides) {
          const gx = x(guide.distance);
          if (gx < p.x0 || gx > p.x1) continue;
          g.line(gx, y0, gx, y1, {
            color: guide.kind === "sector" ? g.t.gridStrong : g.t.grid,
            width: guide.kind === "sector" ? 1.2 : 1,
            dash: guide.kind === "sector" ? null : [2, 3],
            alpha: guide.kind === "sector" ? 0.9 : 0.6,
          });
        }

        // Y ticks: three per panel is enough at this density. The delta panel
        // always includes zero — it is the reference the whole chart is read
        // against, so it must be labelled, not inferred.
        let tickValues = panel.ticks || ticks(domain[0], domain[1], 3);
        // A "nice" step can collapse to a single tick on a narrow range; fall
        // back to the endpoints so a panel is never left without a scale.
        if (tickValues.length < 2) {
          tickValues = [domain[0], (domain[0] + domain[1]) / 2, domain[1]];
        }
        if (panel.key === "delta" && !tickValues.some((t) => Math.abs(t) < 1e-9)) {
          tickValues = [...tickValues, 0].sort((a, b) => a - b);
        }
        for (const t of tickValues) {
          const ty = y(t);
          g.line(p.x0, ty, p.x1, ty, { color: g.t.grid, alpha: 0.5 });
          g.text(panel.format ? panel.format(t) : String(Math.round(t)), p.x0 - g.s(6), ty, {
            size: 9, mono: true, color: g.t.text3, align: "right",
          });
        }

        if (panel.key === "delta") {
          const zeroY = y(0);
          g.line(p.x0, zeroY, p.x1, zeroY, { color: g.t.text3, width: 1, alpha: 0.7 });
        }

        // A plate behind the panel name so it stays readable when a trace runs
        // underneath it.
        g.font(9.5, 700);
        const labelWidth = g.ctx.measureText(panel.label).width;
        g.rect(p.x0 + g.s(3), y0 + g.s(2), labelWidth + g.s(8), g.s(15), {
          fill: "rgba(12,14,18,0.78)", radius: g.s(3),
        });
        g.text(panel.label, p.x0 + g.s(7), y0 + g.s(9.5), {
          size: 9.5, weight: 700, color: g.t.text2,
        });

        // Series
        const ctx = g.ctx;
        ctx.save();
        ctx.beginPath();
        ctx.rect(p.x0, y0, p.w, y1 - y0);
        ctx.clip();
        // Dimmed first, emphasised last: whatever is in focus is drawn on top
        // of the field rather than under it.
        const order = [...series.entries()].sort((a, b) => (a[1].emphasis ? 1 : 0) - (b[1].emphasis ? 1 : 0));
        for (const [si, s] of order) {
          const data = s.values[panel.key];
          if (!data || s.hidden) continue;
          if (panel.key === "delta" && si === 0) continue;   // the reference is the zero line
          const color = readable(s.color);
          const pts = [];
          for (let i = 0; i < data.length; i++) {
            if (!Number.isFinite(data[i])) continue;
            pts.push([x(distance[i]), y(data[i])]);
            if (panel.type === "step" && i + 1 < data.length) pts.push([x(distance[i + 1]), y(data[i])]);
          }
          if (!pts.length) continue;
          const opacity = s.alpha ?? 1;
          if (panel.type === "fill") {
            g.path([[pts[0][0], y1], ...pts, [pts[pts.length - 1][0], y1]], {
              fill: alpha(color, 0.16 * opacity), color: null, close: true,
            });
          }
          const width = (panel.key === "delta" ? 2 : 1.4) * (s.emphasis ? 1.15 : 1);
          g.path(pts, { color, width: g.s(width), dash: dashFor(s.styleIndex), alpha: opacity });
        }
        ctx.restore();
      }

      // Corner labels along the bottom of the first panel.
      for (const guide of guides) {
        const gx = x(guide.distance);
        if (gx < p.x0 || gx > p.x1) continue;
        g.text(guide.label, gx, p.y0 - g.s(2), {
          size: guide.kind === "sector" ? 9 : 8,
          weight: guide.kind === "sector" ? 700 : 500,
          color: guide.kind === "sector" ? g.t.text2 : g.t.text3,
          align: "center", baseline: "bottom",
        });
      }

      // Shared X axis
      g.axisX(x, {
        count: Math.max(3, Math.round(p.w / 90)),
        format: (v) => `${Math.round(v)} m`,
        title: opts.xLabel || "Distancia de vuelta (m)",
        grid: false,
      });

      // Crosshair + hover columns. The cursor can come from this chart's own
      // hover or from anywhere else in the workspace — the map, or playback.
      const external = opts.cursor ? opts.cursor() : null;
      const cursorIndex = Number.isFinite(external)
        ? external
        : (g.active && Number.isFinite(g.active.index) ? g.active.index : null);
      if (Number.isFinite(cursorIndex)) {
        const cx = x(distance[cursorIndex]);
        g.line(cx, p.y0, cx, p.y1, { color: g.t.accent, width: 1, alpha: 0.85 });
        for (const { panel, top: y0, bottom: y1 } of layout) {
          const values = visible.flatMap((s) => s.values[panel.key] || []).filter(Number.isFinite);
          const domain = panel.domain || padExtent(extent(values), 0.08, 0.01);
          const y = scaleLinear(domain, [y1, y0]);
          series.forEach((s, si) => {
            const data = s.values[panel.key];
            if (!data || s.hidden || (panel.key === "delta" && si === 0)) return;
            const v = data[cursorIndex];
            if (!Number.isFinite(v)) return;
            g.marker("circle", cx, y(v), g.s(s.emphasis ? 3.4 : 2.6), {
              fill: readable(s.color), stroke: "#0b0c0e", lineWidth: g.s(1),
              alpha: s.alpha ?? 1,
            });
          });
        }
      }
      const step = Math.max(1, Math.floor(distance.length / Math.max(60, p.w / 3)));
      for (let i = 0; i < distance.length; i += step) {
        g.hitColumn({ index: i }, x(distance[i]), Math.max(3, p.w / (distance.length / step) / 2));
      }

      g.watermark({ placement: "margin", strength: 0.2 });
    },
  };
}
