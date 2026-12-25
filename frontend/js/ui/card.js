/* ==========================================================================
   ChartCard — the container every analysis is presented in.
   --------------------------------------------------------------------------
   Standard header (title + machine-readable meta line), standard control row,
   standard tools on the right: filters live in the control row, and
   Methodology / PNG / CSV / Social always sit in the same place. No view is
   allowed to invent its own button arrangement.
   ========================================================================== */

import { el, mount, clear, dismissable } from "../dom.js";
import {
  composeSocial, composeSplit, chartPNG, SOCIAL_FORMATS, downloadCanvas, downloadCanvases, downloadCSV,
} from "../export/social.js";
import { tableImages } from "../export/tableImage.js";
import { hideTip, createChart, WATERMARK_HANDLE } from "../charts/engine.js";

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

    // Charts carry the signature on their canvas; a card whose body is a table,
    // a block of text or an empty state has no canvas, so it gets one in the
    // footer. It starts VISIBLE and is switched off by `setChart`, which is the
    // only thing that can put a signed canvas in the body — so the default for
    // anything else is signed, and a view has to do nothing to be correct.
    this.signNode = el("div.card-sign", {},
      el("span.handle", {}, WATERMARK_HANDLE));

    this.node = el("section.card", { dataset: { card: opts.id || "" } },
      el("header.card-head",
        el("div.head-text", this.titleNode, this.metaNode),
        this.toolsNode),
      this.controlsNode,
      this.body,
      this.noteNode,
      this.signNode);

    // The card owns its node; the node knows its card. Cheap, and it makes the
    // whole export path reachable from a console or a test harness.
    this.node.__card = this;

    this.setMeta(opts.meta || []);
    this.setControls(opts.controls || []);
    this.setNote(opts.note);
    this._buildTools();
  }

  /** Retitle the card. The export follows: an image of the deceleration view
   *  headed "Braking overview" describes the card, not the picture. */
  setTitle(text) {
    this.titleNode.textContent = text;
    this.opts.title = text;
    return this;
  }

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

  /**
   * Register the live chart, and optionally the factory that produces its
   * current spec. The factory is what lets a card be re-rendered somewhere
   * else — full screen, or offscreen at export resolution — instead of being
   * limited to the one canvas on the page.
   */
  setChart(chart, specFactory) {
    this.chart = chart;
    this.signNode.classList.add("hidden");
    if (specFactory) this.specFactory = specFactory;
    this._buildTools();
    return this;
  }

  /**
   * A second chart that belongs in this card's shared image. Some analyses only
   * make sense as a pair — the channels and the circuit they were driven on —
   * and exporting either half alone throws away the half that gives it a place.
   */
  setCompanion(specFactory) {
    this.companionFactory = specFactory;
    return this;
  }

  /** Build a detached chart for the companion, render from it, discard it. */
  _withCompanion(fn) {
    if (!this.companionFactory) return fn(null);
    const holder = el("div", {
      style: {
        position: "absolute", left: "-100000px", top: "0",
        width: "620px", pointerEvents: "none",
      },
    });
    document.body.append(holder);
    const chart = createChart(holder, this.companionFactory());
    try {
      return fn(chart);
    } finally {
      chart.destroy();
      holder.remove();
    }
  }

  /** A card with no canvas — a table, say — can still export by handing over a
   *  spec that draws the same content through the chart engine. */
  setExportSpec(specFactory, { note } = {}) {
    this.specFactory = specFactory;
    this.exportNote = note;
    this._buildTools();
    return this;
  }

  /**
   * Register the card's content as a TABLE for export. A table is not drawn
   * through the chart engine: it goes to the table renderer, which sizes the
   * image to the rows and splits a long table into a numbered package rather
   * than shrinking it below a legible size.
   *
   * @param {() => {head, rows}} factory  read at export time, so the image
   *        always reflects the mode and filters currently on screen
   */
  setTableExport(factory) {
    this.tableFactory = factory;
    this._buildTools();
    return this;
  }

  /** True when this card can produce an image at all. */
  get exportable() {
    return !!(this.chart || this.specFactory || this.tableFactory);
  }

  /**
   * A chart instance suitable for rendering an export. Uses the live one when
   * there is one; otherwise builds a detached chart the size of the card body,
   * which is how tables and other DOM content get a real render.
   */
  _withExportChart(fn) {
    if (this.chart) return fn(this.chart);
    if (!this.specFactory) return null;
    const width = Math.max(720, this.body.clientWidth || 900);
    const holder = el("div", {
      style: {
        position: "absolute", left: "-100000px", top: "0",
        width: `${width}px`, pointerEvents: "none",
      },
    });
    document.body.append(holder);
    const chart = createChart(holder, this.specFactory());
    try {
      return fn(chart);
    } finally {
      chart.destroy();
      holder.remove();
    }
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
        title: "How it is calculated",
        onclick: () => openMethodology(this.opts.title, this.opts.methodology),
        "aria-label": "How it is calculated",
      }, "ⓘ", el("span.tool-label", {}, "Method")));
    }
    if (this.specFactory || this.tableFactory) {
      tools.push(el("button.tool-btn", {
        type: "button",
        title: "Full screen",
        "aria-label": "Full screen",
        onclick: () => this._expand(),
      }, "⤢", el("span.tool-label", {}, "Expand")));
    }
    tools.push(el("button.tool-btn", {
      type: "button",
      title: "Export",
      "aria-label": "Export",
      onclick: (event) => this._openExport(event.currentTarget),
    }, "↓", el("span.tool-label", {}, "Export")));
    mount(this.toolsNode, tools);
  }

  /**
   * Hook for a card that is part of a live workspace. `onOpen(chart, body)` is
   * called with the chart created for the full-screen view so the view can wire
   * it into whatever shared state the small one was wired into — the cursor,
   * the playback clock, a HUD. It may return a disposer, called on close.
   *
   * Without this an expanded chart is a second, orphaned copy: it draws the
   * right picture but nothing else on the page can talk to it.
   */
  setExpandHook(onOpen) {
    this.expandHook = onOpen;
    return this;
  }

  /** Full-screen view: the same content, re-rendered into the space available. */
  _expand() {
    if (this.tableFactory && !this.specFactory) { this._expandTable(); return; }
    if (!this.specFactory) return;
    hideTip();
    const host = el("div.chart.expand-chart");
    const extras = el("div.expand-extras");
    let dispose = null;
    const close = () => {
      dispose?.();
      chart?.destroy();
      overlay.remove();
      document.removeEventListener("keydown", onKey);
    };
    const onKey = (event) => { if (event.key === "Escape") close(); };
    const panel = el("div.panel.expand-panel", { role: "dialog", "aria-modal": "true" },
      el("header.panel-head",
        el("h3", {}, this.opts.title || ""),
        el("div.meta", { style: { marginLeft: "auto", marginRight: "12px" } },
          (this.meta || []).map((m) => el("span", {}, m))),
        el("button.close-x", { type: "button", "aria-label": "Close", onclick: close }, "✕")),
      el("div.panel-body", { style: { padding: "12px" } }, extras, host));
    const overlay = el("div.overlay", {
      onclick: (event) => { if (event.target === overlay) close(); },
    }, panel);
    document.body.append(overlay);
    document.addEventListener("keydown", onKey);
    // The expanded chart is a real, live chart — same spec, same handlers — and
    // the hook lets its workspace adopt it, so hover, crosshair, HUD and
    // playback keep working at full size instead of going flat.
    const chart = createChart(host, this.specFactory());
    dispose = this.expandHook?.(chart, extras) || null;
  }

  /** A table at full screen is the export render, shown rather than saved. */
  _expandTable() {
    hideTip();
    const [image] = tableImages({ ...this._imageOpts("png"), ...this.tableFactory() });
    if (!image) return;
    const close = () => { overlay.remove(); document.removeEventListener("keydown", onKey); };
    const onKey = (event) => { if (event.key === "Escape") close(); };
    const img = el("img", {
      src: image.canvas.toDataURL("image/png"),
      alt: this.opts.title || "",
      style: { width: "100%", height: "auto", borderRadius: "6px" },
    });
    const panel = el("div.panel.expand-panel", { role: "dialog", "aria-modal": "true" },
      el("header.panel-head",
        el("h3", {}, this.opts.title || ""),
        el("button.close-x", { type: "button", "aria-label": "Close", onclick: close }, "✕")),
      el("div.panel-body", { style: { padding: "12px" } }, img));
    const overlay = el("div.overlay", {
      onclick: (event) => { if (event.target === overlay) close(); },
    }, panel);
    document.body.append(overlay);
    document.addEventListener("keydown", onKey);
  }

  _openExport(anchor) {
    hideTip();
    if (this._menu) { this._closeMenu(); return; }

    // The same menu on every analytical component in the app: images first,
    // then data. Nothing here is card-specific, so a reader who has exported
    // one chart already knows how to export all of them.
    const items = [];
    const image = this.exportable;

    items.push(el("div.micro.group-label", {}, "Image"));
    items.push(el("button", {
      type: "button",
      disabled: !image,
      onclick: () => { this._closeMenu(); this._exportPNG(); },
    }, "High-resolution PNG"));
    for (const [key, fmt] of Object.entries(SOCIAL_FORMATS)) {
      items.push(el("button", {
        type: "button",
        disabled: !image,
        onclick: () => { this._closeMenu(); this._exportSocial(key); },
      }, fmt.label));
    }

    items.push(el("div.sep"));
    items.push(el("div.micro.group-label", {}, "Data"));
    items.push(el("button", {
      type: "button",
      disabled: !this.opts.csv,
      title: this.opts.csv ? "The data behind the current view" : "Nothing tabular to export",
      onclick: () => { this._closeMenu(); this._exportCSV(); },
    }, "CSV"));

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

  /** Title, subtitle and event line shared by every image this card produces. */
  /**
   * The copy an exported image carries.
   *
   * An export is editorial, not a screenshot of a control panel: instructions
   * to the reader ("clic para asignar", "buscar", "ampliar") describe things
   * that cannot be done to a picture, and printing them makes the image look
   * like a screenshot of software rather than a statement about a session. A
   * card may therefore give the export its own title, and any meta that reads
   * as an instruction is dropped.
   */
  _imageOpts(format) {
    const ctx = this.opts.context?.() || {};
    return {
      format,
      title: this.opts.exportTitle || this.opts.title,
      subtitle: ctx.subtitle || exportMeta(this.meta).join(" · "),
      event: ctx.event,
      session: ctx.session,
      note: this.opts.socialNote,
    };
  }

  _exportPNG() {
    if (this.tableFactory) {
      const table = this.tableFactory();
      const images = tableImages({ ...this._imageOpts("png"), ...table });
      if (images.length) downloadCanvas(images[0].canvas, `${this._fileBase()}.png`);
      return;
    }
    this._withExportChart((chart) => {
      downloadCanvas(chartPNG(chart), `${this._fileBase()}.png`);
    });
  }

  _exportCSV() {
    const rows = this.opts.csv?.();
    if (!rows || (Array.isArray(rows) && !rows.length)) return;
    downloadCSV(rows, `${this._fileBase()}.csv`);
  }

  /**
   * A card may offer a different picture for the tall formats. The selection is
   * the case this exists for: two drivers and four attributes is a bad table
   * and a good pair of cards, and forcing it through the table renderer is what
   * produced a two-driver export split across two images.
   */
  setSocialLayout(factory) {
    this.socialLayout = factory;
    return this;
  }

  _exportSocial(format) {
    const base = `${this._fileBase()}-${format.replace(":", "x")}`;
    const custom = this.socialLayout?.(format, this._imageOpts(format));
    if (custom) {
      downloadCanvas(custom, `${base}.png`);
      return;
    }
    if (this.tableFactory) {
      // A table that does not fit legibly becomes several images, exported
      // together as a carousel. It is never made unreadable to fit one frame.
      const table = this.tableFactory();
      const images = tableImages({ ...this._imageOpts(format), ...table });
      downloadCanvases(images, base);
      return;
    }
    this._withExportChart((chart) => {
      const frame = this._imageOpts(format);
      const canvas = this.companionFactory
        ? this._withCompanion((companion) => composeSplit(chart, companion, frame))
        : composeSocial(chart, frame);
      downloadCanvas(canvas, `${base}.png`);
    });
  }
}

