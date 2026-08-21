/* ==========================================================================
   ChartCard — the container every analysis is presented in.
   --------------------------------------------------------------------------
   Standard header (title + machine-readable meta line), standard control row,
   standard tools on the right: filters live in the control row, and
   Methodology / PNG / CSV / Social always sit in the same place. No view is
   allowed to invent its own button arrangement.
   ========================================================================== */

import { el, mount, clear, dismissable } from "../dom.js";
import { composeSocial, SOCIAL_FORMATS, downloadCanvas, downloadCSV } from "../export/social.js";
import { hideTip } from "../charts/engine.js";

export class ChartCard {
  /**
   * @param {object} opts
   *   title      string
   *   meta       string[]  — small machine-ish caption ("FP1 · 257 vueltas limpias")
   *   controls   Node[]    — filters / view switches
   *   methodology {source, filtering, calculation, assumptions, limitations}
   *   filename   string    — base name for exports
   *   csv        () => rows|string
   *   context    () => ({event, session, subtitle})
   *   note       string    — small print under the body
   */
  constructor(opts = {}) {
    this.opts = opts;
    this.chart = null;

    this.titleNode = el("h3", {}, opts.title || "");
    this.metaNode = el("div.meta");
    this.toolsNode = el("div.tools");
    this.controlsNode = el("div.card-controls");
    this.body = el("div.card-body");
    this.noteNode = el("div.card-note");

    this.node = el("section.card", { dataset: { card: opts.id || "" } },
      el("header.card-head",
        el("div.head-text", this.titleNode, this.metaNode),
        this.toolsNode),
      this.controlsNode,
      this.body,
      this.noteNode);

    this.setMeta(opts.meta || []);
    this.setControls(opts.controls || []);
    this.setNote(opts.note);
    this._buildTools();
  }

  setTitle(text) { this.titleNode.textContent = text; return this; }

  setMeta(parts) {
    const list = (parts || []).filter(Boolean);
    this.meta = list;
    mount(this.metaNode, list.map((p) => el("span", {}, p)));
    this.metaNode.classList.toggle("hidden", !list.length);
    return this;
  }

  setControls(nodes) {
    const list = (nodes || []).filter(Boolean);
    mount(this.controlsNode, list);
    this.controlsNode.classList.toggle("hidden", !list.length);
    return this;
  }

  setNote(text) {
    this.noteNode.textContent = text || "";
    this.noteNode.classList.toggle("hidden", !text);
    return this;
  }

  setChart(chart) {
    this.chart = chart;
    return this;
  }

  /** Replace the body with arbitrary content (tables, states, custom markup). */
  setBody(...children) {
    mount(this.body, children);
    return this;
  }

  clearBody() { clear(this.body); return this; }

  _buildTools() {
    const tools = [];
    if (this.opts.methodology) {
      tools.push(el("button.tool-btn", {
        type: "button",
        title: "Cómo se calcula",
        onclick: () => openMethodology(this.opts.title, this.opts.methodology),
      }, "ⓘ Método"));
    }
    tools.push(el("button.tool-btn", {
      type: "button",
      title: "Exportar",
      onclick: (event) => this._openExport(event.currentTarget),
    }, "↓ Exportar"));
    mount(this.toolsNode, tools);
  }

