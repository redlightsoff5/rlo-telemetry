/* ==========================================================================
   Export — PNG, CSV and social compositions.
   --------------------------------------------------------------------------
   A social card is not a screenshot: the chart is re-rendered at the target
   size through the same draw function, so text stays sharp and the layout
   adapts. No UI controls ever appear in an export, and the only branding is
   RLO's own.
   ========================================================================== */

import { theme } from "../charts/engine.js";

export const SOCIAL_FORMATS = {
  "16:9": { w: 1920, h: 1080, label: "16:9 · 1920×1080", scale: 1.7 },
  "4:5": { w: 1080, h: 1350, label: "4:5 · 1080×1350", scale: 1.45 },
  "1:1": { w: 1080, h: 1080, label: "1:1 · 1080×1080", scale: 1.45 },
};

export function download(filename, blobOrUrl) {
  const url = typeof blobOrUrl === "string" ? blobOrUrl : URL.createObjectURL(blobOrUrl);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.append(a);
  a.click();
  a.remove();
  if (typeof blobOrUrl !== "string") setTimeout(() => URL.revokeObjectURL(url), 4000);
}

export function downloadCanvas(canvas, filename) {
  canvas.toBlob((blob) => blob && download(filename, blob), "image/png");
}

export function downloadCSV(rows, filename) {
  const text = typeof rows === "string" ? rows : toCSV(rows);
  download(filename, new Blob(["﻿" + text], { type: "text/csv;charset=utf-8" }));
}

