/* ==========================================================================
   Dominio del circuito — the lap drawn in the colours of who owns it.
   --------------------------------------------------------------------------
   The circuit at full size, every piece of the canonical partition painted in
   its own verdict. Three rules, none of them cosmetic:

   * a driver's colour appears only where the margin cleared the uncertainty.
     A nominal fastest is never coloured — that is precisely the claim the
     measurement refuses to make;
   * a technical tie and an unmeasured piece are different states and are drawn
     differently: the tie solid grey because it IS a measurement, the
     unmeasured piece broken because it is not;
   * the legend always carries the tie and unavailable keys, in every export,
     because a reader looking at a printed map has nothing else to go on.

   The geometry is the reference lap's own outline and the segments' own
   metres — the same two numbers the segment ranking quotes, read once here.
   ========================================================================== */

import { TYPE } from "./engine.js";
import { readable, alpha } from "../format.js";
import {
  CONTESTED_SCALE, TIE_COLOR, UNAVAILABLE_COLOR, UNAVAILABLE_DASH, segmentStyle,
} from "../dominance.js";

const LEGEND_ROW_CSS = 18;

export function dominanceMapSpec(opts) {
  const segments = opts.segments || [];
  const mode = opts.mode === "field" ? "field" : "selected";
  const colors = opts.colors || {};
  const map = opts.map || {};
  const xs = map.x || [];
  const ys = map.y || [];
  const ds = map.distance || [];

  const usable = xs.map((_, i) => i)
    .filter((i) => Number.isFinite(xs[i]) && Number.isFinite(ys[i]) && Number.isFinite(ds[i]));
  const bounds = boundsOf(usable, xs, ys);
  const legendRows = mode === "field" ? 2 : Math.ceil((opts.legend || []).length / 3) + 1;

  return {
    tooltip: opts.tooltip,
    onSelect: opts.onSelect,
    height(width) {
      // The circuit's own aspect ratio: a squashed track is a different track.
      const aspect = bounds ? clamp(bounds.h / bounds.w, 0.42, 1.25) : 0.62;
      const header = 54;
      const legend = legendRows * LEGEND_ROW_CSS + 14;
      return Math.round(header + legend + clamp(width * aspect * 0.82, 220, 520));
    },
    draw(g) {
      const t = g.t;
      const bare = g.exporting && g.brandStyle !== "quiet";
      const titleH = bare ? g.s(TYPE.title * 1.9) : 0;
      g.reserve({ top: 0, left: 0, right: 0, bottom: 0 });
      g.frame();

      let top = g.s(8);
      if (bare) {
        g.text(String(opts.title || "").toUpperCase(), g.s(12), top, {
          size: TYPE.title * 1.12, weight: 800, color: t.text, baseline: "top",
        });
        top += titleH;
      }
      if (opts.caption) {
        g.text(opts.caption, g.s(12), top, {
          size: TYPE.sub, color: t.text2, baseline: "top",
        });
        top += g.s(TYPE.sub) * 1.9;
      }

      const legendH = g.s(legendRows * LEGEND_ROW_CSS + 10);
      const plotTop = top + g.s(4);
      const plotBottom = g.height - legendH - g.s(6);
      if (!usable.length || !bounds || plotBottom - plotTop < g.s(60)) {
        g.text(opts.emptyText || "Sin datos de posición para dibujar el circuito",
          g.width / 2, (plotTop + plotBottom) / 2, { align: "center", color: t.text3 });
        drawLegend(g, g.height - legendH);
        return;
      }

      const pad = g.s(16);
      const scale = Math.min((g.width - pad * 2) / bounds.w,
        (plotBottom - plotTop - pad * 2) / bounds.h);
      const ox = (g.width - bounds.w * scale) / 2;
      const oy = plotTop + (plotBottom - plotTop - bounds.h * scale) / 2;
      const px = (v) => ox + (v - bounds.x0) * scale;
      const py = (v) => oy + (bounds.y1 - v) * scale;
      const width = clamp(g.s(7), g.s(4), Math.max(g.s(4), g.width / 46));

      // The whole lap first, so a gap in the partition would be visible as bare
      // grey rather than as nothing at all.
      g.path(usable.map((i) => [px(xs[i]), py(ys[i])]),
        { color: alpha("#ffffff", 0.07), width: width * 1.35 });

      for (const row of segments) {
        const style = segmentStyle(row, { mode, colors });
        const points = usable
          .filter((i) => ds[i] >= row.start && ds[i] <= row.end)
          .map((i) => [px(xs[i]), py(ys[i])]);
        if (points.length > 1) {
          g.path(points, {
            color: readable(style.color), width, dash: style.dash,
            alpha: style.status === "unavailable" ? 0.85 : 1,
          });
        } else if (points.length === 1) {
          g.marker("circle", points[0][0], points[0][1], width / 2,
            { fill: readable(style.color) });
        }
        if (points.length) {
          const middle = points[Math.floor(points.length / 2)];
          const reach = Math.max(g.s(14), width * 2);
          g.hitRect(row, middle[0] - reach, middle[1] - reach, reach * 2, reach * 2);
        }
      }

      // Where the lap starts, so the map can be read against the segment names.
      const first = usable[0];
      g.marker("circle", px(xs[first]), py(ys[first]), g.s(4.5),
        { fill: "#ffffff", stroke: "#0b0c0e", lineWidth: g.s(1.4) });
      g.text("meta", px(xs[first]) + g.s(8), py(ys[first]) - g.s(8), {
        size: TYPE.micro, weight: 700, color: t.text2,
      });

      drawLegend(g, g.height - legendH);
    },
  };

  function drawLegend(g, y) {
    const t = g.t;
    const left = g.s(12);
    const line = g.s(LEGEND_ROW_CSS);
    let cursor = y;

    if (mode === "field") {
      // A ramp, not a set of keys: the reader needs to know which end is which.
      const barW = Math.min(g.width - left * 2, g.s(260));
      const barH = g.s(8);
      const steps = 40;
      for (let i = 0; i < steps; i += 1) {
        const fraction = i / (steps - 1);
        const stop = CONTESTED_SCALE.find((s) => s.at >= fraction) || CONTESTED_SCALE[0];
        g.rect(left + (barW * i) / steps, cursor, barW / steps + 1, barH, {
          fill: readable(mixFor(fraction)),
        });
        void stop;
      }
      g.text("el líder se separa", left, cursor + barH + g.s(3), {
        size: TYPE.micro, color: t.text3, baseline: "top",
      });
      g.text("casi toda la parrilla empatada", left + barW, cursor + barH + g.s(3), {
        size: TYPE.micro, color: t.text3, baseline: "top", align: "right",
      });
      cursor += line;
      key(g, left, cursor + line * 0.4, UNAVAILABLE_COLOR, "sin datos suficientes",
        UNAVAILABLE_DASH);
      return;
    }

    let x = left;
    const entries = [...(opts.legend || []).map((item) => ({
      color: colors[item.driver] || TIE_COLOR,
      text: `${item.driver}${item.segments != null ? ` · ${item.segments}` : ""}`,
      dash: null,
    })), { color: TIE_COLOR, text: "empate técnico", dash: null },
    { color: UNAVAILABLE_COLOR, text: "sin datos", dash: UNAVAILABLE_DASH }];
    for (const entry of entries) {
      const w = g.measure([entry.text], TYPE.micro, 600) + g.s(26);
      if (x + w > g.width - left && x > left) {
        x = left;
        cursor += line;
      }
      key(g, x, cursor + line * 0.4, entry.color, entry.text, entry.dash);
      x += w;
    }
  }

  function key(g, x, y, color, text, dash) {
    g.line(x, y, x + g.s(16), y, { color: readable(color), width: g.s(4), dash });
    g.text(text, x + g.s(21), y, { size: TYPE.micro, weight: 600, color: g.t.text2 });
  }
}

