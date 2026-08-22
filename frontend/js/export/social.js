/* ==========================================================================
   Export — PNG, CSV and social compositions.
   --------------------------------------------------------------------------
   An export is never a screenshot. Charts are re-drawn through the same draw
   function at the target size, and tables are re-drawn through a renderer that
   exists only for export — so type stays sharp, margins adapt to the aspect
   ratio, and nothing from the UI (buttons, filters, the Método button) can
   leak into an image.

   One frame is shared by every format: brand rail, wordmark, event · session,
   title, subtitle, the content plate, and a footer that always names the data
   source. Charts and tables differ only in what fills the plate.
   ========================================================================== */

import { theme, exportPixelRatio, WATERMARK_HANDLE } from "../charts/engine.js";

export const SOCIAL_FORMATS = {
  "16:9": { w: 1920, h: 1080, label: "16:9 · 1920×1080", scale: 1.7 },
  "4:5": { w: 1080, h: 1350, label: "Instagram 4:5 · 1080×1350", scale: 1.45 },
  "1:1": { w: 1080, h: 1080, label: "Square 1:1 · 1080×1080", scale: 1.45 },
};

export const DATA_SOURCE = "Datos: FastF1 · timing oficial de F1";
export const HANDLE = WATERMARK_HANDLE;

/* ---------------- Download plumbing ---------------- */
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

/** A carousel: several images that belong together, saved one after another.
 *  Browsers throttle back-to-back downloads, so they are staggered. */