/** rows: array of objects (first row's keys become the header) or array of arrays. */
export function toCSV(rows) {
  if (!rows || !rows.length) return "";
  const cell = (v) => {
    if (v == null) return "";
    const s = String(v);
    return /[",\n;]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  if (Array.isArray(rows[0])) return rows.map((r) => r.map(cell).join(",")).join("\n");
  const keys = [...new Set(rows.flatMap((r) => Object.keys(r)))];
  return [keys.join(","), ...rows.map((r) => keys.map((k) => cell(r[k])).join(","))].join("\n");
}

/* ---------------- Social composition ---------------- */
function roundRect(ctx, x, y, w, h, r) {
  ctx.beginPath();
  if (ctx.roundRect) ctx.roundRect(x, y, w, h, r);
  else ctx.rect(x, y, w, h);
}

/**
 * Compose a share image around a chart.
 * @param {Chart} chart   engine chart instance
 * @param {object} opts   { format, title, subtitle, event, session, note }
 */
export function composeSocial(chart, opts) {
  const fmt = SOCIAL_FORMATS[opts.format] || SOCIAL_FORMATS["4:5"];
  const t = theme();
  const canvas = document.createElement("canvas");
  canvas.width = fmt.w;
  canvas.height = fmt.h;
  const ctx = canvas.getContext("2d");

  const W = fmt.w;
  const H = fmt.h;
  const pad = Math.round(W * 0.055);
  const wide = fmt.w / fmt.h > 1.3;

  // Background: flat, with a single quiet vertical gradient so the card has
  // depth without competing with the data.
  const bg = ctx.createLinearGradient(0, 0, 0, H);
  bg.addColorStop(0, "#101317");
  bg.addColorStop(1, "#0a0b0d");
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, W, H);

  // Brand rail
  ctx.fillStyle = t.red;
  ctx.fillRect(0, 0, W, Math.round(H * 0.006));

  let y = pad;

  // Wordmark
  const brandSize = Math.round(W * (wide ? 0.019 : 0.028));
  ctx.textBaseline = "top";
  ctx.textAlign = "left";
  ctx.font = `800 ${brandSize}px ${t.font}`;
  ctx.fillStyle = t.text;
  ctx.fillText("RLO", pad, y);
  const rloW = ctx.measureText("RLO").width;
  ctx.fillStyle = t.red;
  ctx.fillText("·TELEMETRY", pad + rloW, y);

  // Event / session, right aligned on wide cards, under the wordmark otherwise
  const metaSize = Math.round(W * (wide ? 0.013 : 0.019));
  const metaText = [opts.event, opts.session].filter(Boolean).join("  ·  ").toUpperCase();
  ctx.font = `600 ${metaSize}px ${t.font}`;
  ctx.fillStyle = t.text2;
  if (wide) {
    ctx.textAlign = "right";
    ctx.fillText(metaText, W - pad, y + (brandSize - metaSize) * 0.55);
    ctx.textAlign = "left";
    y += brandSize + Math.round(H * 0.028);
  } else {
    y += brandSize + Math.round(H * 0.014);
    ctx.fillText(metaText, pad, y);
    y += metaSize + Math.round(H * 0.026);
  }

  // Title
  const titleSize = Math.round(W * (wide ? 0.033 : 0.048));
  ctx.font = `700 ${titleSize}px ${t.font}`;
  ctx.fillStyle = t.text;
  const titleLines = wrap(ctx, opts.title || "", W - pad * 2, 2);
  for (const line of titleLines) {
    ctx.fillText(line, pad, y);
    y += Math.round(titleSize * 1.16);
  }

  // Subtitle
  if (opts.subtitle) {
    const subSize = Math.round(W * (wide ? 0.0145 : 0.021));
    ctx.font = `500 ${subSize}px ${t.font}`;
    ctx.fillStyle = t.text3;
    y += Math.round(H * 0.006);
    for (const line of wrap(ctx, opts.subtitle, W - pad * 2, 2)) {
      ctx.fillText(line, pad, y);
      y += Math.round(subSize * 1.35);
    }
  }

  y += Math.round(H * 0.022);

  // Footer reserve
  const footerH = Math.round(H * (wide ? 0.075 : 0.062));
  const plotX = pad;
  const plotY = y;
  const plotW = W - pad * 2;
  const plotH = H - footerH - pad - plotY;

  // Chart panel
  ctx.save();
  ctx.fillStyle = "#14171c";
  roundRect(ctx, plotX, plotY, plotW, plotH, Math.round(W * 0.012));
  ctx.fill();
  ctx.strokeStyle = "#252a32";
  ctx.lineWidth = 2;
  ctx.stroke();
  ctx.restore();

  // The chart itself, redrawn at this size.
  const inset = Math.round(W * 0.012);
  const chartCanvas = chart.render(plotW - inset * 2, plotH - inset * 2, {
    scale: fmt.scale,
    background: "#14171c",
    noBrand: true,
  });
  ctx.save();
  roundRect(ctx, plotX + inset, plotY + inset, plotW - inset * 2, plotH - inset * 2, Math.round(W * 0.008));
  ctx.clip();
  ctx.drawImage(chartCanvas, plotX + inset, plotY + inset);
  ctx.restore();

  // Footer: source line only. No third-party marks, ever.
  const footSize = Math.round(W * (wide ? 0.0125 : 0.0175));
  ctx.font = `500 ${footSize}px ${t.font}`;
  ctx.fillStyle = t.text3;
  ctx.textBaseline = "middle";
  ctx.textAlign = "left";
  const footY = H - footerH / 2 - Math.round(pad * 0.15);
  ctx.fillText(opts.note || "Datos: FastF1 · timing oficial de F1", pad, footY);
  ctx.textAlign = "right";
  ctx.fillStyle = t.text2;
  ctx.fillText("@redlightsoff5", W - pad, footY);

  return canvas;
}

function wrap(ctx, text, maxWidth, maxLines = 3) {
  const words = String(text).split(/\s+/);
  const lines = [];
  let line = "";
  for (const word of words) {
    const candidate = line ? `${line} ${word}` : word;
    if (ctx.measureText(candidate).width > maxWidth && line) {
      lines.push(line);
      line = word;
      if (lines.length === maxLines) break;
    } else {
      line = candidate;
    }
  }
  if (lines.length < maxLines && line) lines.push(line);
  return lines;
}