function mixFor(fraction) {
  let lower = CONTESTED_SCALE[0];
  let upper = CONTESTED_SCALE[CONTESTED_SCALE.length - 1];
  for (let i = 0; i < CONTESTED_SCALE.length - 1; i += 1) {
    if (fraction >= CONTESTED_SCALE[i].at && fraction <= CONTESTED_SCALE[i + 1].at) {
      lower = CONTESTED_SCALE[i];
      upper = CONTESTED_SCALE[i + 1];
      break;
    }
  }
  const span = upper.at - lower.at;
  const t = span > 0 ? (fraction - lower.at) / span : 0;
  const parse = (hex) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
  const [r1, g1, b1] = parse(lower.color);
  const [r2, g2, b2] = parse(upper.color);
  const mix = (a, b) => Math.round(a + (b - a) * t);
  return `#${[mix(r1, r2), mix(g1, g2), mix(b1, b2)]
    .map((v) => v.toString(16).padStart(2, "0")).join("")}`;
}

function boundsOf(usable, xs, ys) {
  if (!usable.length) return null;
  let x0 = Infinity; let x1 = -Infinity; let y0 = Infinity; let y1 = -Infinity;
  for (const i of usable) {
    x0 = Math.min(x0, xs[i]); x1 = Math.max(x1, xs[i]);
    y0 = Math.min(y0, ys[i]); y1 = Math.max(y1, ys[i]);
  }
  const w = x1 - x0 || 1;
  const h = y1 - y0 || 1;
  return { x0, x1, y0, y1, w, h };
}

function clamp(value, low, high) {
  return Math.min(high, Math.max(low, value));
}
