/* ==========================================================================
   Energy waterfall — how one lap's Energy Store got from start to finish.
   --------------------------------------------------------------------------
   Start level, then every source of recovery stacked on as a rise, then the
   deployment as one fall, then the level it ended on. The point of the form is
   that it only closes if the arithmetic does: a waterfall whose last bar does
   not land on the "end" marker is a visible accounting error, which is exactly
   what you want from a chart whose subject is a balance.

   The first and last bars are absolute levels and are drawn from the floor.
   Everything between them is a change and floats.
   ========================================================================== */

import { scaleLinear, ticks, TYPE } from "./engine.js";
import { readable, getContrastText } from "../format.js";

/**
 * @param {object} opts
 *   steps   [{ label, value, kind, color }]
 *           kind: "start" | "rise" | "fall" | "end"
 *   format  (v) => string
 *   unit    string
 *   note    string   — drawn under the axis, e.g. the closure residual
 *   tooltip (payload) => html
 */
export function waterfallSpec(opts) {
  const steps = opts.steps || [];
  const fmt = opts.format || ((v) => v.toFixed(2));

  return {
    height: () => 300,
    tooltip: opts.tooltip,
    draw(g) {
      const p = g.reserve({
        yTicks: [fmt(0), fmt(-8), fmt(8)],
        yTitle: opts.unit || "MJ",
        xTicks: steps.map((s) => s.label),
        bottom: 6,
        left: 10, right: 14,
        top: 26,
      });
      g.frame();
      if (!steps.length) {
        g.text("Sin balance energético", g.width / 2, g.height / 2,
          { align: "center", color: g.t.text3 });
        return;
      }

      // Walk the steps once to find where each bar starts and ends.
      const bars = [];
      let level = 0;
      for (const step of steps) {
        if (step.kind === "start") {
          bars.push({ ...step, from: 0, to: step.value });
          level = step.value;
        } else if (step.kind === "end") {
          bars.push({ ...step, from: 0, to: step.value });
        } else {
          const delta = step.kind === "fall" ? -Math.abs(step.value) : Math.abs(step.value);
          bars.push({ ...step, from: level, to: level + delta, delta });
          level += delta;
        }
      }

      let lo = 0, hi = 0;
      for (const b of bars) {
        lo = Math.min(lo, b.from, b.to);
        hi = Math.max(hi, b.from, b.to);
      }
      const pad = (hi - lo) * 0.14 || 1;
      const y = scaleLinear([lo - pad * 0.4, hi + pad], [p.y1, p.y0]);

      g.axisY(y, { format: fmt, count: 5, title: opts.unit || "MJ" });

      const slot = p.w / bars.length;
      const barW = Math.min(slot * 0.62, g.s(70));

      bars.forEach((bar, i) => {
        const cx = p.x0 + slot * (i + 0.5);
        const top = Math.min(y(bar.from), y(bar.to));
        const bottom = Math.max(y(bar.from), y(bar.to));
        const h = Math.max(2, bottom - top);
        const colour = readable(bar.color || defaultColor(bar.kind));

        g.rect(cx - barW / 2, top, barW, h, { fill: colour, radius: g.s(2) });
        g.hitRect({ ...bar }, cx - barW / 2, top, barW, h);

        // Connector to the next bar, so the eye follows the running level.
        if (i < bars.length - 1 && bar.kind !== "end") {
          const next = bars[i + 1];
          if (next.kind !== "end") {
            const ly = y(bar.to);
            g.line(cx + barW / 2, ly, p.x0 + slot * (i + 1.5) - barW / 2, ly,
              { color: g.t.text3, dash: [3, 3], alpha: 0.6 });
          }
        }

        // The value sits inside the bar when it fits, above it when it does not.
        const text = (bar.kind === "rise" ? "+" : bar.kind === "fall" ? "−" : "")
          + fmt(Math.abs(bar.kind === "start" || bar.kind === "end" ? bar.to : bar.delta));
        const inside = h > g.s(TYPE.label) * 1.9;
        g.text(text, cx, inside ? top + h / 2 : top - g.s(7), {
          size: TYPE.label, weight: 700, mono: true, align: "center",
          color: inside ? getContrastText(colour) : g.t.text,
          baseline: inside ? "middle" : "bottom",
        });

        g.text(bar.label, cx, p.y1 + g.s(TYPE.tick), {
          size: TYPE.micro, weight: 600, color: g.t.text2, align: "center",
          maxWidth: slot * 0.95,
        });
      });

      if (opts.note) {
        g.text(opts.note, (p.x0 + p.x1) / 2, p.y0 - g.s(9), {
          size: TYPE.micro, color: g.t.text3, align: "center", baseline: "bottom",
        });
      }
    },
  };
}

function defaultColor(kind) {
  if (kind === "rise") return "#3671c6";
  if (kind === "fall") return "#46d5c8";
  return "#7f8794";
}