  _openExport(anchor) {
    hideTip();
    if (this._menu) { this._closeMenu(); return; }
    const items = [];

    const hasChart = () => !!this.chart;
    items.push(el("button", {
      type: "button",
      onclick: () => { this._closeMenu(); this._exportPNG(); },
      disabled: !hasChart(),
    }, "PNG — imagen del gráfico"));

    if (this.opts.csv) {
      items.push(el("button", {
        type: "button",
        onclick: () => { this._closeMenu(); this._exportCSV(); },
      }, "CSV — datos del gráfico"));
    }

    if (hasChart()) {
      items.push(el("div.sep"));
      items.push(el("div.micro.group-label", {}, "Export social"));
      for (const [key, fmt] of Object.entries(SOCIAL_FORMATS)) {
        items.push(el("button", {
          type: "button",
          onclick: () => { this._closeMenu(); this._exportSocial(key); },
        }, fmt.label));
      }
    }

    const menu = el("div.menu", { role: "menu" }, items);
    this.node.style.position = "relative";
    this.node.append(menu);
    const anchorBox = anchor.getBoundingClientRect();
    const cardBox = this.node.getBoundingClientRect();
    menu.style.top = `${anchorBox.bottom - cardBox.top + 6}px`;
    menu.style.right = `${Math.max(8, cardBox.right - anchorBox.right)}px`;
    anchor.setAttribute("aria-expanded", "true");
    this._menuAnchor = anchor;
    this._menu = menu;
    this._dispose = dismissable(menu, () => this._closeMenu());
  }

  _closeMenu() {
    // Clear the disposer BEFORE calling it: it closes over a callback that
    // calls back into this method, so leaving it set would recurse forever.
    const dispose = this._dispose;
    this._dispose = null;
    dispose?.();
    this._menu?.remove();
    this._menu = null;
    this._menuAnchor?.setAttribute("aria-expanded", "false");
    this._menuAnchor = null;
  }

  _fileBase() {
    const ctx = this.opts.context?.() || {};
    const slug = [ctx.event, ctx.session, this.opts.filename]
      .filter(Boolean)
      .join("-")
      .toLowerCase()
      .normalize("NFD").replace(/[̀-ͯ]/g, "")
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-|-$/g, "");
    return slug || "rlo-telemetry";
  }

  _exportPNG() {
    if (!this.chart) return;
    downloadCanvas(this.chart.toPNG(2), `${this._fileBase()}.png`);
  }

  _exportCSV() {
    const rows = this.opts.csv?.();
    if (!rows || (Array.isArray(rows) && !rows.length)) return;
    downloadCSV(rows, `${this._fileBase()}.csv`);
  }

  _exportSocial(format) {
    if (!this.chart) return;
    const ctx = this.opts.context?.() || {};
    const canvas = composeSocial(this.chart, {
      format,
      title: this.opts.title,
      subtitle: ctx.subtitle || (this.meta || []).join(" · "),
      event: ctx.event,
      session: ctx.session,
      note: this.opts.socialNote,
    });
    downloadCanvas(canvas, `${this._fileBase()}-${format.replace(":", "x")}.png`);
  }
}

export const chartCard = (opts) => new ChartCard(opts);

/* ---------------- Methodology panel ---------------- */
const METHOD_FIELDS = [
  ["source", "Fuente"],
  ["filtering", "Filtrado"],
  ["calculation", "Cálculo"],
  ["assumptions", "Supuestos"],
  ["limitations", "Limitaciones"],
];

export function openMethodology(title, methodology) {
  const body = el("div.panel-body");
  for (const [key, label] of METHOD_FIELDS) {
    if (!methodology?.[key]) continue;
    body.append(el("h4", {}, label), el("p", {}, methodology[key]));
  }
  if (!body.childElementCount) {
    body.append(el("p", {}, "No hay detalle metodológico disponible para este gráfico."));
  }
  openPanel(`Método · ${title || ""}`.trim(), body);
}

export function openPanel(title, bodyNode) {
  const close = () => { overlay.remove(); document.removeEventListener("keydown", onKey); };
  const onKey = (event) => { if (event.key === "Escape") close(); };
  const panel = el("div.panel", { role: "dialog", "aria-modal": "true", "aria-label": title },
    el("header.panel-head",
      el("h3", {}, title),
      el("button.close-x", { type: "button", "aria-label": "Cerrar", onclick: close }, "✕")),
    bodyNode);
  const overlay = el("div.overlay", {
    onclick: (event) => { if (event.target === overlay) close(); },
  }, panel);
  document.body.append(overlay);
  document.addEventListener("keydown", onKey);
  panel.querySelector(".close-x")?.focus();
  return close;
}
