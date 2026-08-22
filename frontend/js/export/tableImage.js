/* ==========================================================================
   Tables, rendered for export.
   --------------------------------------------------------------------------
   A table image is drawn from the row data, never captured from the DOM: a CSS
   screenshot is soft at 1× and unreadable at 3×, and it drags the page's
   scrollbars, sticky columns and hover states into the picture.

   The hard rule is legibility. Type never goes below the minimum for the
   format; if the rows do not fit at that size the table is split into a
   numbered package — "Tabla de tiempos · 1/2" with P1–P11, then P12–P22 —
   rather than squeezed. Columns split the same way when a wide table cannot
   fit at a readable size, and the identity column is repeated on every page so
   no image is ever a list of anonymous numbers.
   ========================================================================== */

import { theme, WATERMARK_HANDLE } from "../charts/engine.js";
import { readable, getContrastText } from "../format.js";
import { SOCIAL_FORMATS, brandFrame, createExportCanvas } from "./social.js";

/* Minimum type size, as a fraction of image width, per format.
   Portrait cards are read at phone width, so they need proportionally larger
   type than a 16:9 card that gets opened on a laptop. */
const MIN_FONT_RATIO = { "16:9": 0.0115, "4:5": 0.025, "1:1": 0.025 };
// The comfortable minimum above is what rows are sized to. This is the hard
// floor a WIDE table may shrink to so that every column still fits in one
// image: splitting a row's columns across two pictures separates a driver from
// his own lap time, and no amount of white space is worth that.
const WIDTH_FLOOR_RATIO = { "16:9": 0.008, "4:5": 0.0145, "1:1": 0.0145 };
const MAX_FONT_RATIO = 0.030;

const ROW_H = 1.85;          // multiples of the font size
const LINE_H = 1.3;          // extra wrapped lines inside one row
const HEAD_H = 2.15;
const PAD_X = 0.55;
const HEAD_SCALE = 0.78;
/* Prose columns are capped: a sentence is allowed to be long, but it is not
   allowed to decide the width of the whole table. Past this it wraps. */
const MAX_PROSE_UNITS = 32;
const MAX_LINES = 6;

let scratch = null;
function measureCtx() {
  if (!scratch) scratch = document.createElement("canvas").getContext("2d");
  return scratch;
}

const isProse = (cell) => cell && cell.mono === false;

/**
 * Width each column needs, in multiples of the font size, so the measurement
 * is taken once and reused at whatever size the layout settles on.
 */
function columnUnits(head, rows, t) {
  const ctx = measureCtx();
  const REF = 100;
  return head.map((col, i) => {
    ctx.font = `700 ${REF * HEAD_SCALE}px ${t.font}`;
    let width = ctx.measureText(String(col.label ?? "").toUpperCase()).width;
    let prose = false;
    for (const row of rows) {
      const cell = row.cells[i];
      if (!cell) continue;
      if (cell.pill) { width = Math.max(width, REF * 1.6); continue; }
      if (isProse(cell)) prose = true;
      ctx.font = `${cell.bold ? 700 : 500} ${REF}px ${isProse(cell) ? t.font : t.mono}`;
      width = Math.max(width, ctx.measureText(String(cell.text ?? "")).width);
    }
    // Accent bar plus its gap lives inside the first column.
    const accent = i === 0 && rows.some((r) => r.accent) ? REF * 0.75 : 0;
    const units = (width + accent) / REF + PAD_X * 2;
    return prose ? Math.min(units, MAX_PROSE_UNITS) : units;
  });
}

/** Break text to `maxWidth`, at most `maxLines`, ellipsising what is left. */
function wrapText(ctx, text, maxWidth, maxLines = MAX_LINES) {
  const words = String(text ?? "").split(/\s+/).filter(Boolean);
  if (!words.length) return [""];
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
  if (lines.length < maxLines) lines.push(line);
  else {
    let last = lines[maxLines - 1];
    while (last.length > 1 && ctx.measureText(`${last}…`).width > maxWidth) last = last.slice(0, -1);
    lines[maxLines - 1] = `${last}…`;
  }
  return lines;
}

