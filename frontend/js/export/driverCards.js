/* ==========================================================================
   Driver cards — the selection, as a picture rather than as a table.
   --------------------------------------------------------------------------
   Two or three drivers with four attributes each is a terrible table and a
   good card: a table forces a header row, six thin columns and a font small
   enough to fit them, which in a 1080-wide square is how you end up splitting
   two drivers across two images.

   As cards, the same information gets large type, the team colour as a rail,
   and it always lands in one frame.
   ========================================================================== */

import { theme } from "../charts/engine.js";
import { readable } from "../format.js";
import { SOCIAL_FORMATS, brandFrame, createExportCanvas } from "./social.js";

/** The most cards that still get real type in the tall formats. */
export const MAX_DRIVER_CARDS = 6;

/**
 * @param {object} opts
 *   format     "16:9" | "4:5" | "1:1"
 *   title, event, session, note   frame copy
 *   drivers    [{ driver, team, color, role, lap, lapTime, compound, rule }]
 */
export function driverCardImage(opts) {
  const fmt = SOCIAL_FORMATS[opts.format] || SOCIAL_FORMATS["4:5"];
  const t = theme();
  const canvas = createExportCanvas(fmt.w, fmt.h);
  const frame = brandFrame(canvas, { ...opts, pages: 1, page: 1 });
  const { ctx, plate, W } = frame;

  const drivers = (opts.drivers || []).slice(0, MAX_DRIVER_CARDS);
  if (!drivers.length) return canvas;

  const inset = Math.round(W * 0.018);
  const gap = Math.round(W * 0.014);
  const wide = fmt.w / fmt.h > 1.3;
  // Wide frames sit the cards side by side; tall ones stack them. Either way
  // every card gets the same amount of room as its neighbours.
  const cols = wide ? Math.min(drivers.length, 3) : 1;
  const rows = Math.ceil(drivers.length / cols);
  const cellW = (plate.w - inset * 2 - gap * (cols - 1)) / cols;
  const cellH = (plate.h - inset * 2 - gap * (rows - 1)) / rows;

  drivers.forEach((d, index) => {
    const cx = plate.x + inset + (index % cols) * (cellW + gap);
    const cy = plate.y + inset + Math.floor(index / cols) * (cellH + gap);
    drawCard(ctx, { x: cx, y: cy, w: cellW, h: cellH }, d, t, W);
  });

  return canvas;
}

function drawCard(ctx, box, d, t, W) {
  const rail = Math.round(W * 0.005);
  const pad = Math.round(box.w * 0.06);
  const color = readable(d.color);

  ctx.save();
  ctx.beginPath();
  if (ctx.roundRect) ctx.roundRect(box.x, box.y, box.w, box.h, Math.round(W * 0.01));
  else ctx.rect(box.x, box.y, box.w, box.h);
  ctx.fillStyle = "#14171c";
  ctx.fill();
  ctx.strokeStyle = "#252a32";
  ctx.lineWidth = 2;
  ctx.stroke();
  ctx.clip();

  // The team colour is a rail, never the text.
  ctx.fillStyle = color;
  ctx.fillRect(box.x, box.y, rail, box.h);

  const left = box.x + rail + pad;
  const inner = box.w - rail - pad * 2;
  let y = box.y + pad;

  const role = (d.role || "").toUpperCase();
  if (role) {
    const roleSize = Math.round(box.h * 0.075);
    ctx.font = `800 ${roleSize}px ${t.font}`;
    ctx.fillStyle = d.role === "Referencia" ? t.red : t.text2;
    ctx.textAlign = "left";
    ctx.textBaseline = "top";
    ctx.fillText(role, left, y);
    y += roleSize * 1.5;
  }

  const nameSize = Math.round(box.h * 0.2);
  ctx.font = `800 ${nameSize}px ${t.font}`;
  ctx.fillStyle = t.text;
  ctx.fillText(d.driver, left, y);
  const nameW = ctx.measureText(d.driver).width;

  if (d.team) {
    const teamSize = Math.round(box.h * 0.075);
    ctx.font = `600 ${teamSize}px ${t.font}`;
    ctx.fillStyle = t.text2;
    ctx.fillText(fit(ctx, d.team, inner - nameW - Math.round(W * 0.012)),
      left + nameW + Math.round(W * 0.012), y + nameSize - teamSize * 1.35);
  }
  y += nameSize * 1.12;

  const timeSize = Math.round(box.h * 0.155);
  ctx.font = `700 ${timeSize}px ${t.mono}`;
  ctx.fillStyle = t.text;
  ctx.fillText(d.lapTime || "—", left, y);
  y += timeSize * 1.3;

  const metaSize = Math.round(box.h * 0.072);
  ctx.font = `600 ${metaSize}px ${t.font}`;
  ctx.fillStyle = t.text2;
  const meta = [d.lap != null ? `V${d.lap}` : null, d.compound, d.rule]
    .filter(Boolean).join("  ·  ");
  ctx.fillText(fit(ctx, meta, inner), left, y);

  ctx.restore();
}

function fit(ctx, text, maxWidth) {
  let s = String(text ?? "");
  if (ctx.measureText(s).width <= maxWidth) return s;
  while (s.length > 1 && ctx.measureText(`${s}…`).width > maxWidth) s = s.slice(0, -1);
  return `${s}…`;
}
