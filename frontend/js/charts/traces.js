/* ==========================================================================
   Stacked telemetry traces, synchronised on distance.
   --------------------------------------------------------------------------
   Delta on top, then speed, throttle, brake and gear — all sharing one X axis
   in metres of the reference lap. Corner markers and sector dividers are drawn
   through every panel, so a difference in the delta can be read straight down
   to the channel that caused it.
   ========================================================================== */

import { scaleLinear, extent, padExtent, ticks, TYPE } from "./engine.js";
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
  // Panels declare the height they want, in pixels, because a delta trace and
  // a gear trace are not the same kind of signal and giving them equal space
  // wastes the screen on one and starves the other. The numbers are treated as
  // proportions when the chart is re-rendered at another size (an export), so
  // the relationship survives even when the total does not.
  const totalWeight = panels.reduce((a, panel) => a + (panel.h || 120), 0);
  // Every panel's name sits in the gap ABOVE it, never on top of its data.
  const LABEL_BAND = 17;
  const GAP = 9;
  const legendSeries = series.filter((item) => !item.hidden);
  const legendColumns = Math.max(2, Math.floor((typeof window === "undefined" ? 900 : window.innerWidth) / 190));
  const legendRows = Math.ceil(legendSeries.length / legendColumns);

  return {
    // A phone gets shorter panels, so a cause and its effect fit on one screen.
    height: (width) => Math.round(totalWeight * (width && width < 560 ? 0.7 : 1)
      + (LABEL_BAND + GAP) * panels.length + 46),
    tooltip: opts.tooltip,
    draw(g) {
      const yTickSamples = panels.flatMap((panel) => {
        const values = panel.ticks || [0, 100];
        return values.map((v) => (panel.format ? panel.format(v) : String(v)));
      });
      const renderLegendColumns = Math.max(2, Math.floor((g.width - g.s(90)) / g.s(145)));
      const renderLegendRows = Math.ceil(legendSeries.length / renderLegendColumns);
      const p = g.reserve({
        yTicks: yTickSamples.concat(["-0.00", "000"]),
        xTicks: ["0000 m"],
        xTitle: opts.xLabel || "Lap distance (m)",
        // Corner and sector names are drawn a full label band above the first
        // panel, so that band has to be bought before the plot rect is set —
        // otherwise the top row is clipped by the edge of the canvas.
        top: 8,
        topLabels: LABEL_BAND + TYPE.micro * 1.6 + renderLegendRows * 15,
        right: 16,
        left: 8,
      });
      g.frame();

      // The visible domain is owned by the workspace, not by this chart, and is
      // read fresh on every draw — which is also why an export of a zoomed
      // chart shows the zoom without anyone having to pass it along.
      const fullDomain = [distance[0] ?? 0, distance[distance.length - 1] ?? 1];
      const requested = opts.range ? opts.range() : null;
      const domainX = Array.isArray(requested) && requested.length === 2
        && Number.isFinite(requested[0]) && Number.isFinite(requested[1])
        && requested[1] > requested[0]
        ? requested
        : fullDomain;
      const x = scaleLinear(domainX, [p.x0, p.x1]);
      const inView = (d) => d >= domainX[0] - 1e-6 && d <= domainX[1] + 1e-6;
      const band = g.s(LABEL_BAND);
      const gap = g.s(GAP);
      const usable = p.h - (band + gap) * panels.length;
      let top = p.y0;
      const layout = [];
      for (const panel of panels) {
        const h = (usable * (panel.h || 120)) / totalWeight;
        top += band;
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
      // Source identity is part of the canvas so PNG exports remain clear.
      const columns = Math.max(2, Math.floor(p.w / g.s(145)));
      const itemWidth = p.w / columns;
      const rows = Math.ceil(legendSeries.length / columns);
      const legendTop = p.y0 - g.s(LABEL_BAND + TYPE.micro * 1.6 + rows * 15);
      legendSeries.forEach((item, index) => {
        const column = index % columns;
        const row = Math.floor(index / columns);
        const lx = p.x0 + column * itemWidth;
        const ly = legendTop + g.s(8 + row * 15);
        g.line(lx, ly, lx + g.s(18), ly, {
          color: readable(item.color), width: g.s(1.6), dash: dashFor(item.dashIndex ?? item.styleIndex),
        });
        g.text(item.label || item.id, lx + g.s(24), ly, {
          size: TYPE.micro, color: g.t.text2, baseline: "middle",
        });
      });

      // Only the samples inside the window may set a panel's Y scale. Keeping
      // the whole lap's extent would leave a braking zone squashed into the
      // bottom eighth of a speed panel that is mostly empty straight.
      const viewIndices = [];
      for (let i = 0; i < distance.length; i++) if (inView(distance[i])) viewIndices.push(i);
      const panelDomain = (panel) => {
        if (panel.domain) return panel.domain;
        const values = [];
        for (const s of visible) {
          const data = s.values[panel.key];
          if (!data) continue;
          for (const i of viewIndices) if (Number.isFinite(data[i])) values.push(data[i]);
        }
        return padExtent(extent(values), 0.08, 0.01);
      };

      for (const { panel, top: y0, bottom: y1 } of layout) {
        const domain = panelDomain(panel);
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
          g.line(p.x0, ty, p.x1, ty, { color: g.t.grid, alpha: 0.55 });
          g.text(panel.format ? panel.format(t) : String(Math.round(t)), p.x0 - g.s(7), ty, {
            size: TYPE.tick, mono: true, color: g.t.text2, align: "right",
          });
        }

        if (panel.key === "delta") {
          const zeroY = y(0);
          g.line(p.x0, zeroY, p.x1, zeroY, { color: g.t.text3, width: 1, alpha: 0.7 });
        }

        // The panel name lives in its own band above the data. It used to sit
        // inside the plot on a translucent plate, which meant "Acelerador (%)"
        // was permanently parked on top of the first corner of the lap.
        g.text(panel.label, p.x0, y0 - g.s(5), {
          size: TYPE.sub, weight: 700, color: g.t.text, baseline: "bottom",
        });
        if (panel.note) {
          g.text(panel.note, p.x1, y0 - g.s(5), {
            size: TYPE.micro, weight: 600, color: g.t.text2, align: "right", baseline: "bottom",
          });
        }

        // Series
        const ctx = g.ctx;
        ctx.save();
        ctx.beginPath();
        ctx.rect(p.x0, y0, p.w, y1 - y0);
        ctx.clip();
        /* With two cars the gap has an owner at every metre, so the area says
           whose it is: above zero the reference is ahead, below it the rival. */
        if (panel.key === "delta" && visible.length === 2 && visible[0] === series[0]) {
          const rival = visible[1];
          const gap = rival.values.delta || [];
          const area = [];
          for (let i = 0; i < gap.length; i++) {
            if (Number.isFinite(gap[i]) && inView(distance[i])) area.push([x(distance[i]), y(gap[i])]);
          }
          const zeroY = Math.max(y0, Math.min(y1, y(0)));
          if (area.length > 1) {
            const shape = [[area[0][0], zeroY], ...area, [area[area.length - 1][0], zeroY]];
            for (const [from, to, owner] of [[y0, zeroY, series[0]], [zeroY, y1, rival]]) {
              ctx.save();
              ctx.beginPath();
              ctx.rect(p.x0, from, p.w, Math.max(0, to - from));
              ctx.clip();
              g.path(shape, { fill: alpha(readable(owner.color), 0.24), color: null, close: true });
              ctx.restore();
            }
          }
        }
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
            // One sample of margin on each side: without it a zoomed trace
            // stops a few pixels short of the frame instead of crossing it.
            const near = inView(distance[i])
              || (i + 1 < distance.length && inView(distance[i + 1]))
              || (i > 0 && inView(distance[i - 1]));
            if (!near) continue;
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
          g.path(pts, { color, width: g.s(width), dash: dashFor(s.dashIndex ?? s.styleIndex), alpha: opacity });
        }
        ctx.restore();
      }

      // Corner and sector markers, in the top margin above every panel.
      // Sectors first, then corners where there is room: two labels printed on top
      // of each other are worth less than one.
      const taken = [];
      for (const guide of [...guides].sort((a, b) => (a.kind === "sector" ? 0 : 1) - (b.kind === "sector" ? 0 : 1))) {
        const gx = x(guide.distance);
        if (gx < p.x0 || gx > p.x1) continue;
        const half = g.s(3 + 3.2 * String(guide.label).length);
        if (taken.some(([at, room]) => Math.abs(at - gx) < room + half)) continue;
        taken.push([gx, half]);
        g.text(guide.label, gx, p.y0 - g.s(LABEL_BAND) - g.s(3), {
          size: guide.kind === "sector" ? TYPE.micro : TYPE.micro * 0.92,
          weight: guide.kind === "sector" ? 700 : 600,
          color: guide.kind === "sector" ? g.t.text : g.t.text2,
          align: "center", baseline: "bottom",
        });
      }

      // Shared X axis
      g.axisX(x, {
        count: Math.max(3, Math.round(p.w / g.s(110))),
        format: (v) => `${Math.round(v)} m`,
        title: opts.xLabel || "Lap distance (m)",
        grid: false,
      });

      // Crosshair + hover columns. The cursor can come from this chart's own
      // hover or from anywhere else in the workspace — the map, or playback.
      const external = opts.cursor ? opts.cursor() : null;
      const cursorIndex = Number.isFinite(external)
        ? external
        : (g.active && Number.isFinite(g.active.index) ? g.active.index : null);
      if (Number.isFinite(cursorIndex) && inView(distance[cursorIndex])) {
        const cx = x(distance[cursorIndex]);
        g.line(cx, p.y0, cx, p.y1, { color: g.t.accent, width: 1, alpha: 0.85 });
        for (const { panel, top: y0, bottom: y1 } of layout) {
          const y = scaleLinear(panelDomain(panel), [y1, y0]);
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
      const hits = viewIndices.length ? viewIndices : distance.map((_, i) => i);
      const step = Math.max(1, Math.floor(hits.length / Math.max(60, p.w / 3)));
      const halfWidth = Math.max(3, p.w / Math.max(1, hits.length / step) / 2);
      for (let k = 0; k < hits.length; k += step) {
        g.hitColumn({ index: hits[k] }, x(distance[hits[k]]), halfWidth);
      }
    },
  };
}
