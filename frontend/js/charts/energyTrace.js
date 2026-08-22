/* ==========================================================================
   Energy traces — estimated ES state and MGU-K power, against distance.
   --------------------------------------------------------------------------
   Two things here are deliberately not like the other traces in the app.

   The state of charge is NEVER drawn as a bare line. It is an estimate with a
   band around it, and a crisp line would claim a precision the model does not
   have — so the band is drawn first and the line only ever sits inside it. A
   caller that has no band does not get a line either; it gets a dashed one,
   which reads as "indicative" rather than "measured".

   The MGU-K panel draws the regulatory envelope behind the estimate. That
   background is not an estimate at all: Article C5.2.8 makes the deployment
   ceiling a closed-form function of car speed, and the speed is measured. So
   the reader can see the ceiling fall away above 290 km/h and see whether the
   car was following it or falling short of it — which is the whole difference
   between a regulatory taper and clipping.
   ========================================================================== */

import { scaleLinear, ticks, TYPE } from "./engine.js";
import { readable, alpha } from "../format.js";

/** Colour per energy state. One table, used by the trace, the map and the key. */
export const STATE_COLORS = {
  DEPLOY: "#46d5c8",
  REGULATORY_TAPER: "#2f8f96",
  CLIPPING: "#e8302a",
  SUPERCLIPPING: "#b24ba7",
  BRAKING_REGEN: "#3671c6",
  LIFT_COAST_REGEN: "#64c4ff",
  PARTIAL_THROTTLE_REGEN: "#f5c518",
  OTHER_REGEN: "#7a8290",
  NEUTRAL: "#454b55",
  UNKNOWN: "#2b2f36",
};

export const stateColor = (name) => STATE_COLORS[name] || STATE_COLORS.UNKNOWN;

/**
 * @param {object} opts
 *   distance   number[]                 shared X grid, metres
 *   panels     [{ key, label, unit, kind, h, domain, format }]
 *              kind: "soc" | "power" | "line"
 *   series     [{ id, label, color, styleIndex, alpha, emphasis,
 *                 values: {key: number[]}, band: {key: number},
 *                 states: string[], ceiling: number[], floor: number[],
 *                 expected: number[], absolute: boolean }]
 *   corners    [{ distance, label }]
 *   sectors    [{ distance, label }]
 *   tooltip    ({index}) => html
 */