export const chartCard = (opts) => new ChartCard(opts);

/* Meta lines that are addressed to someone using the app, rather than
   describing the data, have no business in a static image. */
const UI_COPY = /\b(clic|click|pulsa|selecciona|seleccionar|buscar|busca|ampliar|mostrar|ocultar|arrastra|toca|elige)\b/i;

export function exportMeta(meta) {
  return (meta || []).filter((line) => line && !UI_COPY.test(String(line)));
}

/* ---------------- Methodology panel ---------------- */
const METHOD_FIELDS = [
  ["source", "Source"],
  ["filtering", "Filtering"],
  ["calculation", "Calculation"],
  // Optional, and only the Strategy Lab fills it in so far: which rules a
  // proposed plan has to satisfy before anything prices it. It sits before the
  // assumptions because "what was refused" is part of reading the number.
  ["validation", "Rules and validation"],
  ["assumptions", "Assumptions"],
  ["limitations", "Limitations"],
];

export function openMethodology(title, methodology) {
  const body = el("div.panel-body");
  for (const [key, label] of METHOD_FIELDS) {
    if (!methodology?.[key]) continue;
    body.append(el("h4", {}, label), el("p", {}, methodology[key]));
  }
  if (!body.childElementCount) {
    body.append(el("p", {}, "There is no methodological detail available for this chart."));
  }
  openPanel(`Method · ${title || ""}`.trim(), body);
}

export function openPanel(title, bodyNode) {
  const close = () => { overlay.remove(); document.removeEventListener("keydown", onKey); };
  const onKey = (event) => { if (event.key === "Escape") close(); };
  const panel = el("div.panel", { role: "dialog", "aria-modal": "true", "aria-label": title },
    el("header.panel-head",
      el("h3", {}, title),
      el("button.close-x", { type: "button", "aria-label": "Close", onclick: close }, "✕")),
    bodyNode);
  const overlay = el("div.overlay", {
    onclick: (event) => { if (event.target === overlay) close(); },
  }, panel);
  document.body.append(overlay);
  document.addEventListener("keydown", onKey);
  panel.querySelector(".close-x")?.focus();
  return close;
}