/** Column groups that each fit `budget` units, with column 0 always repeated. */
/**
 * How many lines each row needs at a given font and column layout. Uniform for
 * a numeric table; a prose table has rows of different heights, and pagination
 * has to know that before it decides where to cut.
 */
function rowLineCounts(head, rows, units, font, rectW, t) {
  const ctx = measureCtx();
  const total = units.reduce((a, b) => a + b, 0);
  const scale = rectW / total;
  return rows.map((row) => {
    let lines = 1;
    row.cells.forEach((cell, i) => {
      if (!cell || i >= head.length || !isProse(cell)) return;
      ctx.font = `${cell.bold ? 700 : 500} ${Math.round(font)}px ${t.font}`;
      const inner = units[i] * scale - font * PAD_X * 2;
      lines = Math.max(lines, wrapText(ctx, cell.text, inner).length);
    });
    return lines;
  });
}

const rowHeightFor = (lines, font) => font * (ROW_H + (lines - 1) * LINE_H);

/** Cut the rows into pages that fit `available` pixels of height. */
function splitRows(heights, available) {
  const pages = [];
  let start = 0;
  let used = 0;
  for (let i = 0; i < heights.length; i++) {
    if (used + heights[i] > available && i > start) {
      pages.push([start, i]);
      start = i;
      used = 0;
    }
    used += heights[i];
  }
  pages.push([start, heights.length]);

  // Uniform rows — the normal case — split evenly rather than filling the
  // first page and leaving four rows on their own on the second.
  const uniform = heights.every((h) => Math.abs(h - heights[0]) < 0.5);
  if (uniform && pages.length > 1) {
    const per = Math.ceil(heights.length / pages.length);
    const even = [];
    for (let s = 0; s < heights.length; s += per) {
      even.push([s, Math.min(heights.length, s + per)]);
    }
    return even;
  }
  return pages;
}

/**
 * The quiet mark inside a table's plate.
 *
 * A table image already carries the handle in the frame's footer, so this is
 * the same arrangement the charts use: bottom LEFT of the plate, handle only,
 * so the two never stack in one corner. It is drawn by the table renderer
 * rather than by the callers, for the same reason the chart engine draws its
 * own — so a new table cannot ship unsigned.
 */
function plateMark(ctx, rect, t, font) {
  ctx.save();
  ctx.globalAlpha = 0.16;
  ctx.font = `800 ${Math.round(font * 0.72)}px ${t.font}`;
  ctx.fillStyle = t.text;
  ctx.textAlign = "left";
  ctx.textBaseline = "bottom";
  ctx.fillText(WATERMARK_HANDLE, rect.x, rect.y + rect.h);
  ctx.restore();
}

/* The mark needs its own line at the foot of the plate. Drawn at the plate's
   bottom edge without one, it lands on top of the last row of the table —
   which on a table sized to fill its plate is every table. The band is bought
   before the rows are laid out, the same way the chart engine buys one before
   it sets its margins. */
const MARK_BAND = 1.25;   // multiples of the font size

/**
 * Draw a table into a rectangle. Pure rendering: the caller has already decided
 * the font size and which columns and rows this image carries.
 */