export function energyTraceSpec(opts) {
  const distance = opts.distance || [];
  const panels = opts.panels || [];
  const series = opts.series || [];
  const totalWeight = panels.reduce((a, p) => a + (p.h || 130), 0);
  const LABEL_BAND = 17;
  const GAP = 10;

  return {
    height: () => Math.round(totalWeight + (LABEL_BAND + GAP) * panels.length + 48),
    tooltip: opts.tooltip,
    draw(g) {
      const p = g.reserve({
        yTicks: ["-350", "100 %", "0.00"],
        xTicks: ["0000 m"],
        xTitle: opts.xLabel || "Distancia de vuelta (m)",
        top: 8,
        topLabels: LABEL_BAND + TYPE.micro * 1.6,
        right: 16,
        left: 8,
      });
      g.frame();
      if (!distance.length || !panels.length) {
        g.text("Sin datos de energía", g.width / 2, g.height / 2,
          { align: "center", color: g.t.text3 });
        return;
      }

      const x = scaleLinear([distance[0], distance[distance.length - 1]], [p.x0, p.x1]);
      const labelBand = g.s(LABEL_BAND);
      const gap = g.s(GAP);
      const available = p.h - (labelBand + gap) * panels.length;
      const unit = available / totalWeight;

      // Corner and sector marks run through every panel, so a change in the
      // MGU-K trace can be read straight to the corner it belongs to.
      const marks = [];
      for (const c of opts.corners || []) {
        if (Number.isFinite(c.distance)) marks.push({ ...c, kind: "corner" });
      }
      for (const s of opts.sectors || []) {
        if (Number.isFinite(s.distance)) marks.push({ ...s, kind: "sector" });
      }

      let y = p.y0 + g.s(TYPE.micro) * 1.6;
      for (const panel of panels) {
        const h = (panel.h || 130) * unit;
        const top = y + labelBand;
        const bottom = top + h;

        g.text(panel.label, p.x0, y + labelBand * 0.5, {
          size: TYPE.sub, weight: 700, color: g.t.text,
        });
        if (panel.unit) {
          g.text(panel.unit, p.x1, y + labelBand * 0.5, {
            size: TYPE.micro, color: g.t.text3, align: "right",
          });
        }

        const domain = panel.domain || panelDomain(panel, series);
        const yScale = scaleLinear(domain, [bottom, top]);
        const tickValues = panel.ticks || ticks(domain[0], domain[1], 4, { maxCount: 5 });
        for (const t of tickValues) {
          const ty = yScale(t);
          if (ty < top - 0.5 || ty > bottom + 0.5) continue;
          g.line(p.x0, ty, p.x1, ty, { color: g.t.grid });
          g.text(panel.format ? panel.format(t) : String(t), p.x0 - g.s(8), ty, {
            size: TYPE.tick, mono: true, color: g.t.text2, align: "right",
          });
        }

        for (const mark of marks) {
          const mx = x(mark.distance);
          if (mx < p.x0 || mx > p.x1) continue;
          g.line(mx, top, mx, bottom, {
            color: mark.kind === "sector" ? g.t.gridStrong : g.t.grid,
            dash: mark.kind === "sector" ? null : [2, 4],
            alpha: mark.kind === "sector" ? 0.9 : 0.55,
          });
        }

        g.clipPlot(() => {
          if (panel.kind === "power") drawPowerPanel(g, panel, series, x, yScale, top, bottom);
          else if (panel.kind === "soc") drawSocPanel(g, panel, series, x, yScale, distance);
          else drawLinePanel(g, panel, series, x, yScale, distance);
        });

        // Zero line last, so it reads on top of the fills.
        if (domain[0] < 0 && domain[1] > 0) {
          g.line(p.x0, yScale(0), p.x1, yScale(0), { color: g.t.text3, alpha: 0.55 });
        }
        y = bottom + gap;
      }

      // Corner and sector names, once, in the band bought for them at the top.
      for (const mark of marks) {
        const mx = x(mark.distance);
        if (mx < p.x0 || mx > p.x1) continue;
        g.text(mark.label, mx, p.y0 - g.s(2), {
          size: TYPE.micro, weight: mark.kind === "sector" ? 800 : 600,
          color: mark.kind === "sector" ? g.t.text : g.t.text3,
          align: "center", baseline: "bottom",
        });
      }

      g.axisX(x, {
        format: (v) => `${Math.round(v)}`,
        count: Math.max(4, Math.round(p.w / (110 * g.scale))),
        title: opts.xLabel || "Distancia de vuelta (m)",
        grid: false,
      });

      // Hover strips: the reader points at a distance, not at a curve.
      const step = Math.max(1, Math.floor(distance.length / 300));
      for (let i = 0; i < distance.length; i += step) {
        g.hitColumn({ index: i, distance: distance[i] }, x(distance[i]),
          Math.max(3, p.w / distance.length));
      }
      if (g.active && Number.isFinite(g.active.index)) {
        const cx = x(distance[g.active.index]);
        g.line(cx, p.y0, cx, p.y1, { color: "#ffffff", alpha: 0.35, width: g.s(1) });
      }
    },
  };
}

function panelDomain(panel, series) {
  let lo = Infinity, hi = -Infinity;
  for (const s of series) {
    for (const v of s.values?.[panel.key] || []) {
      if (!Number.isFinite(v)) continue;
      if (v < lo) lo = v;
      if (v > hi) hi = v;
    }
  }
  if (!Number.isFinite(lo)) return [0, 1];
  const pad = (hi - lo) * 0.08 || 1;
  return [lo - pad, hi + pad];
}

