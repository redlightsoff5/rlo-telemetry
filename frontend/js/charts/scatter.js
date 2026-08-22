/* ==========================================================================
   Quadrant scatter — used by Peak Pace vs Consistency and the Speed Profile.
   --------------------------------------------------------------------------
   Median lines split the field into four regions. The regions are described by
   what they measure ("mayor ritmo punta", "mayor consistencia"), never by a
   verdict: no quadrant is labelled good or bad.
   ========================================================================== */

import { scaleLinear, extent, padExtent, ticks, TYPE } from "./engine.js";
import { readable, alpha, markFor } from "../format.js";

export function scatterSpec(opts) {
  const points = opts.points || [];

  return {
    height: (width) => Math.round(Math.min(Math.max(width * 0.58, 320), 560)),
    tooltip: opts.tooltip,
    draw(g) {
      let xDomain = padExtent(extent(points.map((d) => d.x)), 0.12, 0.02);
      let yDomain = padExtent(extent(points.map((d) => d.y)), 0.12, 0.02);
      if (opts.invertX) xDomain = [xDomain[1], xDomain[0]];
      if (opts.invertY) yDomain = [yDomain[1], yDomain[0]];

      // Measure the real tick strings before deciding the margins: a km/h axis
      // and a lap-time axis do not need the same left band.
      const yTicks = ticks(yDomain[0], yDomain[1], 5)
        .map((v) => (opts.yFormat ? opts.yFormat(v) : String(v)));
      const xTicks = ticks(xDomain[0], xDomain[1], 5)
        .map((v) => (opts.xFormat ? opts.xFormat(v) : String(v)));
      const arrows = opts.axisArrows || null;

      const p = g.reserve({
        yTicks,
        yTitle: opts.yLabel,
        xTicks,
        xTitle: opts.xLabel,
        xSubTitle: opts.xSubLabel || (arrows && arrows.x) || null,
        // A direction arrow gets its own band above the data. Nothing about
        // "up is more straight-line speed" belongs on top of a car.
        top: arrows && arrows.y ? 34 : 20,
        right: 22,
      });
      g.frame();

      const x = scaleLinear(xDomain, [p.x0, p.x1]);
      const y = scaleLinear(yDomain, [p.y1, p.y0]);

      g.axisY(y, { format: opts.yFormat, title: opts.yLabel, count: 5 });
      g.axisX(x, {
        format: opts.xFormat,
        title: opts.xLabel,
        subtitle: opts.xSubLabel || null,
        count: 5,
      });

      if (opts.ySubLabel) {
        const ctx = g.ctx;
        ctx.save();
        ctx.translate(g.s(TYPE.axisTitle) * 2.0, (p.y0 + p.y1) / 2);
        ctx.rotate(-Math.PI / 2);
        g.text(opts.ySubLabel, 0, 0, {
          size: TYPE.micro, weight: 600, color: g.t.text2, align: "center",
        });
        ctx.restore();
      }

      // ---- direction arrows ------------------------------------------- #
      // Discreet, but not a hint: a drawn arrow plus the words, in the margin
      // bands, so "which way is better" is answered without reading the scale.
      if (arrows && arrows.y) {
        const ay = p.y0 - g.s(11);
        const x0 = p.x0 + g.s(2);
        g.line(x0, ay + g.s(7), x0, ay - g.s(6), { color: g.t.text2, width: g.s(1.4) });
        g.path([[x0 - g.s(3.4), ay - g.s(2)], [x0, ay - g.s(7)], [x0 + g.s(3.4), ay - g.s(2)]],
          { color: g.t.text2, width: g.s(1.4) });
        g.text(arrows.y.toUpperCase(), x0 + g.s(9), ay, {
          size: TYPE.micro, weight: 700, color: g.t.text2, baseline: "middle",
        });
      }
      if (arrows && arrows.x && !opts.xSubLabel) {
        const by = g._bands ? g._bands.xSubY - g.s(TYPE.micro) * 0.45 : g.height - g.s(6);
        const label = arrows.x.toUpperCase();
        const w = g.measure(label, TYPE.micro, 700);
        const cx = (p.x0 + p.x1) / 2;
        g.text(label, cx - g.s(8), by, {
          size: TYPE.micro, weight: 700, color: g.t.text2, align: "center", baseline: "middle",
        });
        const ax = cx - g.s(8) + w / 2 + g.s(6);
        g.line(ax, by, ax + g.s(13), by, { color: g.t.text2, width: g.s(1.4) });
        g.path([[ax + g.s(9), by - g.s(3.4)], [ax + g.s(14), by], [ax + g.s(9), by + g.s(3.4)]],
          { color: g.t.text2, width: g.s(1.4) });
      }

      // ---- quadrant guides ------------------------------------------- #
      const q = opts.quadrants;
      if (q && Number.isFinite(q.x) && Number.isFinite(q.y)) {
        const qx = x(q.x);
        const qy = y(q.y);
        g.line(qx, p.y0, qx, p.y1, { color: g.t.gridStrong, width: 1, dash: [5, 4] });
        g.line(p.x0, qy, p.x1, qy, { color: g.t.gridStrong, width: 1, dash: [5, 4] });

        const labels = q.labels || {};
        const pad = g.s(9);
        const edge = (text, ex, ey, align) => {
          if (!text) return;
          g.text(text, ex, ey, {
            size: TYPE.micro, weight: 700, color: g.t.text2, align, baseline: "middle",
          });
        };
        edge(labels.xPos, p.x1 - pad, p.y0 + g.s(11), "right");
        edge(labels.xNeg, p.x0 + pad, p.y0 + g.s(11), "left");
        edge(labels.yPos, p.x0 + pad, p.y0 + g.s(26), "left");
        edge(labels.yNeg, p.x0 + pad, p.y1 - g.s(11), "left");

        // Corner captions name what each quadrant MEANS. They are readable
        // white text on their own plate, because a caption a reader has to
        // squint at is decoration; and the plate is what keeps them off the
        // cars underneath.
        const corners = q.corners || {};
        const caption = (text, cx, cy, align) => {
          if (!text) return;
          const w = g.measure(text, TYPE.micro, 700);
          const h = g.s(TYPE.micro) * 1.9;
          const bx = align === "right" ? cx - w - g.s(6) : cx - g.s(6);
          g.rect(bx, cy - h / 2, w + g.s(12), h, {
            fill: "rgba(10,12,15,0.72)", radius: g.s(3),
          });
          g.text(text, cx, cy, {
            size: TYPE.micro, weight: 700, color: g.t.text, align, baseline: "middle",
          });
        };
        const cy0 = p.y0 + g.s(11);
        const cy1 = p.y1 - g.s(11);
        caption(corners.topLeft, p.x0 + pad, cy0, "left");
        caption(corners.topRight, p.x1 - pad, cy0, "right");
        caption(corners.bottomLeft, p.x0 + pad, cy1, "left");
        caption(corners.bottomRight, p.x1 - pad, cy1, "right");
      }

      // ---- points ------------------------------------------------------ #
      const placed = [];
      points.forEach((point) => {
        if (!Number.isFinite(point.x) || !Number.isFinite(point.y)) return;
        const px = x(point.x);
        const py = y(point.y);
        const color = readable(point.color);
        const active = g.active && g.active.id === point.id;
        const r = g.s(active ? 8 : 6);
        g.marker(markFor(point.styleIndex), px, py, r, {
          fill: alpha(color, active ? 1 : 0.85),
          stroke: active ? "#fff" : "rgba(0,0,0,0.6)",
          lineWidth: active ? 1.6 : 1,
        });
        g.hit(point, px, py, r + g.s(3));

        // Labels prefer the right of the marker, then a few nudged positions.
        // Only when every candidate collides is a label dropped — and the
        // marker still stays, so no car ever disappears from the plot.
        const labelW = g.measure(point.label, TYPE.sub, 700, true) + g.s(4);
        const step = g.s(12);
        const rightX = px + r + g.s(4);
        const leftX = px - r - g.s(4) - labelW;
        const candidates = [
          [rightX, py], [rightX, py - step], [rightX, py + step],
          [leftX, py], [leftX, py - step], [leftX, py + step],
        ];
        const overlaps = (b) => placed.some((o) =>
          b.x < o.x + o.w && b.x + b.w > o.x && b.y < o.y + o.h && b.y + b.h > o.y);
        for (const [lx, ly] of candidates) {
          const box = { x: lx, y: ly - g.s(6), w: labelW, h: g.s(12) };
          if (ly < p.y0 || ly > p.y1) continue;
          // A label that would run off the canvas is worse than one nudged to
          // the other side of its marker.
          if (lx < g.s(2) || lx + labelW > g.width - g.s(2)) continue;
          if (overlaps(box) && !active) continue;
          placed.push(box);
          // The marker carries the identity colour; the name is ink. A team
          // colour bright enough to be a livery is not automatically a colour
          // you can read a word in, and the marker is right beside the label
          // doing that job already.
          g.text(point.label, lx, ly, {
            size: TYPE.sub, weight: 700, mono: true, color: g.t.text,
          });
          break;
        }
      });
    },
  };
}