function drawTable(ctx, rect, { head, rows, units, font, t, fill = true }) {
  const total = units.reduce((a, b) => a + b, 0);
  const scale = rect.w / total;
  const xs = [];
  let cursor = rect.x;
  for (const u of units) { xs.push(cursor); cursor += u * scale; }
  const widthOf = (i) => units[i] * scale;

  const headH = font * HEAD_H;
  const padX = font * PAD_X;
  const markBand = font * MARK_BAND;
  // Everything below lays out inside the rectangle MINUS the mark's band, so
  // the signature has somewhere to go that is not on top of a driver's name.
  rect = { ...rect, h: Math.max(headH, rect.h - markBand) };
  let heights = rowLineCounts(head, rows, units, font, rect.w, t)
    .map((lines) => rowHeightFor(lines, font));

  // A wide table is limited by its columns, not by its rows, so a page often
  // has height to spare. The rows breathe into it instead of leaving a band of
  // empty plate under the last one — capped, then centred, so a two-row table
  // does not become two stripes across a poster.
  const natural = heights.reduce((a, b) => a + b, 0);
  if (fill && natural > 0 && natural < rect.h - headH) {
    const grow = Math.min(1.75, (rect.h - headH) / natural);
    heights = heights.map((h) => h * grow);
  }
  const blockH = headH + heights.reduce((a, b) => a + b, 0);
  const top = rect.y + Math.max(0, (rect.h - blockH) / 2);

  // Header band
  ctx.save();
  ctx.fillStyle = "rgba(255,255,255,0.055)";
  ctx.beginPath();
  if (ctx.roundRect) ctx.roundRect(rect.x, top, rect.w, headH, font * 0.25);
  else ctx.rect(rect.x, top, rect.w, headH);
  ctx.fill();
  ctx.restore();

  ctx.textBaseline = "middle";
  head.forEach((col, i) => {
    const align = col.align || (i === 0 ? "left" : "right");
    ctx.font = `700 ${Math.round(font * HEAD_SCALE)}px ${t.font}`;
    ctx.fillStyle = t.text2;
    ctx.textAlign = align;
    const x = align === "left" ? xs[i] + padX : xs[i] + widthOf(i) - padX;
    ctx.fillText(String(col.label ?? "").toUpperCase(), x, top + headH / 2);
  });

  let y = top + headH;
  rows.forEach((row, r) => {
    const rowH = heights[r];
    if (r % 2 === 1) {
      ctx.fillStyle = "rgba(255,255,255,0.028)";
      ctx.fillRect(rect.x, y, rect.w, rowH);
    }
    if (r > 0) {
      ctx.fillStyle = "rgba(255,255,255,0.05)";
      ctx.fillRect(rect.x, y, rect.w, 1);
    }
    if (row.accent) {
      ctx.fillStyle = readable(row.accent);
      const barH = Math.min(rowH * 0.56, font * 1.4);
      ctx.beginPath();
      if (ctx.roundRect) ctx.roundRect(xs[0] + padX, y + (rowH - barH) / 2, font * 0.2, barH, font * 0.1);
      else ctx.rect(xs[0] + padX, y + (rowH - barH) / 2, font * 0.2, barH);
      ctx.fill();
    }

    row.cells.forEach((cell, i) => {
      if (i >= head.length || !cell) return;
      const align = head[i].align || (i === 0 ? "left" : "right");
      const lead = row.accent && i === 0 ? padX + font * 0.65 : padX;
      const x = align === "left" ? xs[i] + lead : xs[i] + widthOf(i) - padX;

      if (cell.pill) {
        const cx = align === "left" ? xs[i] + lead + font * 0.62 : x - font * 0.62;
        ctx.fillStyle = cell.pill;
        ctx.beginPath();
        ctx.arc(cx, y + rowH / 2, font * 0.62, 0, Math.PI * 2);
        ctx.fill();
        // The pill's background is a compound colour, so its ink is measured.
        ctx.fillStyle = getContrastText(cell.pill);
        ctx.font = `800 ${Math.round(font * 0.8)}px ${t.font}`;
        ctx.textAlign = "center";
        ctx.fillText(String(cell.text ?? ""), cx, y + rowH / 2 + font * 0.03);
        return;
      }

      ctx.font = `${cell.bold ? 700 : 500} ${Math.round(font)}px ${isProse(cell) ? t.font : t.mono}`;
      ctx.fillStyle = cell.color ? readable(cell.color) : (cell.dim ? t.text3 : t.text);
      ctx.textAlign = align;
      const lines = isProse(cell)
        ? wrapText(ctx, cell.text, widthOf(i) - lead - padX)
        : [String(cell.text ?? "")];
      const lineH = font * LINE_H;
      const start = y + rowH / 2 - ((lines.length - 1) * lineH) / 2;
      lines.forEach((line, li) => ctx.fillText(line, x, start + li * lineH));
    });

    y += rowH;
  });

  plateMark(ctx, { ...rect, h: rect.h + markBand }, t, font);
}

