/* ==========================================================================
   Section ranking — who is quickest through one piece of the circuit.
   --------------------------------------------------------------------------
   Vertical bars, fastest on the left, the time above each bar, the circuit in
   the corner with the section in red. One chart, so the PNG, the social card
   and the full-screen view are all the same picture drawn at another size.

   Three things are rules, not taste:

   * the bars start below the fastest time, not at zero, and the axis says so —
     a 7.2–7.9 s field drawn from zero is a wall of identical bars;
   * the grey band above the fastest bar is the measured resolution. A bar that
     ends inside it is indistinguishable from P1 with public telemetry, and the
     chart shows that instead of printing a winner by four thousandths;
   * a label is never cut. It stands upright if it fits its bar, turns on its
     side if its line height fits, and when neither does the whole chart lays
     out horizontally instead (sectionRanking.barLayout decides, and is tested).
   ========================================================================== */

import { scaleLinear, ticks, TYPE } from "./engine.js";
import { readable, alpha, glyphFor } from "../format.js";
import { barDomain, barLayout, inSection } from "../sectionRanking.js";

/* Vertical bars need at least this much width per driver, in CSS pixels, so
   that a label turned on its side still has its own column: one line of the
   label type (11.5 px × 1.25) plus 4 px of air is 18.4 px, so 19. Below it the
   chart goes horizontal. Shared by `height` and `draw` so the two can never
   disagree about which chart they are sizing. */
const MIN_SLOT_CSS = 19;
const AXIS_BAND_CSS = 70;