export function downloadCanvases(items, baseName) {
  items.forEach((item, index) => {
    const suffix = items.length > 1 ? `-${index + 1}de${items.length}` : "";
    setTimeout(() => downloadCanvas(item.canvas, `${baseName}${suffix}.png`), index * 350);
  });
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

/* ---------------- Shared frame ---------------- */
function roundRect(ctx, x, y, w, h, r) {
  ctx.beginPath();
  if (ctx.roundRect) ctx.roundRect(x, y, w, h, r);
  else ctx.rect(x, y, w, h);
}

export function wrap(ctx, text, maxWidth, maxLines = 3) {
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

/**
 * Draw the branded frame of an export and return the rectangle left for the
 * content. Everything outside that rectangle — brand, event, title, subtitle,
 * source, handle, page indicator — is drawn here and nowhere else, so every
 * export in the app carries exactly the same furniture.
 *
 * @returns {{ctx, plate:{x,y,w,h}, t, W, H, wide}}
 */
export function brandFrame(canvas, opts) {
  const { W, H } = { W: canvas.width / (opts.pixelRatio || 1), H: canvas.height / (opts.pixelRatio || 1) };
  const ctx = canvas.getContext("2d");
  const pr = opts.pixelRatio || 1;
  ctx.setTransform(pr, 0, 0, pr, 0, 0);
  const t = theme();
  const pad = Math.round(W * 0.055);
  const wide = W / H > 1.3;

  const bg = ctx.createLinearGradient(0, 0, 0, H);
  bg.addColorStop(0, "#101317");
  bg.addColorStop(1, "#0a0b0d");
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, W, H);

  ctx.fillStyle = t.red;
  ctx.fillRect(0, 0, W, Math.max(3, Math.round(H * 0.006)));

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

  // Event · session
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
  const titleSize = Math.round(W * (wide ? 0.033 : 0.046));
  ctx.font = `700 ${titleSize}px ${t.font}`;
  ctx.fillStyle = t.text;
  const titleText = opts.pages > 1 ? `${opts.title} · ${opts.page}/${opts.pages}` : opts.title;
  for (const line of wrap(ctx, titleText || "", W - pad * 2, 2)) {
    ctx.fillText(line, pad, y);
    y += Math.round(titleSize * 1.16);
  }

  // Subtitle
  if (opts.subtitle) {
    const subSize = Math.round(W * (wide ? 0.0145 : 0.021));
    ctx.font = `500 ${subSize}px ${t.font}`;
    ctx.fillStyle = t.text2;
    y += Math.round(H * 0.006);
    for (const line of wrap(ctx, opts.subtitle, W - pad * 2, 2)) {
      ctx.fillText(line, pad, y);
      y += Math.round(subSize * 1.35);
    }
  }

  y += Math.round(H * 0.022);

  const footerH = Math.round(H * (wide ? 0.075 : 0.062));
  // The plate is normally everything between the title and the footer. A
  // caller that knows its content is short can cap it: two rows of table
  // floating in the middle of 900px of panel is worse than a small panel.
  const available = H - footerH - pad - y;
  const plate = {
    x: pad, y, w: W - pad * 2,
    h: opts.contentHeight ? Math.min(available, opts.contentHeight) : available,
  };

  // Content plate
  ctx.save();
  ctx.fillStyle = "#14171c";
  roundRect(ctx, plate.x, plate.y, plate.w, plate.h, Math.round(W * 0.012));
  ctx.fill();
  ctx.strokeStyle = "#252a32";
  ctx.lineWidth = 2;
  ctx.stroke();
  ctx.restore();

  // Footer: the data source always, the handle always, nothing else.
  const footSize = Math.round(W * (wide ? 0.0125 : 0.0175));
  ctx.font = `500 ${footSize}px ${t.font}`;
  ctx.fillStyle = t.text2;
  ctx.textBaseline = "middle";
  ctx.textAlign = "left";
  const footY = H - footerH / 2 - Math.round(pad * 0.15);
  ctx.fillText(opts.note || DATA_SOURCE, pad, footY);
  // The handle is the identifier the image travels under, so it is the
  // brightest thing in the footer.
  ctx.textAlign = "right";
  ctx.font = `700 ${footSize}px ${t.font}`;
  ctx.fillStyle = t.text;
  ctx.fillText(HANDLE, W - pad, footY);

  return { ctx, plate, t, W, H, wide, pad };
}

export function createExportCanvas(w, h, pixelRatio = 1) {
  const canvas = document.createElement("canvas");
  canvas.width = Math.round(w * pixelRatio);
  canvas.height = Math.round(h * pixelRatio);
  return canvas;
}

/**
 * Compose a share image around a chart. The chart is re-rendered at the plate's
 * size with a larger type scale, so margins, axis labels and legends lay
 * themselves out for the export rather than being magnified from the screen.
 *
 * @param {Chart} chart   engine chart instance
 * @param {object} opts   { format, title, subtitle, event, session, note }
 */
export function composeSocial(chart, opts) {
  const fmt = SOCIAL_FORMATS[opts.format] || SOCIAL_FORMATS["4:5"];
  const pr = 1;                       // the format's own pixels ARE the export
  const canvas = createExportCanvas(fmt.w, fmt.h, pr);
  const frame = brandFrame(canvas, { ...opts, pixelRatio: pr });
  const { ctx, plate, W } = frame;

  const inset = Math.round(W * 0.012);
  // "quiet", not unsigned. The frame's footer carries the handle bottom-right,
  // so the chart signs itself bottom-LEFT and without the product name: both
  // marks are present, neither lands on top of the other, and a plate cropped
  // out of its frame still travels with the handle on it.
  const chartCanvas = chart.render(plate.w - inset * 2, plate.h - inset * 2, {
    scale: fmt.scale,
    background: "#14171c",
    brandStyle: "quiet",
  });
  ctx.save();
  roundRect(ctx, plate.x + inset, plate.y + inset, plate.w - inset * 2, plate.h - inset * 2, Math.round(W * 0.008));
  ctx.clip();
  ctx.drawImage(chartCanvas, plate.x + inset, plate.y + inset);
  ctx.restore();

  return canvas;
}

/**
 * Two charts in one frame: a wide primary on the left, a companion on the
 * right. This is what the telemetry comparison and the lift & coast map are
 * FOR as a shared image — the traces answer "what happened" and the circuit
 * answers "where", and neither is worth much alone.
 *
 * On the tall formats the two stack instead of sitting side by side, because a
 * circuit squeezed into a third of 1080 px is a smudge.
 *
 * @param {Chart} main       the chart that gets the space
 * @param {Chart} companion  the one that gets the corner
 */
export function composeSplit(main, companion, opts) {
  const fmt = SOCIAL_FORMATS[opts.format] || SOCIAL_FORMATS["16:9"];
  const pr = 1;
  const canvas = createExportCanvas(fmt.w, fmt.h, pr);
  const frame = brandFrame(canvas, { ...opts, pixelRatio: pr });
  const { ctx, plate, W } = frame;

  const inset = Math.round(W * 0.012);
  const gap = Math.round(W * 0.012);
  const wide = fmt.w / fmt.h > 1.3;
  const inner = {
    x: plate.x + inset, y: plate.y + inset,
    w: plate.w - inset * 2, h: plate.h - inset * 2,
  };

  const boxes = wide
    ? [
      { x: inner.x, y: inner.y, w: Math.round(inner.w * 0.63) - gap, h: inner.h },
      { x: inner.x + Math.round(inner.w * 0.63), y: inner.y, w: inner.w - Math.round(inner.w * 0.63), h: inner.h },
    ]
    : [
      { x: inner.x, y: inner.y, w: inner.w, h: Math.round(inner.h * 0.62) - gap },
      { x: inner.x, y: inner.y + Math.round(inner.h * 0.62), w: inner.w, h: inner.h - Math.round(inner.h * 0.62) },
    ];

  [[main, boxes[0]], [companion, boxes[1]]].forEach(([chart, box]) => {
    if (!chart) return;
    const rendered = chart.render(box.w, box.h, {
      scale: fmt.scale, background: "#14171c", brandStyle: "quiet",
    });
    ctx.save();
    roundRect(ctx, box.x, box.y, box.w, box.h, Math.round(W * 0.008));
    ctx.clip();
    ctx.drawImage(rendered, box.x, box.y);
    ctx.restore();
  });

  return canvas;
}

/** A plain high-resolution PNG of a chart, no social furniture. */
export function chartPNG(chart) {
  return chart.toPNG(exportPixelRatio());
}