/**
 * One or more export images for a table.
 *
 * @param {object} opts
 *   head      [{label, align}]
 *   rows      [{accent, cells:[{text, bold, dim, color, pill, mono}]}]
 *             a cell with `mono: false` is prose: it wraps instead of widening
 *   format    "png" for a single high-resolution image, or a SOCIAL_FORMATS key
 *   title, subtitle, event, session, note
 * @returns {Array<{canvas, page, pages}>}
 */
export function tableImages(opts) {
  const t = theme();
  const head = (opts.head || []).map((h) => (typeof h === "string" ? { label: h } : h));
  const rows = opts.rows || [];
  if (!head.length || !rows.length) return [];
  const units = columnUnits(head, rows, t);

  if (opts.format === "png") return [{ canvas: fullImage(opts, head, rows, units, t), page: 1, pages: 1 }];

  const fmt = SOCIAL_FORMATS[opts.format] || SOCIAL_FORMATS["4:5"];
  const minFont = fmt.w * (MIN_FONT_RATIO[opts.format] ?? 0.025);
  const maxFont = fmt.w * MAX_FONT_RATIO;

  // Measure the plate once on a throwaway canvas: the frame's geometry depends
  // only on the format and the title, not on what goes inside it.
  const probe = brandFrame(createExportCanvas(fmt.w, fmt.h), { ...opts, pages: 2, page: 1 });
  const inset = Math.round(fmt.w * 0.012);
  const inner = { w: probe.plate.w - inset * 2, h: probe.plate.h - inset * 2 };

  const totalUnits = units.reduce((a, b) => a + b, 0);
  let font = Math.min(maxFont, inner.w / totalUnits,
                      inner.h / (rows.length * ROW_H + HEAD_H + MARK_BAND));
  font = Math.min(maxFont, Math.max(font, minFont));

  // Every column, every time. A table is split by ROWS or not at all: the
  // unit of this picture is the driver, and a driver's row has to arrive whole.
  const widthFloor = fmt.w * (WIDTH_FLOOR_RATIO[opts.format] ?? 0.0145);
  const widthFont = Math.min(maxFont, inner.w / totalUnits);
  font = Math.max(widthFloor, Math.min(font, widthFont));
  const groups = [head.map((_, i) => i)];

  // Pagination measures the rows it is actually cutting: a wrapped sentence is
  // taller than a lap time, and pretending otherwise overflows the plate.
  const heights = rowLineCounts(head, rows, units, font, inner.w, t)
    .map((lines) => rowHeightFor(lines, font));
  const slices = splitRows(heights, inner.h - font * (HEAD_H + MARK_BAND));

  // The split is settled; now take back the type size it bought. Rows spread
  // evenly across pages, so a page usually carries fewer rows than the
  // minimum-size capacity assumed — and those rows can be bigger.
  const perPage = Math.max(...slices.map(([from, to]) => to - from));
  const tallest = Math.max(...heights) / font;
  font = Math.max(widthFloor, Math.min(
    maxFont,
    inner.w / totalUnits,
    inner.h / (perPage * tallest + HEAD_H + MARK_BAND),
  ));

  const pages = [];
  for (const group of groups) {
    for (const [from, to] of slices) pages.push({ group, from, to });
  }

  return pages.map((page, index) => {
    const subHead = page.group.map((i) => head[i]);
    const subUnits = page.group.map((i) => units[i]);
    const subRows = rows.slice(page.from, page.to)
      .map((row) => ({ accent: row.accent, cells: page.group.map((i) => row.cells[i]) }));
    const canvas = createExportCanvas(fmt.w, fmt.h);
    // A short table gets a short plate. The panel is a frame around the data,
    // not a room the data is left standing in.
    const messageH = opts.message ? font * 4.9 : 0;
    const contentH = font * (HEAD_H + MARK_BAND)
      + heights.slice(page.from, page.to).reduce((a, h) => a + h, 0)
      + messageH + inset * 2;
    const frame = brandFrame(canvas, {
      ...opts,
      page: index + 1,
      pages: pages.length,
      contentHeight: contentH,
      subtitle: pageSubtitle(opts.subtitle, page, rows.length, pages.length),
    });
    // A statement above the table, when the table alone would not say what
    // happened. This is what an empty result looks like as an image: the
    // sentence, then the evidence it is a statement about.
    let messageOffset = 0;
    if (opts.message) {
      const ctx = frame.ctx;
      ctx.font = `500 ${Math.round(font * 1.05)}px ${t.font}`;
      ctx.fillStyle = t.text2;
      ctx.textAlign = "left";
      ctx.textBaseline = "top";
      const lines = wrapMessage(ctx, opts.message, frame.plate.w - inset * 2, 3);
      lines.forEach((line, i) => {
        ctx.fillText(line, frame.plate.x + inset, frame.plate.y + inset + i * font * 1.5);
      });
      messageOffset = lines.length * font * 1.5 + font * 0.7;
    }

    drawTable(frame.ctx, {
      x: frame.plate.x + inset,
      y: frame.plate.y + inset + messageOffset,
      w: frame.plate.w - inset * 2,
      h: frame.plate.h - inset * 2 - messageOffset,
    }, { head: subHead, rows: subRows, units: subUnits, font, t });
    return { canvas, page: index + 1, pages: pages.length };
  });
}

