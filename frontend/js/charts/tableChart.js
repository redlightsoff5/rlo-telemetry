/* ==========================================================================
   Tables drawn on canvas.
   --------------------------------------------------------------------------
   The interactive table in the page stays HTML — it scrolls, it has a sticky
   column, it is selectable. But an export must be a real render at export
   resolution, not a blurry screenshot of the DOM, so the same rows are drawn
   through the chart engine. One code path, two outputs.
   ========================================================================== */

import { readable, alpha } from "../format.js";

/**
 * @param {object} opts
 *   columns  [{ label, width?, align?, key }]
 *   rows     [{ cells: [{ text, color?, bold?, dim?, fill?, pill? }], accent? }]
 *   note     optional footer line
 */
export function tableSpec(opts) {
  const columns = opts.columns || [];
  const rows = opts.rows || [];
  const headerH = 26;
  const rowH = opts.rowHeight || 22;

  return {
    height: () => rows.length * rowH + headerH + 26,
    draw(g) {
      g.setMargin({ top: 6, right: 8, bottom: opts.note ? 20 : 6, left: 8 });
      const p = g.plot;
      g.frame();

      // Column widths: explicit weights, or share the space evenly.
      const weights = columns.map((c) => c.width || 1);
      const totalWeight = weights.reduce((a, b) => a + b, 0);
      const xs = [];
      let cursor = p.x0;
      for (const w of weights) {
        xs.push(cursor);
        cursor += (p.w * w) / totalWeight;
      }
      const widthOf = (i) => (p.w * weights[i]) / totalWeight;

      const scaledHeader = g.s(headerH);
      const scaledRow = rows.length ? (p.h - scaledHeader) / rows.length : g.s(rowH);

      // Header
      g.rect(p.x0, p.y0, p.w, scaledHeader, { fill: "rgba(255,255,255,0.04)", radius: g.s(3) });
      columns.forEach((col, i) => {
        const align = col.align || (i === 0 ? "left" : "right");
        const x = align === "left" ? xs[i] + g.s(6) : xs[i] + widthOf(i) - g.s(6);
        g.text(String(col.label).toUpperCase(), x, p.y0 + scaledHeader / 2, {
          size: 8.5, weight: 700, color: g.t.text3, align,
        });
      });

      rows.forEach((row, r) => {
        const y = p.y0 + scaledHeader + r * scaledRow;
        if (r % 2 === 1) g.rect(p.x0, y, p.w, scaledRow, { fill: "rgba(255,255,255,0.015)" });
        if (row.accent) {
          g.rect(p.x0, y + scaledRow * 0.2, g.s(3), scaledRow * 0.6,
            { fill: readable(row.accent), radius: g.s(1.5) });
        }
        row.cells.forEach((cell, i) => {
          if (i >= columns.length) return;
          const align = columns[i].align || (i === 0 ? "left" : "right");
          const pad = row.accent && i === 0 ? g.s(12) : g.s(6);
          const x = align === "left" ? xs[i] + pad : xs[i] + widthOf(i) - g.s(6);
          if (cell.fill) {
            g.rect(xs[i] + g.s(2), y + g.s(2), widthOf(i) - g.s(4), scaledRow - g.s(4),
              { fill: cell.fill, radius: g.s(3) });
          }
          if (cell.pill) {
            const cx = align === "left" ? xs[i] + pad + g.s(7) : x - g.s(7);
            g.marker("circle", cx, y + scaledRow / 2, g.s(8), { fill: cell.pill });
            g.text(cell.text, cx, y + scaledRow / 2 + g.s(0.5), {
              size: 8.5, weight: 800, color: "#0b0c0e", align: "center",
            });
            return;
          }
          g.text(cell.text, x, y + scaledRow / 2, {
            size: 10,
            weight: cell.bold ? 700 : 500,
            mono: cell.mono !== false,
            color: cell.color ? readable(cell.color) : (cell.dim ? g.t.text3 : g.t.text),
            align,
          });
        });
        if (r > 0) g.line(p.x0, y, p.x1, y, { color: g.t.grid, alpha: 0.4 });
      });

      if (opts.note) {
        g.text(opts.note, p.x0, g.height - g.s(6), {
          size: 8.5, color: g.t.text3, baseline: "bottom",
        });
      }
      g.watermark({ placement: "margin", strength: 0.2 });
    },
  };
}

/** Build a table spec straight from a rendered HTML table, so a view that
 *  already has a DOM table gets an export without describing it twice. */
export function tableSpecFromDom(table, { note } = {}) {
  const head = [...table.querySelectorAll("thead th")].map((th) => ({
    label: th.textContent.trim(),
    align: th.classList.contains("col-driver") || th.style.textAlign === "left" ? "left" : "right",
    width: th.classList.contains("col-driver") ? 1.6 : 1,
  }));
  const rows = [...table.querySelectorAll("tbody tr")].map((tr) => {
    const bar = tr.querySelector(".driver-cell .bar");
    return {
      accent: bar ? getComputedStyle(bar).backgroundColor : null,
      cells: [...tr.children].map((td) => ({
        text: td.textContent.trim(),
        dim: td.classList.contains("none"),
        bold: td.classList.contains("best"),
        color: td.classList.contains("best") ? "#e10600" : null,
      })),
    };
  });
  return tableSpec({ columns: head, rows, note });
}
