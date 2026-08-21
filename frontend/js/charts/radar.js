/* ==========================================================================
   Percentile radar — two drivers against the whole field.
   --------------------------------------------------------------------------
   Every axis is a percentile within the season's field, so the shape is
   comparable across very different metrics. 100 means "best of the field on
   this axis", not "perfect".
   ========================================================================== */

import { readable, alpha } from "../format.js";

export function radarSpec({ axes, entries, tooltip }) {
  return {
    height: (width) => Math.round(Math.min(Math.max(width * 0.7, 300), 460)),
    tooltip,
    draw(g) {
      const p = g.setMargin({ top: 34, right: 60, bottom: 30, left: 60 });
      g.frame();
      const cx = (p.x0 + p.x1) / 2;
      const cy = (p.y0 + p.y1) / 2;
      const radius = Math.min(p.w, p.h) / 2 - g.s(6);
      const n = axes.length;
      const angle = (i) => (Math.PI * 2 * i) / n - Math.PI / 2;
      const at = (i, value) => [
        cx + Math.cos(angle(i)) * radius * (value / 100),
        cy + Math.sin(angle(i)) * radius * (value / 100),
      ];

      // Web
      for (const ring of [25, 50, 75, 100]) {
        const pts = axes.map((_, i) => at(i, ring));
        g.path([...pts, pts[0]], { color: g.t.grid, width: g.s(ring === 100 ? 1.2 : 1), alpha: 0.9 });
      }
      axes.forEach((_, i) => {
        const [x, y] = at(i, 100);
        g.line(cx, cy, x, y, { color: g.t.grid, alpha: 0.8 });
      });

      // Series
      for (const entry of entries) {
        const color = readable(entry.color);
        const pts = entry.values.map((v, i) => at(i, Math.max(2, v)));
        g.path([...pts, pts[0]], { fill: alpha(color, 0.16), color, width: g.s(2), close: true });
        pts.forEach(([x, y], i) => {
          g.marker("circle", x, y, g.s(3.4), { fill: color, stroke: "#0b0c0e", lineWidth: g.s(1) });
          g.hit({ entry, axis: axes[i], value: entry.values[i] }, x, y, g.s(7));
        });
      }

      // Axis labels
      axes.forEach((label, i) => {
        const [x, y] = at(i, 118);
        const a = angle(i);
        g.text(label, x, y, {
          size: 9.5, weight: 650, color: g.t.text2,
          align: Math.abs(Math.cos(a)) < 0.3 ? "center" : (Math.cos(a) > 0 ? "left" : "right"),
        });
      });

      g.text("percentil respecto a toda la parrilla · 100 = mejor del campo", cx, p.y1 + g.s(14), {
        size: 9, color: g.t.text3, align: "center",
      });

      g.watermark({ placement: "margin", strength: 0.2 });
    },
  };
}