/** MGU-K power: regulatory envelope behind, estimate in front, state-coloured. */
function drawPowerPanel(g, panel, series, x, yScale, top, bottom) {
  for (const s of series) {
    const values = s.values?.[panel.key];
    if (!values) continue;
    const dim = s.emphasis === false;
    const op = dim ? 0.35 : 1;

    // The envelope. Not an estimate: the regulation, evaluated at a measured
    // speed. Drawn as a faint filled ceiling so the taper above 290 km/h is a
    // shape rather than a footnote.
    if (s.ceiling && !dim) {
      const pts = s.ceiling.map((v, i) => [x(s.distanceAt ? s.distanceAt(i) : i), yScale(v)]);
      drawEnvelope(g, s.ceiling, s.floor, x, yScale, top, bottom, s.grid);
      void pts;
    }
    if (s.expected && !dim) {
      const pts = [];
      for (let i = 0; i < s.expected.length; i++) {
        const v = s.expected[i];
        if (Number.isFinite(v)) pts.push([x(s.grid[i]), yScale(v)]);
      }
      g.path(pts, { color: g.t.text3, width: g.s(1), dash: [3, 4], alpha: 0.5 * op });
    }

    // The estimate, one coloured segment per state.
    const states = s.states || [];
    const ctx = g.ctx;
    ctx.save();
    ctx.globalAlpha = op;
    ctx.lineWidth = g.s(dim ? 1.2 : 2);
    ctx.lineJoin = "round";
    ctx.lineCap = "round";
    for (let i = 1; i < values.length; i++) {
      const a = values[i - 1], b = values[i];
      if (!Number.isFinite(a) || !Number.isFinite(b)) continue;
      ctx.beginPath();
      ctx.strokeStyle = dim ? readable(s.color) : stateColor(states[i]);
      ctx.moveTo(x(s.grid[i - 1]), yScale(a));
      ctx.lineTo(x(s.grid[i]), yScale(b));
      ctx.stroke();
    }
    ctx.restore();
  }
}

function drawEnvelope(g, ceiling, floor, x, yScale, top, bottom, grid) {
  const upper = [];
  for (let i = 0; i < ceiling.length; i++) {
    if (Number.isFinite(ceiling[i])) upper.push([x(grid[i]), yScale(ceiling[i])]);
  }
  if (upper.length > 1) {
    g.path([...upper, [upper[upper.length - 1][0], top], [upper[0][0], top]], {
      close: true, fill: "rgba(70,213,200,0.07)", color: null,
    });
    g.path(upper, { color: "#46d5c8", width: g.s(1), dash: [5, 4], alpha: 0.55 });
  }
  if (!floor) return;
  const lower = [];
  for (let i = 0; i < floor.length; i++) {
    if (Number.isFinite(floor[i])) lower.push([x(grid[i]), yScale(floor[i])]);
  }
  if (lower.length > 1) {
    g.path([...lower, [lower[lower.length - 1][0], bottom], [lower[0][0], bottom]], {
      close: true, fill: "rgba(54,113,198,0.07)", color: null,
    });
    g.path(lower, { color: "#3671c6", width: g.s(1), dash: [5, 4], alpha: 0.55 });
  }
}

/** State of charge: band first, line inside it, never a bare line. */
function drawSocPanel(g, panel, series, x, yScale, distance) {
  for (const s of series) {
    const values = s.values?.[panel.key];
    if (!values) continue;
    const colour = readable(s.color);
    const dim = s.emphasis === false;
    const op = dim ? 0.35 : 1;
    const band = s.band?.[panel.key];

    if (Number.isFinite(band) && band > 0 && !dim) {
      const upper = [], lower = [];
      for (let i = 0; i < values.length; i++) {
        if (!Number.isFinite(values[i])) continue;
        upper.push([x(s.grid[i]), yScale(values[i] + band)]);
        lower.push([x(s.grid[i]), yScale(values[i] - band)]);
      }
      if (upper.length > 1) {
        g.path([...upper, ...lower.reverse()], {
          close: true, fill: alpha(colour, 0.16), color: null,
        });
      }
    }

    const pts = [];
    for (let i = 0; i < values.length; i++) {
      if (Number.isFinite(values[i])) pts.push([x(s.grid[i]), yScale(values[i])]);
    }
    // A trace whose absolute level the constraints could not pin is dashed: it
    // is the SHAPE that means something, and a solid line would say otherwise.
    g.path(pts, {
      color: colour, width: g.s(dim ? 1.2 : 2), alpha: op,
      dash: s.absolute === false ? [6, 4] : null,
    });
  }
}

function drawLinePanel(g, panel, series, x, yScale) {
  for (const s of series) {
    const values = s.values?.[panel.key];
    if (!values) continue;
    const pts = [];
    for (let i = 0; i < values.length; i++) {
      if (Number.isFinite(values[i])) pts.push([x(s.grid[i]), yScale(values[i])]);
    }
    g.path(pts, {
      color: readable(s.color), width: g.s(s.emphasis === false ? 1.1 : 1.7),
      alpha: s.emphasis === false ? 0.35 : 1,
    });
  }
}
