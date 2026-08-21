/* Data tables.
 *
 * One builder for every table in the app, so they all get the same sticky
 * header, the same sticky driver column and the same horizontal scrolling on a
 * phone — and so no view has to hand-nest a dozen calls to build a <table>. */

import { el } from "../dom.js";
import { DASH, readable } from "../format.js";

/**
 * @param {object} opts
 *   head  [{label, align?, title?, sticky?}] or plain strings
 *   rows  array of arrays of cells (Node or primitive)
 *   note  optional caption under the table
 */
export function dataTable({ head, rows }) {
  const headCells = head.map((h, index) => {
    const spec = typeof h === "string" ? { label: h } : h;
    return el("th", {
      class: spec.sticky ?? index === 0 ? "col-driver" : "",
      title: spec.title || "",
      style: spec.align ? { textAlign: spec.align } : null,
    }, spec.label);
  });

  const bodyRows = rows.map((cells) => el("tr", cells.map(toCell)));

  return el("div.table-wrap",
    el("table.data",
      el("thead", el("tr", headCells)),
      el("tbody", bodyRows)));
}

function toCell(cell) {
  if (cell instanceof Node) return cell;
  if (cell == null || cell === "") return el("td.none", {}, DASH);
  return el("td", {}, String(cell));
}

/** The identity cell used at the left of most tables. */
export function driverCell(driver, { color, team, sticky = true } = {}) {
  return el("td", { class: sticky ? "col-driver" : "" },
    el("div.driver-cell",
      el("span.bar", { style: { background: readable(color) } }),
      el("span.abbr", {}, driver || DASH),
      team ? el("span.team", {}, team) : null));
}

/** A left-aligned text cell (names, teams) — tables default to right-aligned
 *  monospaced numbers, which is wrong for prose. */
export function textCell(value, { sticky = false } = {}) {
  return el("td", {
    class: sticky ? "col-driver" : "",
    style: { textAlign: "left", fontFamily: "var(--font)", whiteSpace: "normal" },
  }, value == null || value === "" ? DASH : String(value));
}

export function numCell(value, { best = false, format = String, title } = {}) {
  if (value == null || Number.isNaN(value)) return el("td.none", { title }, DASH);
  return el("td", { class: best ? "best" : "", title }, format(value));
}