export function sectionBarsSpec(opts) {
  const rows = opts.rows || [];
  const count = rows.length;
  const resolution = Number.isFinite(opts.resolution) ? opts.resolution : 0.1;
  const fmt = opts.format || ((v) => v.toFixed(3));
  const axisLabel = opts.axisLabel || "Tiempo en el tramo (s)";
  const labels = rows.map((row) => row.label + (row.styleIndex ? ` ${glyphFor(row.styleIndex)}` : ""));

  const headerCss = (width) => Math.round(Math.min(Math.max(width * 0.24, 112), 190));
  const vertical = (widthCss) => count > 0 && (widthCss - AXIS_BAND_CSS) / count >= MIN_SLOT_CSS;

  return {
    tooltip: opts.tooltip,
    height(width) {
      const header = headerCss(width);
      if (!count) return header + 140;
      if (vertical(width)) return Math.round(header + Math.min(Math.max(width * 0.42, 280), 430));
      return Math.round(header + count * 24 + 64);
    },
    draw(g) {
      const widthCss = g.width / g.scale;
      // A bare PNG has nothing else in the file that names the section, so the
      // chart names it. On screen the card header does, and in a social card
      // the frame does: there, a second title would only repeat the first.
      const bare = g.exporting && g.brandStyle !== "quiet";
      const titleH = bare ? g.s(TYPE.title * 1.9) : 0;
      const headTop = g.s(10);
      const headH = g.s(headerCss(widthCss)) + titleH;

      if (!count) {
        g.reserve({ top: (headTop + headH) / g.scale + 8 });
        g.frame();
        drawHeader(g, headTop, headH, titleH);
        g.text(opts.emptyText || "Ningún piloto tiene este tramo medible",
          g.width / 2, (headTop + headH + g.height) / 2, { align: "center", color: g.t.text3 });
        return;
      }
      const [lo, hi] = barDomain(rows.map((row) => row.value), resolution);
      if (vertical(widthCss)) drawVertical(g, headTop, headH, titleH, lo, hi);
      else drawHorizontal(g, headTop, headH, titleH, lo, hi);
    },
  };

  /* ---- vertical: the layout the brief asks for ---------------------------- */
  function drawVertical(g, headTop, headH, titleH, lo, hi) {
    const t = g.t;
    const values = rows.map((row) => fmt(row.value));
    const valueWidth = g.measure(values, TYPE.label, 700, true);
    const labelWidth = g.measure(labels, TYPE.label, 700, true);
    const lineHeight = g.s(TYPE.label) * 1.25;
    const tickFmt = tickFormat(lo, hi);
    const yTicks = ticks(lo, hi, 5).map(tickFmt);

    // First pass fixes the plot's WIDTH, which is all the label decision needs;
    // the second reserves the bands that decision asks for above and below.
    let p = g.reserve({ yTicks, yTitle: axisLabel, top: (headTop + headH) / g.scale + 8, right: 10 });
    const layout = barLayout({
      plotWidth: p.w, count, valueWidth, labelWidth, lineHeight, gap: g.s(4),
    });
    p = g.reserve({
      yTicks, yTitle: axisLabel, right: 10,
      top: (headTop + headH + layout.valueBand) / g.scale + 4,
      bottom: layout.labelBand / g.scale + 2,
    });
    g.frame();
    drawHeader(g, headTop, headH, titleH);

    const y = scaleLinear([lo, hi], [p.y1, p.y0]);
    g.axisY(y, { format: tickFmt, title: axisLabel,
      values: ticks(lo, hi, Math.max(3, Math.round(p.h / 64))) });
    resolutionBand(g, (v) => y(v), rows[0].value, hi, (a, b) => ({
      x: p.x0, y: Math.min(a, b), w: p.w, h: Math.abs(a - b),
    }), { x1: p.x0, x2: p.x1, horizontal: true });

    rows.forEach((row, index) => {
      const cx = p.x0 + layout.slot * (index + 0.5);
      const top = y(row.value);
      const w = layout.barWidth;
      const color = readable(row.color);
      const active = g.active && g.active.id === row.id;
      g.rect(cx - w / 2, top, w, p.y1 - top, {
        fill: alpha(color, active ? 0.98 : index === 0 ? 0.94 : 0.76),
        stroke: alpha("#ffffff", active ? 0.55 : 0.14),
        radius: Math.min(g.s(3), w / 4),
      });
      g.hitRect(row, cx - layout.slot / 2, p.y0 - layout.valueBand, layout.slot,
        p.h + layout.valueBand + layout.labelBand);

      const valueStyle = {
        size: TYPE.label, weight: index === 0 ? 800 : 650, mono: true,
        color: index === 0 ? t.text : t.text2,
      };
      if (layout.rotateValues) {
        rotated(g, values[index], cx, top - g.s(5), { ...valueStyle, align: "left" });
      } else {
        g.text(values[index], cx, top - g.s(5), { ...valueStyle, align: "center", baseline: "bottom" });
      }
      const labelStyle = { size: TYPE.label, weight: 700, mono: true, color: t.text };
      if (layout.rotateLabels) {
        rotated(g, labels[index], cx, p.y1 + g.s(6), { ...labelStyle, align: "right" });
      } else {
        g.text(labels[index], cx, p.y1 + g.s(6), { ...labelStyle, align: "center", baseline: "top" });
      }
    });
  }

  /* ---- horizontal: a phone, or a field too big for the width ---------------- */
  function drawHorizontal(g, headTop, headH, titleH, lo, hi) {
    const t = g.t;
    const values = rows.map((row) => fmt(row.value));
    const tickFmt = tickFormat(lo, hi);
    const p = g.reserve({
      left: 10, gutterText: labels, gutterSize: TYPE.label,
      valueText: values, right: 10,
      top: (headTop + headH) / g.scale + 8,
      xTicks: [tickFmt(hi)], xTitle: axisLabel,
    });
    g.frame();
    drawHeader(g, headTop, headH, titleH);

    const x = scaleLinear([lo, hi], [p.x0, p.x1]);
    g.axisX(x, { format: tickFmt, title: axisLabel,
      values: ticks(lo, hi, Math.max(3, Math.round(p.w / 90))) });
    resolutionBand(g, (v) => x(v), rows[0].value, hi, (a, b) => ({
      x: Math.min(a, b), y: p.y0, w: Math.abs(a - b), h: p.h,
    }), { y1: p.y0, y2: p.y1, horizontal: false });

    const rowH = p.h / count;
    const barH = Math.max(g.s(4), Math.min(rowH - g.s(6), g.s(22)));
    rows.forEach((row, index) => {
      const cy = p.y0 + rowH * (index + 0.5);
      const color = readable(row.color);
      const active = g.active && g.active.id === row.id;
      g.rect(p.x0, cy - barH / 2, Math.max(2, x(row.value) - p.x0), barH, {
        fill: alpha(color, active ? 0.98 : index === 0 ? 0.94 : 0.76),
        stroke: alpha("#ffffff", active ? 0.55 : 0.14), radius: 2,
      });
      g.hitRect(row, 0, cy - rowH / 2, g.width, rowH);
      g.text(labels[index], p.x0 - g.margin.left + g.s(12), cy, {
        size: TYPE.label, weight: 700, mono: true, color: t.text,
      });
      g.text(values[index], p.x1 + g.margin.right - g.s(10), cy, {
        size: TYPE.label, weight: index === 0 ? 800 : 650, mono: true,
        color: index === 0 ? t.text : t.text2, align: "right",
      });
    });
  }

  /* ---- the band nobody is allowed to be ranked inside ----------------------- */
  function resolutionBand(g, scale, best, hi, box, edge) {
    const top = Math.min(best + resolution, hi);
    const r = box(scale(best), scale(top));
    g.rect(r.x, r.y, r.w, r.h, { fill: "rgba(255,255,255,0.055)" });
    if (edge.horizontal) {
      g.line(edge.x1, scale(top), edge.x2, scale(top), { color: g.t.gridStrong, dash: [4, 4] });
    } else {
      g.line(scale(top), edge.y1, scale(top), edge.y2, { color: g.t.gridStrong, dash: [4, 4] });
    }
  }

  /* ---- header: the circuit, and who was quickest ---------------------------- */
  function drawHeader(g, top, height, titleH) {
    const t = g.t;
    const left = g.s(12);
    let y = top;
    if (titleH) {
      g.text(String(opts.title || "").toUpperCase(), left, y, {
        size: TYPE.title * 1.12, weight: 800, color: t.text, baseline: "top",
      });
      y += titleH;
    }
    const mapH = height - titleH - g.s(6);
    const mapW = Math.min(g.width * 0.42, mapH * 1.7);
    miniMap(g, left, y, mapW, mapH);

    const x = left + mapW + g.s(16);
    const room = g.width - x - g.s(12);
    if (room < g.s(80)) return;
    const fastest = rows[0];
    let line = y + g.s(4);
    g.text("MÁS RÁPIDO", x, line, { size: TYPE.micro, weight: 700, color: t.text3, baseline: "top" });
    line += g.s(TYPE.micro) * 1.6;
    if (fastest) {
      // Stepped down until the name and the time fit the room beside the map.
      let size = TYPE.title * 1.45;
      const code = `${fastest.label} `;
      const time = `${fmt(fastest.value)} s`;
      while (size > TYPE.label
        && g.measure([code], size, 800, true) + g.measure([time], size, 700, true) > room) {
        size -= 0.5;
      }
      const codeW = g.text(code, x, line, {
        size, weight: 800, mono: true, color: readable(fastest.color), baseline: "top",
      });
      g.text(time, x + codeW, line, { size, weight: 700, mono: true, color: t.text, baseline: "top" });
      line += g.s(size) * 1.35;
    }
    // The number this KIND of segment is really about, next to the winner:
    // Vmax on a straight, the minimum in a corner, nothing on a mixed section.
    // It is the fastest car's figure, and it says so when the highest in the
    // field belongs to somebody else — quickest through a straight and highest
    // top speed are not the same thing, and the chart must not blur them.
    const hl = opts.highlight;
    if (hl && room >= g.s(120)) {
      const size = TYPE.title * 0.95;
      let cx = x;
      cx += g.text(`${hl.label} `, cx, line + g.s(size) * 0.26, {
        size: TYPE.micro, weight: 700, color: t.text3, baseline: "top",
      });
      cx += g.text(String(hl.value), cx, line, {
        size, weight: 800, mono: true, color: t.text, baseline: "top",
      });
      cx += g.text(` ${hl.unit}`, cx, line + g.s(size) * 0.34, {
        size: TYPE.sub, weight: 600, color: t.text2, baseline: "top",
      });
      if (hl.bestDriver) {
        g.text(`  máx ${hl.bestDriver} ${hl.bestValue}`, cx, line + g.s(size) * 0.34, {
          size: TYPE.sub, color: t.text3, baseline: "top",
        });
      }
      line += g.s(size) * 1.3;
    }
    for (const text of [opts.caption, opts.bandNote].filter(Boolean)) {
      for (const piece of wrapLines(g, text, TYPE.sub, 500, room, 2)) {
        if (line + g.s(TYPE.sub) > top + height) return;
        g.text(piece, x, line, { size: TYPE.sub, color: t.text2, baseline: "top" });
        line += g.s(TYPE.sub) * 1.4;
      }
    }
  }

  /* The whole lap in grey, the section in red. The aspect ratio is the
     circuit's own: a squashed track is a different track. */
  function miniMap(g, x, y, w, h) {
    const t = g.t;
    g.rect(x, y, w, h, { fill: "rgba(255,255,255,0.025)", stroke: t.border, radius: g.s(6) });
    const map = opts.map;
    const xs = map?.x || [];
    const ys = map?.y || [];
    const ds = map?.distance || [];
    const usable = xs.map((_, i) => i).filter((i) => Number.isFinite(xs[i]) && Number.isFinite(ys[i]));
    if (usable.length < 3) {
      g.text("Sin datos de posición", x + w / 2, y + h / 2, {
        size: TYPE.sub, color: t.text3, align: "center",
      });
      return;
    }
    let x0 = Infinity; let x1 = -Infinity; let y0 = Infinity; let y1 = -Infinity;
    for (const i of usable) {
      x0 = Math.min(x0, xs[i]); x1 = Math.max(x1, xs[i]);
      y0 = Math.min(y0, ys[i]); y1 = Math.max(y1, ys[i]);
    }
    const pad = g.s(10);
    const scale = Math.min((w - pad * 2) / (x1 - x0 || 1), (h - pad * 2) / (y1 - y0 || 1));
    const ox = x + (w - (x1 - x0) * scale) / 2;
    const oy = y + (h - (y1 - y0) * scale) / 2;
    const px = (v) => ox + (v - x0) * scale;
    const py = (v) => oy + (y1 - v) * scale;

    g.path(usable.map((i) => [px(xs[i]), py(ys[i])]), {
      color: "#454b55", width: Math.max(g.s(1.6), Math.min(g.s(3), w / 90)),
    });
    // The section as runs of consecutive points inside it — the same test the
    // tests pin, on the same metres the title quotes.
    const runs = [];
    let run = [];
    for (const i of usable) {
      if (inSection(ds[i], opts.section)) run.push([px(xs[i]), py(ys[i])]);
      else if (run.length) { runs.push(run); run = []; }
    }
    if (run.length) runs.push(run);
    const width = Math.max(g.s(3.4), Math.min(g.s(6), w / 45));
    for (const piece of runs) {
      if (piece.length > 1) g.path(piece, { color: t.red, width });
      else g.marker("circle", piece[0][0], piece[0][1], width / 2, { fill: t.red });
    }
    if (runs.length) {
      const first = runs[0][0];
      const lastRun = runs[runs.length - 1];
      const last = lastRun[lastRun.length - 1];
      for (const [mx, my] of [first, last]) {
        g.marker("circle", mx, my, g.s(2.6), { fill: "#ffffff", stroke: "#0b0c0e", lineWidth: g.s(1) });
      }
    }
    // Only the corners inside the section are named: on a map this size, all
    // of them would be noise on top of the one thing the map is there to show.
    for (const corner of opts.corners || []) {
      if (!inSection(corner.distance, opts.section)) continue;
      if (!Number.isFinite(corner.x) || !Number.isFinite(corner.y)) continue;
      g.text(String(corner.label), px(corner.x) + g.s(6), py(corner.y) - g.s(6), {
        size: TYPE.micro, weight: 700, mono: true, color: t.text,
      });
    }
  }
}

function tickFormat(lo, hi) {
  const digits = hi - lo < 0.6 ? 2 : 1;
  return (value) => value.toFixed(digits);
}

function rotated(g, text, x, y, style) {
  const ctx = g.ctx;
  ctx.save();
  ctx.translate(x, y);
  ctx.rotate(-Math.PI / 2);
  g.text(text, 0, 0, { ...style, baseline: "middle" });
  ctx.restore();
}

/** Word-wrap for canvas text; a line is never squeezed to fit. */
function wrapLines(g, text, size, weight, maxWidth, maxLines) {
  const words = String(text).split(/\s+/).filter(Boolean);
  const lines = [];
  let current = "";
  for (const word of words) {
    const candidate = current ? `${current} ${word}` : word;
    if (current && g.measure([candidate], size, weight) > maxWidth) {
      lines.push(current);
      current = word;
    } else {
      current = candidate;
    }
  }
  if (current) lines.push(current);
  return lines.slice(0, Math.max(1, maxLines + 1));
}