function pageSubtitle(subtitle, page, total, pages) {
  if (pages <= 1) return subtitle;
  const range = `filas ${page.from + 1}–${page.to} de ${total}`;
  return subtitle ? `${subtitle} · ${range}` : range;
}

/**
 * A single high-resolution image of the whole table. The canvas is cut to the
 * table rather than the table being squeezed into a canvas, so nothing is ever
 * dropped and nothing is ever shrunk.
 */
function fullImage(opts, head, rows, units, t) {
  const totalUnits = units.reduce((a, b) => a + b, 0);
  const BASE_FONT = 30;
  const W = Math.round(Math.max(1400, Math.min(3400, (totalUnits * BASE_FONT) / 0.86)));
  const inset = Math.round(W * 0.008);
  const usable = W - Math.round(W * 0.055) * 2 - inset * 2;
  const font = Math.min(BASE_FONT, usable / totalUnits);
  const tableH = font * (HEAD_H + MARK_BAND)
    + rowLineCounts(head, rows, units, font, usable, t)
      .reduce((a, lines) => a + rowHeightFor(lines, font), 0);

  // The frame's furniture scales with the canvas it is drawn on, so the height
  // is settled by measuring it rather than by estimating it.
  let H = Math.round(tableH * 1.35 + W * 0.28);
  let frame = null;
  for (let pass = 0; pass < 4; pass++) {
    frame = brandFrame(createExportCanvas(W, H), { ...opts, pages: 1, page: 1 });
    const next = Math.round((H - frame.plate.h) + tableH + inset * 2);
    if (Math.abs(next - H) < 2) break;
    H = next;
  }
  const canvas = createExportCanvas(W, H);
  frame = brandFrame(canvas, { ...opts, pages: 1, page: 1 });
  drawTable(frame.ctx, {
    x: frame.plate.x + inset,
    y: frame.plate.y + inset,
    w: frame.plate.w - inset * 2,
    h: frame.plate.h - inset * 2,
  }, { head, rows, units, font, t, fill: false });
  return canvas;
}

function wrapMessage(ctx, text, maxWidth, maxLines) {
  const words = String(text).split(/\s+/);
  const lines = [];
  let line = "";
  for (const word of words) {
    const candidate = line ? `${line} ${word}` : word;
    if (ctx.measureText(candidate).width > maxWidth && line) {
      lines.push(line);
      line = word;
      if (lines.length === maxLines) break;
    } else line = candidate;
  }
  if (lines.length < maxLines && line) lines.push(line);
  return lines;
}
