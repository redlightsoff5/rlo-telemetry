/* ==========================================================================
   TELEMETRÍA — a synchronised workspace, not a stack of charts.
   --------------------------------------------------------------------------
   Selection comes first and it is explicit: a reference car, a searchable list
   of cars to compare it against, and one lap rule per car. The lap explorer is
   still there and a click in it still assigns a lap, but nobody has to learn a
   click-A-then-click-B sequence to get a comparison on screen.

   Below that, traces on the left and the circuit sticky on the right, sharing
   one cursor: hovering any channel moves the crosshair on every other channel
   and moves each car's marker around the track; hovering the track does the
   same in reverse. Playback drives that same cursor.

   The grid is 22 cars and the workspace takes all 22. Past a handful, the cars
   that are not in focus recede to a low opacity instead of being thrown away —
   the field is context, the focus is the argument.
   ========================================================================== */

import { el, mount, clear, dismissable } from "../dom.js";
import { api } from "../api.js";
import { state, exportContext } from "../state.js";
import { buildTelemetryController } from "../telemetryController.js";
import { withState, emptyState } from "../ui/states.js";
import { chartCard } from "../ui/card.js";
import { segmented, searchableSelect, searchableMulti, groupByTeam } from "../ui/controls.js";
import { createChart, frameLoop, showTip, hideTip } from "../charts/engine.js";
import { tracesSpec } from "../charts/traces.js";
import { trackMapSpec, speedRamp, deltaRamp, NEUTRAL } from "../charts/trackmap.js";
import { tipHtml } from "./pace.js";
import { driverCardImage, MAX_DRIVER_CARDS } from "../export/driverCards.js";
import { drivingBlock } from "./driving.js";
import { dynamicsBlock } from "./dynamics.js";
import {
  DASH, lapTime, delta, num, isNum, readable, compoundColor, compoundLabel, compoundShort,
} from "../format.js";

/* The shared cursor. One index into the distance grid, read by every chart in
   the workspace and written by hover or by playback. */
const sync = { index: null, listeners: new Set() };

function setCursor(index) {
  if (sync.index === index) return;
  sync.index = index;
  for (const fn of sync.listeners) fn(index);
}

/* Above this many cars the workspace switches to the focus model: everything
   stays on screen, but only what you are looking at is at full strength. */
const CROWD = 4;

const LAP_MODES = [
  { value: "fastest", label: "Vuelta rápida" },
  { value: "representative", label: "Mejor representativa" },
  { value: "manual", label: "Manual" },
];

export async function renderTelemetry(target, { trackChart, navigate }) {
  return withState(target, async () => {
    const catalogue = await api.lapsCatalogue(state.base);
    return buildTelemetryController({
      catalogue, trackChart, workspace, lapExplorerCard, sync,
      // The visible window, handed to the section ranking in Sectores. It
      // carries the session it was drawn on, so it can only be applied there.
      onRankRange: navigate
        ? (range) => {
          state.sectionRange = {
            ...range,
            session: { year: state.year, round: state.round, session: state.session },
          };
          return navigate("sectors");
        }
        : null,
    });
  }, { steps: ["Descargando el catálogo de vueltas", "Preparando el workspace"] });
}

/* The workspace and lap explorer below are shared by both request paths. */
function build(catalogue, trackChart) {
  sync.listeners.clear();
  sync.index = null;

  const root = el("div");
  root.append(el("div.section-head",
    el("div",
      el("h2", {}, "Telemetría"),
      el("p.lede", {}, "Un workspace sincronizado: canales, circuito y reproducción comparten el mismo punto de la vuelta.")),
    el("div.rule")));

  const drivers = catalogue.drivers;
  if (drivers.length < 2) {
    root.append(emptyState("Telemetría no disponible", "Esta sesión no tiene vueltas suficientes para comparar."));
    return root;
  }

  /* ---- the selection model ---- */
  const sel = {
    reference: drivers[0].driver,
    compare: [drivers[1].driver],
    lapMode: new Map(drivers.map((d) => [d.driver, "fastest"])),
    manualLap: new Map(),
    focus: new Set(),
    hidden: new Set(),
  };

  const byDriver = new Map(drivers.map((d) => [d.driver, d]));

  /** Every car on screen, reference first — that is the order the API expects. */
  function active() {
    return [sel.reference, ...sel.compare.filter((d) => d !== sel.reference)]
      .filter((d) => byDriver.has(d));
  }

  /** The lap the current rule picks for a driver. */
  function lapFor(abbr) {
    const entry = byDriver.get(abbr);
    if (!entry?.laps?.length) return null;
    const mode = sel.lapMode.get(abbr) || "fastest";
    if (mode === "manual") {
      const wanted = sel.manualLap.get(abbr);
      const hit = entry.laps.find((l) => l.lap === wanted);
      if (hit) return hit;
    }
    if (mode === "representative") {
      const clean = entry.laps.filter((l) => l.clean && isNum(l.seconds));
      if (clean.length) return clean.reduce((a, b) => (a.seconds <= b.seconds ? a : b));
    }
    return entry.laps.filter((l) => isNum(l.seconds))
      .reduce((a, b) => (a.seconds <= b.seconds ? a : b), entry.laps[0]);
  }

  function requestSpec() {
    return active().map((abbr) => {
      const lap = lapFor(abbr);
      return `${abbr}:${lap?.lap ?? ""}`;
    }).join(",");
  }

  /** Send a lap straight into the comparison, from the explorer. */
  function assign(abbr, lapNumber, { asReference = false } = {}) {
    sel.lapMode.set(abbr, "manual");
    sel.manualLap.set(abbr, lapNumber);
    if (asReference) {
      sel.compare = [sel.reference, ...sel.compare].filter((d) => d !== abbr);
      sel.reference = abbr;
    } else if (abbr !== sel.reference && !sel.compare.includes(abbr)) {
      sel.compare.push(abbr);
    }
    sel.hidden.delete(abbr);
    rebuild();
  }

  // Selection, then the comparison itself. The lap explorer is a tool for
  // finding a lap, not the way in — it sits below, collapsed, for when the
  // reader wants to go looking rather than compare what is already on screen.
  const selectorSlot = el("div");
  const workspaceSlot = el("div");
  const explorerSlot = el("div");

  // Three readings of one selection. The selector stays above the tabs because
  // it drives all three: changing the reference changes every tab, and putting
  // it inside one of them would hide that.
  const TABS = [
    { id: "compare", label: "Comparación" },
    { id: "driving", label: "Conducción & energía" },
    { id: "dynamics", label: "Dinámica" },
  ];
  let tab = "compare";
  const comparePane = el("div", workspaceSlot, explorerSlot);
  const tabPane = el("div");
  const tabsNav = el("div.subtabs", { role: "tablist" }, TABS.map((t) => el("button", {
    type: "button", role: "tab", dataset: { tab: t.id },
    "aria-selected": String(t.id === tab),
    onclick: () => selectTab(t.id),
  }, t.label)));
  root.append(selectorSlot, tabsNav, comparePane, tabPane);

  function selectTab(id) {
    tab = id;
    for (const button of tabsNav.children) {
      button.setAttribute("aria-selected", String(button.dataset.tab === id));
    }
    comparePane.classList.toggle("hidden", id !== "compare");
    renderTab();
  }

  /** The non-comparison tabs are rebuilt from the current selection. Both read
   *  the telemetry the workspace already loaded, so this costs a render, not a
   *  round trip. */
  function renderTab() {
    if (tab === "compare") { clear(tabPane); return; }
    if (tab === "driving") {
      mount(tabPane, drivingBlock({ trackChart, specOf: requestSpec, compare: lastCompare }));
      return;
    }
    if (!lastCompare) {
      mount(tabPane, el("section.card", el("div.card-body",
        el("div.skeleton", { style: { height: "280px" } }))));
      return;
    }
    mount(tabPane, dynamicsBlock({ trackChart, compare: lastCompare, specOf: requestSpec }));
  }

  const explorer = lapExplorerCard(catalogue, {
    isSelected: (abbr) => active().includes(abbr),
    referenceOf: () => sel.reference,
    lapOf: (abbr) => lapFor(abbr)?.lap,
    assign,
  });
  mount(explorerSlot, explorer.node);

  // The selector is built once and kept: re-mounting it on every change would
  // close the picker popover under the reader's cursor mid-selection.
  const selector = selectorCard(drivers, sel, byDriver, lapFor, rebuild);
  mount(selectorSlot, selector.node);

  function rebuild() {
    selector.refreshPicks();
    explorer.refreshSelection();
    scheduleRefresh();
  }

  // Each car in the request costs a telemetry load, so a burst of clicks in the
  // picker must resolve to ONE request for the selection the reader ended on.
  let debounce = null;
  function scheduleRefresh() {
    clearTimeout(debounce);
    showLoading();
    debounce = setTimeout(refresh, 320);
  }

  function showLoading() {
    const count = active().length;
    mount(workspaceSlot, el("section.card",
      el("header.card-head", el("div.head-text",
        el("h3", {}, "Canales sincronizados"),
        el("div.meta", el("span", {}, `cargando telemetría de ${count} ${count === 1 ? "vuelta" : "vueltas"}…`)))),
      el("div.card-body",
        count > 6
          ? el("div.card-note", { style: { border: 0, padding: "0 0 12px" } },
            "Cada vuelta se descarga y se sincroniza por separado; con la parrilla completa esto tarda un poco la primera vez.")
          : null,
        el("div.skeleton", { style: { height: "460px" } }))));
  }

  let requestToken = 0;
  let lastCompare = null;
  async function refresh() {
    const spec = requestSpec();
    const token = ++requestToken;
    showLoading();
    try {
      // Deliberately sequential. Both endpoints need the same laps' telemetry,
      // and the server memoises it per session — so running them one after the
      // other makes the second one nearly free, where running them in parallel
      // makes both pay full price for the same work.
      const compare = await api.lapCompare(state.base, spec);
      if (token !== requestToken) return;
      const dominance = await api.dominance(state.base, spec).catch(() => null);
      if (token !== requestToken) return;
      // Same laps, same cached telemetry on the server — this is a render's
      // worth of work, not another download.
      const lift = await api.liftCoast(state.base, spec).catch(() => null);
      // A slow request for a selection the reader has already moved on from
      // must not overwrite a newer one.
      if (token !== requestToken) return;
      selector.setExcluded(compare.excluded || []);
      lastCompare = compare;
      // The old workspace's cursor listener goes with it; without this every
      // selection change would leave another dead chart subscribed.
      sync.listeners.clear();
      mount(workspaceSlot, workspace(compare, dominance, lift, sel, trackChart));
      renderTab();
    } catch (error) {
      if (token !== requestToken) return;
      mount(workspaceSlot, el("section.card", el("div.card-body",
        emptyState("No disponible", error.message))));
    }
  }

  rebuild();
  return root;
}

/* ========================================================================== */
/* Selection: reference, field, and one lap rule per car                       */
/* ========================================================================== */
function selectorCard(drivers, sel, byDriver, lapFor, onChange) {
  const groups = groupByTeam(drivers);
  const picks = el("div.lap-picks");
  let excluded = [];

  const card = chartCard({
    id: "telemetry-selection",
    title: "Selección",
    exportTitle: "Vueltas comparadas",
    filename: "seleccion-telemetria",
    methodology: {
      source: "Catálogo completo de vueltas cronometradas de la sesión (FastF1).",
      filtering: "Ninguno. Cada piloto elige su regla de vuelta: la más rápida de todas, la más rápida entre las representativas, o una vuelta concreta.",
      calculation: "«Vuelta rápida» es el menor tiempo publicado del piloto. «Mejor representativa» es el menor tiempo entre las vueltas que sobreviven al filtro de ritmo (sin box, anuladas, banderas ni vueltas fuera de ritmo). «Manual» usa exactamente la vuelta elegida.",
      assumptions: "La referencia es el piloto contra el que se mide el delta de todos los demás.",
      limitations: "Una vuelta sin telemetría publicada no se puede comparar y queda fuera del workspace aunque figure en el catálogo.",
    },
    context: () => exportContext(),
    csv: () => activeList().map((abbr) => {
      const lap = lapFor(abbr);
      const entry = byDriver.get(abbr);
      return {
        piloto: abbr,
        equipo: entry?.team || "",
        papel: abbr === sel.reference ? "referencia" : "comparación",
        regla_vuelta: LAP_MODES.find((m) => m.value === (sel.lapMode.get(abbr) || "fastest"))?.label,
        vuelta: lap?.lap ?? "",
        tiempo_s: lap?.seconds ?? "",
        tiempo_texto: lapTime(lap?.seconds),
        compuesto: lap?.compound || "",
        vida_neumatico_vueltas: lap?.tyreAge ?? "",
        representativa: lap ? lap.clean : "",
      };
    }),
  });

  function activeList() {
    return [sel.reference, ...sel.compare.filter((d) => d !== sel.reference)];
  }

  const refPicker = searchableSelect({
    label: "Referencia",
    groups,
    value: sel.reference,
    onChange: (value) => {
      sel.compare = [sel.reference, ...sel.compare].filter((d) => d !== value);
      sel.reference = value;
      comparePicker.setSelected(sel.compare);
      onChange();
    },
  });
  const comparePicker = searchableMulti({
    label: "Pilotos a comparar",
    groups,
    selected: sel.compare.filter((d) => d !== sel.reference),
    onChange: (list) => {
      sel.compare = list.filter((d) => d !== sel.reference);
      onChange();
    },
  });
  card.setControls([refPicker, comparePicker]);

  card.setBody(picks);

  // In the tall formats a handful of drivers become cards, not a table: the
  // whole selection then lands in one image with type big enough to read on a
  // phone, instead of being cut into "1/2" and "2/2".
  card.setSocialLayout((format, frame) => {
    if (format === "16:9") return null;
    const list = activeList();
    if (!list.length || list.length > MAX_DRIVER_CARDS) return null;
    return driverCardImage({
      ...frame,
      drivers: list.map((abbr) => {
        const lap = lapFor(abbr);
        const entry = byDriver.get(abbr);
        return {
          driver: abbr,
          team: entry?.team,
          color: entry?.color,
          role: abbr === sel.reference ? "Referencia" : "Comparación",
          lap: lap?.lap,
          lapTime: lapTime(lap?.seconds),
          compound: lap?.compound ? compoundLabel(lap.compound) : null,
          rule: LAP_MODES.find((m) => m.value === (sel.lapMode.get(abbr) || "fastest"))?.label,
        };
      }),
    });
  });

  card.setTableExport(() => ({
    head: [
      { label: "Piloto", align: "left" }, { label: "Equipo", align: "left" },
      { label: "Papel", align: "left" }, { label: "Regla", align: "left" },
      { label: "Vuelta" }, { label: "Tiempo" }, { label: "Comp." },
    ],
    rows: activeList().map((abbr) => {
      const lap = lapFor(abbr);
      const entry = byDriver.get(abbr);
      return {
        accent: entry?.color,
        cells: [
          { text: abbr, bold: true },
          { text: entry?.team || DASH, mono: false, dim: true },
          { text: abbr === sel.reference ? "referencia" : "comparación", mono: false },
          { text: LAP_MODES.find((m) => m.value === (sel.lapMode.get(abbr) || "fastest"))?.label || DASH, mono: false },
          { text: lap?.lap != null ? `V${lap.lap}` : DASH },
          { text: lapTime(lap?.seconds) },
          { text: lap?.compound ? compoundShort(lap.compound) : DASH, pill: lap?.compound ? compoundColor(lap.compound) : null },
        ],
      };
    }),
  }));

  render();
  return {
    node: card.node,
    refreshPicks: render,
    setExcluded: (list) => {
      excluded = list || [];
      render();
    },
  };

  function render() {
    // A lap assigned from the explorer changes the same model the pickers own,
    // so the pickers are re-read from it rather than kept in step by hand.
    refPicker.setValue(sel.reference);
    comparePicker.setSelected(sel.compare.filter((d) => d !== sel.reference));
    card.setMeta([
      `${activeList().length} de ${drivers.length} pilotos`,
      `referencia ${sel.reference}`,
    ]);
    card.setNote(excluded.length
      ? `Sin telemetría utilizable para ${excluded.join(", ")}: esas vueltas quedan fuera de la comparación. La referencia marca el cero del delta.`
      : "La referencia marca el cero del delta. Cada piloto puede usar su vuelta rápida, su mejor vuelta representativa o una vuelta concreta.");
    mount(picks, activeList().map((abbr) => {
      const entry = byDriver.get(abbr);
      if (!entry) return null;
      const mode = sel.lapMode.get(abbr) || "fastest";
      const lap = lapFor(abbr);

      const modeSelect = el("select", {
        "aria-label": `Regla de vuelta de ${abbr}`,
        onchange: (event) => {
          sel.lapMode.set(abbr, event.target.value);
          if (event.target.value === "manual" && !sel.manualLap.has(abbr)) {
            sel.manualLap.set(abbr, lap?.lap);
          }
          onChange();
        },
      }, LAP_MODES.map((m) => el("option", { value: m.value, selected: m.value === mode }, m.label)));

      const manualSelect = mode === "manual"
        ? el("select", {
          "aria-label": `Vuelta de ${abbr}`,
          onchange: (event) => { sel.manualLap.set(abbr, Number(event.target.value)); onChange(); },
        }, entry.laps.filter((l) => isNum(l.seconds)).map((l) => el("option", {
          value: l.lap,
          selected: l.lap === lap?.lap,
        }, `V${l.lap} · ${lapTime(l.seconds)}${l.compound ? ` · ${compoundShort(l.compound)}` : ""}${l.clean ? "" : " · excluida"}`)))
        : null;

      return el("div.lap-pick", { class: abbr === sel.reference ? "is-reference" : "" },
        el("span.bar", { style: { background: readable(entry.color) } }),
        el("span.who", {}, abbr),
        abbr === sel.reference ? el("span.ref-tag", {}, "Ref") : null,
        modeSelect,
        manualSelect,
        el("span.lap-value", {},
          lap ? `V${lap.lap} · ${lapTime(lap.seconds)}` : "sin vuelta"));
    }));
  }
}

/* ========================================================================== */
/* Lap explorer                                                                */
/* ========================================================================== */
function lapExplorerCard(catalogue, hooks) {
  let label;
  const sessionBest = catalogue.sessionBest;
  const maxLap = Math.max(...catalogue.drivers.flatMap((d) => d.laps.map((l) => l.lap || 0)));
  const grid = el("div.lap-grid");

  const card = chartCard({
    id: "lap-explorer",
    title: "Explorar otras vueltas",
    // The card is a tool; the image it produces is a summary of the session.
    exportTitle: "Mejores vueltas por piloto",
    filename: "explorador-vueltas",
    methodology: {
      source: "Todas las vueltas cronometradas de la sesión (FastF1).",
      filtering: "No se filtra nada: se dibuja cada vuelta y se marca por qué quedaría fuera de un análisis de ritmo.",
      calculation: "Sin cálculo. El color es el compuesto, la barra inferior marca un mejor personal y el borde blanco, la vuelta más rápida de la sesión.",
      assumptions: "Las vueltas atenuadas son las que el filtro de ritmo excluye (box, anulada, bandera, fuera de ritmo).",
      limitations: "Una vuelta sin tiempo publicado no aparece.",
    },
    context: () => exportContext(),
    csv: () => catalogue.drivers.flatMap((d) => d.laps.map((l) => ({
      piloto: d.driver, vuelta: l.lap, tiempo_s: l.seconds, tiempo_texto: lapTime(l.seconds),
      compuesto: l.compound || "", vida_neumatico_vueltas: l.tyreAge ?? "",
      representativa: l.clean, box: l.pit, anulada: l.deleted,
      amarilla: l.yellow, sc_vsc: l.neutral, mejor_personal: l.personalBest,
    }))),
  });

  // Collapsed by default. Everything the reader needs to start is above this
  // card; the heatmap is 22 by 40 cells and, opened by default, it read as the
  // main event rather than as a lookup tool.
  const content = el("div.collapsible", grid, legendRow());
  const toggle = el("button.disclosure", {
    type: "button",
    "aria-expanded": "false",
    onclick: () => {
      const open = toggle.getAttribute("aria-expanded") === "true";
      toggle.setAttribute("aria-expanded", String(!open));
      content.classList.toggle("open", !open);
      toggle.firstChild.textContent = open ? "▶" : "▼";
      label.textContent = open ? "Explorar otras vueltas" : "Ocultar el explorador";
    },
  }, el("span.caret", {}, "▶"), (label = el("span", {}, "Explorar otras vueltas")));

  card.setBody(toggle, content);
  card.setTableExport(() => explorerTable(catalogue));
  card.setMeta([`${catalogue.drivers.length} pilotos`, `${maxLap} vueltas`, "clic para asignar"]);
  card.setNote("Pasa el cursor por una vuelta para ver su ficha completa. Un clic abre las acciones: usarla como referencia o añadirla a la comparación.");

  render();
  return { node: card.node, refreshSelection: render };

  function render() {
    const headRow = el("tr",
      el("th.driver", {}, el("span.micro", {}, "Piloto")),
      ...Array.from({ length: maxLap }, (_, i) =>
        el("th.lapno", {}, (i + 1) % 5 === 0 || i === 0 ? String(i + 1) : "")));

    const body = catalogue.drivers.map((d) => {
      const byLap = new Map(d.laps.map((l) => [l.lap, l]));
      const selected = hooks.isSelected(d.driver);
      const chosenLap = selected ? hooks.lapOf(d.driver) : null;
      const isReference = hooks.referenceOf() === d.driver;
      return el("tr",
        el("th.driver", {},
          el("div.driver-cell",
            el("span.bar", { style: { background: readable(d.color) } }),
            el("span.abbr", {}, d.driver))),
        ...Array.from({ length: maxLap }, (_, i) => {
          const lap = byLap.get(i + 1);
          if (!lap) return el("td", {}, el("span", { style: { display: "block", width: "17px", height: "19px" } }));
          const isSessionBest = isNum(sessionBest) && Math.abs(lap.seconds - sessionBest) < 0.0005;
          const classes = ["lap-cell"];
          if (!lap.clean) classes.push("excluded");
          if (lap.personalBest) classes.push("pb");
          if (isSessionBest) classes.push("session-best");
          return el("td", {},
            el("button", {
              class: classes.join(" "),
              type: "button",
              dataset: chosenLap === lap.lap ? { sel: isReference ? "a" : "b" } : {},
              style: { background: lap.compound ? compoundColor(lap.compound) : "#4a5058" },
              "aria-label": `${d.driver} vuelta ${lap.lap}, ${lapTime(lap.seconds)}`,
              onpointerenter: (event) => showTip(
                lapCardHtml(d, lap, { isSessionBest, selected: chosenLap === lap.lap, isReference }),
                event.clientX, event.clientY),
              onpointermove: (event) => showTip(
                lapCardHtml(d, lap, { isSessionBest, selected: chosenLap === lap.lap, isReference }),
                event.clientX, event.clientY),
              onpointerleave: () => hideTip(),
              onclick: (event) => { hideTip(); openLapActions(event.currentTarget, d, lap); },
            }, lap.pit ? "P" : lap.deleted ? "✕" : ""));
        }));
    });

    mount(grid, el("table", el("thead", headRow), el("tbody", body)));
  }

  /** The full record of one lap — everything the timing says about it. */
  function lapCardHtml(driver, lap, { isSessionBest, selected, isReference }) {
    const rows = [
      ["Piloto", `${driver.driver}${driver.team ? ` · ${driver.team}` : ""}`],
      ["Vuelta", lap.lap ?? DASH],
      ["Tiempo", lapTime(lap.seconds)],
      ["Compuesto", lap.compound ? compoundLabel(lap.compound) : DASH],
      ["Vida neumático", isNum(lap.tyreAge) ? `${Math.round(lap.tyreAge)} vueltas` : DASH],
      ["Filtro de ritmo", lap.clean ? "Representativa" : "Excluida"],
    ];
    const flags = [];
    if (lap.pit) flags.push("Box");
    if (lap.deleted) flags.push("Anulada");
    if (lap.neutral) flags.push("SC / VSC");
    if (lap.yellow) flags.push("Amarilla");
    rows.push(["Incidencias", flags.length ? flags.join(" · ") : "Ninguna"]);
    const marks = [];
    if (isSessionBest) marks.push("Mejor de la sesión");
    if (lap.personalBest) marks.push("Mejor personal");
    rows.push(["Marcas", marks.length ? marks.join(" · ") : DASH]);

    const note = selected
      ? (isReference ? "En uso como referencia · clic para cambiar" : "En la comparación · clic para cambiar")
      : "Clic para usarla como referencia o añadirla";
    return tipHtml(`${driver.driver} · V${lap.lap}`, driver.color, rows, note);
  }

  /** Actions on a lap. A click is a menu, not a step in a sequence. */
  function openLapActions(anchor, driver, lap) {
    document.querySelector(".lap-actions")?.remove();
    const close = () => { dispose?.(); menu.remove(); };
    const act = (fn) => () => { close(); fn(); };
    const menu = el("div.menu.lap-actions", { role: "menu" },
      el("div.micro.group-label", {}, `${driver.driver} · V${lap.lap} · ${lapTime(lap.seconds)}`),
      el("button", { type: "button", onclick: act(() => hooks.assign(driver.driver, lap.lap, { asReference: true })) },
        "Usar como referencia"),
      el("button", { type: "button", onclick: act(() => hooks.assign(driver.driver, lap.lap)) },
        "Añadir a comparación"));
    const box = anchor.getBoundingClientRect();
    Object.assign(menu.style, {
      position: "fixed",
      top: `${Math.min(box.bottom + 6, window.innerHeight - 130)}px`,
      left: `${Math.min(box.left, window.innerWidth - 220)}px`,
    });
    document.body.append(menu);
    const dispose = dismissable(menu, close);
  }

  function legendRow() {
    return el("div.lap-legend",
      ...["SOFT", "MEDIUM", "HARD", "INTERMEDIATE", "WET"].map((c) =>
        el("span.item", el("span.sw", { style: { background: compoundColor(c) } }), compoundLabel(c))),
      el("span.item", el("span.sw", { style: { background: "#4a5058", opacity: .35 } }), "excluida del filtro de ritmo"),
      el("span.item", el("span.sw", { style: { background: "#4a5058", border: "1px solid #fff" } }), "mejor de la sesión"),
      el("span.item", "P = box · ✕ = anulada · barra inferior = mejor personal"));
  }
}

function explorerTable(catalogue) {
  return {
    head: [
      { label: "Piloto", align: "left" }, { label: "Vueltas" }, { label: "Representativas" },
      { label: "Mejor" }, { label: "En" }, { label: "Comp." },
    ],
    rows: catalogue.drivers.map((d) => {
      const best = d.laps.reduce((a, l) => (a && a.seconds <= l.seconds ? a : l), null);
      const clean = d.laps.filter((l) => l.clean).length;
      return {
        accent: d.color,
        cells: [
          { text: d.driver, bold: true },
          { text: String(d.laps.length) },
          { text: String(clean) },
          { text: lapTime(best?.seconds) },
          { text: best?.lap != null ? `V${best.lap}` : DASH, dim: true },
          { text: best?.compound ? compoundShort(best.compound) : DASH, pill: best?.compound ? compoundColor(best.compound) : null },
        ],
      };
    }),
  };
}

/* ========================================================================== */
/* Workspace: traces + sticky map + transport                                  */
/* ========================================================================== */
function workspace(data, dominance, lift, sel, trackChart) {
  const channelDefs = [
    { key: "delta", label: "Delta", required: true },
    { key: "speed", label: "Velocidad", required: true },
    { key: "throttle", label: "Acelerador" },
    { key: "brake", label: "Freno" },
    { key: "gear", label: "Marcha" },
    { key: "rpm", label: "RPM" },
    { key: "drs", label: "DRS" },
    { key: "aLong", label: "G longitudinal" },
    { key: "aLat", label: "G lateral" },
    { key: "phase", label: "Fase" },
  ];
  let savedChannels = null;
  try { savedChannels = JSON.parse(localStorage.getItem("rlo.telemetry.channels") || "null"); } catch { /* private mode */ }
  const channels = new Set(Array.isArray(savedChannels) ? savedChannels : ["delta", "speed", "throttle", "brake"]);
  channels.add("delta");
  channels.add("speed");
  const ui = {
    channels, mapMode: dominance ? "dominance" : "speed", mapSubject: data.reference,
    corners: true, speed: 1,
  };
  const playback = { playing: false, t: 0, total: 0, stop: null, last: 0 };
  const refTime = data.referenceTime || [];
  playback.total = refTime.length ? refTime[refTime.length - 1] : 0;
  let hovered = null;

  const readout = el("div.readout");
  const hud = createHud(data, () => visibleDrivers());
  const clock = el("span.clock", {}, "0:00.0 / 0:00.0");
  const scrub = el("input.scrub", {
    type: "range", min: "0", max: "1000", value: "0", step: "1",
    "aria-label": "Posición en la vuelta",
    oninput: (e) => {
      stop();
      const frac = Number(e.target.value) / 1000;
      playback.t = frac * playback.total;
      setCursor(indexForTime(playback.t));
      updateClock();
    },
  });
  const playBtn = el("button.play", { type: "button", title: "Reproducir la vuelta", onclick: toggle }, "▶");

  /* ---- the focus model -------------------------------------------------- #
     Reference and focused cars at full strength; everything else recedes but
     stays on screen, because the field is what makes a gap mean anything. */
  const visibleDrivers = () => data.drivers.filter((d) => !isHidden(d.id));
  const crowded = () => data.drivers.length > CROWD;
  const isHidden = (seriesId) => sel.hidden.has(seriesId) && seriesId !== data.reference;
  const isEmphasised = (seriesId) => {
    if (hovered) return seriesId === hovered;
    if (sel.focus.size) return sel.focus.has(seriesId) || seriesId === data.reference;
    return !crowded();
  };
  const alphaFor = (seriesId) => {
    if (seriesId === data.reference) return 1;
    if (isEmphasised(seriesId)) return 1;
    return hovered || sel.focus.size || crowded() ? 0.35 : 1;
  };

  /* ---- traces ---- */
  const tracesBox = el("div.chart");
  const focusBar = el("div.focus-legend");
  const tracesCard = chartCard({
    id: "lap-compare",
    title: "Canales sincronizados",
    filename: "comparacion-vueltas",
    methodology: data.methodology,
    context: () => exportContext(),
    csv: () => telemetryCsv(data) || data.distance.map((d, i) => {
      const row = { distancia_m: d };
      for (const s of data.drivers) {
        row[`${s.driver}_velocidad_kmh`] = s.speed[i];
        row[`${s.driver}_acelerador_pct`] = s.throttle[i];
        row[`${s.driver}_freno`] = s.brake[i];
        row[`${s.driver}_marcha`] = s.gear[i];
        row[`${s.driver}_rpm`] = s.rpm[i];
        row[`${s.driver}_drs`] = s.drs[i];
        row[`${s.driver}_g_long`] = s.aLong?.[i];
        row[`${s.driver}_g_lat`] = s.aLat?.[i];
        row[`${s.driver}_delta_s`] = s.delta[i];
      }
      return row;
    }),
  });
  tracesCard.node.querySelector(".card-controls")
    .insertAdjacentElement("beforebegin", transport());
  tracesCard.setBody(compatibilityNotice(data.compatibility), comparisonSummary(data), hud.node, tracesBox, focusBar);
  // The full-screen view is the SAME chart, adopted into the same workspace:
  // it joins the cursor, gets its own HUD, and playback keeps driving it.
  // A shared image of the channels is worth much more with the circuit beside
  // it: one says what happened, the other says where.
  tracesCard.setCompanion(mapSpecFor);
  tracesCard.setExpandHook((chart, extras) => {
    const bigHud = createHud(data, () => visibleDrivers());
    extras.append(bigHud.node);
    const relay = () => { chart.draw(); bigHud.update(sync.index); };
    sync.listeners.add(relay);
    bigHud.update(sync.index);
    return () => sync.listeners.delete(relay);
  });
  const tracesChart = trackChart(createChart(tracesBox, tracesSpecFor()));
  tracesCard.setChart(tracesChart, tracesSpecFor);
  tracesCard.setControls([
    channelControl(),
    segmented({
      label: "Curvas",
      options: [{ value: "on", label: "Mostrar" }, { value: "off", label: "Ocultar" }],
      value: "on",
      onChange: (v) => { ui.corners = v === "on"; tracesChart.update(tracesSpecFor()); },
    }),
  ]);
  tracesCard.setMeta([
    `referencia ${data.reference}`,
    `${data.drivers.length} vueltas`,
    "sincronizadas por distancia",
  ]);
  tracesCard.setNote(`Por encima de 0 el delta indica que ${data.reference} va por delante. En la línea de meta coincide exactamente con la diferencia de tiempo de vuelta.`);
  renderFocusBar();
  // Series IDs drive interaction; human-readable source identity drives labels.
  tracesCard.setMeta([
    `referencia ${data.referenceLabel || data.drivers[0]?.label || data.reference}`,
    `${data.drivers.length} vueltas`, "sincronizadas por distancia",
  ]);
  tracesCard.setNote(`El delta es tiempo transcurrido de cada serie menos ${data.referenceLabel || "la referencia"}; la referencia termina exactamente en 0.000 s.`);

  /* ---- estimated lift & coast, flattened into paintable distance windows ---- */
  // One entry per detected event: the stretch of lap between lifting off and
  // getting on the brakes, tagged with whose it is. The map paints these and
  // nothing else, so a bare circuit means nobody lifted.
  const liftZones = (lift?.drivers || []).flatMap((d) => {
    const meta = data.drivers.find((x) => x.id === d.id || x.driver === d.driver);
    return (d.liftCoast?.events || []).map((e) => ({
      id: meta?.id || d.id,
      driver: meta?.label || d.driver,
      color: meta?.color || d.color,
      from: e.liftDistance,
      to: e.brakeDistance,
      event: e,
    }));
  });

  /* ---- map ---- */
  const mapBox = el("div.chart.trackmap");
  const mapLegend = el("div");
  const mapCard = chartCard({
    id: "track-map",
    title: "Circuito",
    filename: "mapa-circuito",
    methodology: dominance?.methodology || data.methodology,
    context: () => exportContext(),
    csv: () => (dominance
      ? dominance.miniSectors.winner.map((w, i) => ({
        mini_sector: i + 1,
        ganador: dominance.drivers[w]?.driver ?? "",
        margen_s: dominance.miniSectors.margin[i],
        ...Object.fromEntries(dominance.drivers.map((d, j) => [`tiempo_${d.driver}_s`, dominance.miniSectors.times[j][i]])),
      }))
      : data.distance.map((d, i) => ({
        distancia_m: d,
        ...Object.fromEntries(data.drivers.map((s) => [`${s.driver}_velocidad_kmh`, s.speed[i]])),
      }))),
  });
  mapCard.setBody(mapBox, mapLegend);
  const mapChart = trackChart(createChart(mapBox, mapSpecFor()));
  mapCard.setChart(mapChart, mapSpecFor);
  const MAP_MODES = [
    { value: "dominance", label: "Dominancia", title: "Quién es más rápido en cada mini-sector, medido en tiempo" },
    { value: "delta", label: "Delta" },
    { value: "speed", label: "Velocidad" },
    { value: "throttle", label: "Acelerador" },
    { value: "brake", label: "Freno" },
    { value: "gear", label: "Marcha" },
    { value: "liftcoast", label: "Lift & Coast", title: "Tramos donde se levanta antes de frenar (estimado)" },
  ].filter((m) => (m.value !== "dominance" || dominance)
    && (m.value !== "liftcoast" || liftZones.length));
  const mapSubjectSelect = el("select", {
    "aria-label": "Serie mostrada en el mapa",
    onchange: (event) => {
      ui.mapSubject = event.target.value;
      mapChart.update(mapSpecFor());
      renderMapLegend();
    },
  }, data.drivers.map((series) => el("option", {
    value: series.id, selected: series.id === ui.mapSubject,
  }, series.fullLabel || series.label || series.driver)));
  const mapSubjectControl = el("div.control-group.map-subject",
    el("span.micro", {}, "Mapa"), mapSubjectSelect);
  mapCard.setControls([
    segmented({
      label: "Modo",
      options: MAP_MODES,
      value: ui.mapMode,
      onChange: (v) => {
        ui.mapMode = v;
        mapSubjectSelect.disabled = v === "dominance";
        mapSubjectControl.classList.toggle("is-disabled", v === "dominance");
        mapChart.update(mapSpecFor());
        renderMapLegend();
      },
    }),
    mapSubjectControl,
  ]);
  mapSubjectSelect.disabled = ui.mapMode === "dominance";
  mapSubjectControl.classList.toggle("is-disabled", ui.mapMode === "dominance");
  renderMapLegend();

  /* ---- keep both charts on the shared cursor ---- */
  const onCursor = () => {
    tracesChart.draw();
    mapChart.draw();
    hud.update(sync.index);
    updateReadout();
  };
  sync.listeners.add(onCursor);
  hud.update(sync.index);
  updateReadout();
  updateClock();

  const divider = el("div.workspace-divider", {
    role: "separator", "aria-label": "Redimensionar gráfico y mapa", "aria-orientation": "vertical",
  }, el("button.workspace-reset", {
    type: "button", title: "Restablecer 65 / 35",
  }, "↺"));
  const node = el("div.workspace",
    el("div.workspace-traces", tracesCard.node),
    divider,
    el("div.workspace-map", mapCard.node));
  configureWorkspaceSplit(node, divider);
  return node;

  /* ---------------- focus legend ---------------- */
  function renderFocusBar() {
    const chips = data.drivers.map((d) => {
      const state = d.driver === data.reference
        ? "reference"
        : isHidden(d.driver) ? "hidden" : (sel.focus.has(d.driver) ? "focus" : "normal");
      return el("button.focus-chip", {
        type: "button",
        dataset: { state },
        title: `${d.driver} · V${d.lap} · ${d.lapTime}\nClic: enfocar · Doble clic: mostrar u ocultar`,
        onpointerenter: () => { hovered = d.driver; redraw(); },
        onpointerleave: () => { hovered = null; redraw(); },
        onclick: () => {
          if (sel.focus.has(d.driver)) sel.focus.delete(d.driver);
          else sel.focus.add(d.driver);
          renderFocusBar();
          redraw();
        },
        ondblclick: () => {
          if (sel.hidden.has(d.driver)) sel.hidden.delete(d.driver);
          else sel.hidden.add(d.driver);
          renderFocusBar();
          redraw();
        },
      },
        el("span.bar", { style: { background: readable(d.color) } }),
        d.driver,
        el("span.lap", {}, `V${d.lap} · ${d.lapTime}`));
    });

    mount(focusBar,
      chips,
      el("span.spacer"),
      el("span.focus-actions",
        el("button.tool-btn", {
          type: "button",
          title: "Ocultar todo lo que no esté en foco",
          onclick: () => {
            if (!sel.focus.size) return;
            sel.hidden.clear();
            for (const d of data.drivers) {
              if (d.driver !== data.reference && !sel.focus.has(d.driver)) sel.hidden.add(d.driver);
            }
            renderFocusBar();
            redraw();
          },
        }, "Solo focus"),
        el("button.tool-btn", {
          type: "button",
          title: "Quitar el foco y volver a mostrar a todos",
          onclick: () => { sel.focus.clear(); sel.hidden.clear(); renderFocusBar(); redraw(); },
        }, "Mostrar todos")));
  }

  function redraw() {
    tracesChart.update(tracesSpecFor());
    mapChart.update(mapSpecFor());
    renderMapLegend();
  }

  /* ---------------- specs ---------------- */
  function tracesSpecFor() {
    // Explicit heights, not equal shares: speed is the channel people read
    // first and the one with the most shape in it, gear has eight values.
    const panels = [
      { key: "delta", label: `Δ vs ${data.reference} (s)`, h: 150, type: "line", format: (v) => v.toFixed(2) },
      { key: "speed", label: "Velocidad (km/h)", h: 205, type: "line", format: (v) => String(Math.round(v)) },
      { key: "throttle", label: "Acelerador (%)", h: 150, type: "line", domain: [0, 105], ticks: [0, 50, 100], format: (v) => String(Math.round(v)) },
      { key: "brake", label: "Freno", h: 110, type: "step", domain: [0, 1.15], ticks: [0, 1], format: (v) => (v >= 1 ? "ON" : "OFF") },
      { key: "gear", label: "Marcha", h: 120, type: "step", format: (v) => String(Math.round(v)) },
    ];
    if (ui.channels === "expert") {
      if (data.drivers.some((d) => d.aLong)) {
        panels.push({
          key: "aLong", label: "G longitudinal", note: "DERIVADO", h: 140,
          type: "line", format: (v) => v.toFixed(1),
        });
      }
      if (data.drivers.some((d) => d.aLat)) {
        panels.push({
          key: "aLat", label: "G lateral", note: "DERIVADO", h: 140,
          type: "line", format: (v) => v.toFixed(1),
        });
      }
      panels.push({ key: "rpm", label: "RPM", h: 130, type: "line", format: (v) => `${Math.round(v / 1000)}k` });
      panels.push({ key: "drs", label: "DRS", h: 95, type: "step", domain: [0, 1.15], ticks: [0, 1], format: (v) => (v >= 1 ? "ON" : "OFF") });
    }
    return {
      ...tracesSpec({
        distance: data.distance,
        panels,
        series: data.drivers.map((d) => ({
          id: d.driver, label: d.driver, color: d.color, styleIndex: d.styleIndex,
          alpha: alphaFor(d.driver),
          emphasis: isEmphasised(d.driver) || d.driver === data.reference,
          hidden: isHidden(d.driver),
          values: {
            delta: d.delta, speed: d.speed, throttle: d.throttle, brake: d.brake,
            gear: d.gear, rpm: d.rpm, drs: d.drs, aLong: d.aLong, aLat: d.aLat,
          },
        })),
        corners: ui.corners ? data.corners : [],
        sectors: data.sectorBounds,
        cursor: () => sync.index,
        tooltip: ({ index }) => channelTooltip(index),
      }),
      onActive: (payload) => setCursor(payload ? payload.index : null),
    };
  }

  function mapSpecFor() {
    const ref = data.drivers[0];
    // The delta map paints the RATE of gain against the reference, so a straight
    // where nothing happens does not keep the colour of the corner before it.
    // With a field on screen it follows the focused car, named in the legend.
    const other = deltaSubject();
    const rate = other ? other.delta.map((v, i) => (i === 0 ? 0 : v - other.delta[i - 1])) : [];
    const rateScale = rate.length ? Math.max(...rate.map(Math.abs)) || 1 : 1;
    const visible = data.drivers.filter((d) => !isHidden(d.driver));
    const allSpeed = visible.flatMap((d) => d.speed).filter(isNum);
    const speedRange = [Math.min(...allSpeed), Math.max(...allSpeed)];

    const colorAt = (i) => {
      switch (ui.mapMode) {
        case "speed":
          return speedRamp((ref.speed[i] - speedRange[0]) / (speedRange[1] - speedRange[0] || 1));
        case "throttle":
          return speedRamp((ref.throttle[i] || 0) / 100);
        case "brake":
          return ref.brake[i] ? "#e2544a" : NEUTRAL;
        case "gear": {
          const g = ref.gear[i] || 1;
          return speedRamp((g - 1) / 7);
        }
        case "delta":
          return other ? deltaRamp(-rate[i], rateScale * 0.5) : NEUTRAL;
        case "liftcoast": {
          const zone = zoneAt(data.distance[i]);
          return zone ? readable(zone.color) : NEUTRAL;
        }
        default: {
          if (!dominance) return NEUTRAL;
          const winner = dominance.miniSectors.winner[segmentAt(i)];
          if (winner == null) return NEUTRAL;
          return readable(dominance.drivers[winner]?.color);
        }
      }
    };

    mapCard.setMeta([
      dominance ? `${dominance.miniSectorCount} mini-sectores` : null,
      `${Math.round(data.lapDistance)} m`,
      ui.mapMode === "dominance" ? "por tiempo" : MAP_MODES.find((m) => m.value === ui.mapMode)?.label,
    ]);
    mapCard.setNote(ui.mapMode === "dominance"
      ? "Cada mini-sector pertenece al piloto que menos tiempo tarda en recorrerlo. El método explica cómo se adjudica."
      : ui.mapMode === "liftcoast"
        ? "Estimación: sólo se pintan los tramos en los que el piloto levanta viniendo de acelerador alto y frena justo después."
        : null);

    return {
      ...trackMapSpec({
        x: ref.x || [],
        y: ref.y || [],
        corners: data.corners,
        colorAt,
        markers: () => (Number.isFinite(sync.index)
          ? data.drivers
            .filter((d) => d.x && d.y && !isHidden(d.driver))
            .map((d) => ({
              x: d.x[sync.index], y: d.y[sync.index], color: d.color,
              label: isEmphasised(d.driver) || d.driver === data.reference ? d.driver : null,
              alpha: alphaFor(d.driver),
              emphasis: isEmphasised(d.driver) || d.driver === data.reference,
            }))
          : []),
        tooltip: ({ index }) => channelTooltip(index),
      }),
      onActive: (payload) => setCursor(payload ? payload.index : null),
    };
  }

  /** Whose gains the delta map paints: the focused car, else the first rival. */
  function deltaSubject() {
    if (hovered && hovered !== data.reference) {
      const hit = data.drivers.find((d) => d.driver === hovered);
      if (hit) return hit;
    }
    for (const d of data.drivers.slice(1)) {
      if (sel.focus.has(d.driver) && !isHidden(d.driver)) return d;
    }
    return data.drivers.slice(1).find((d) => !isHidden(d.driver)) || null;
  }

  /** The first visible driver lifting at this point of the lap, if any. */
  function zoneAt(distance) {
    if (!Number.isFinite(distance)) return null;
    for (const d of data.drivers) {
      if (isHidden(d.driver)) continue;
      const hit = liftZones.find((z) => z.driver === d.driver
        && distance >= z.from && distance <= z.to);
      if (hit) return hit;
    }
    return null;
  }

  function segmentAt(i) {
    if (!dominance) return 0;
    const frac = data.distance[i] / data.lapDistance;
    return Math.min(dominance.miniSectorCount - 1, Math.max(0, Math.floor(frac * dominance.miniSectorCount)));
  }

  function channelTooltip(index) {
    if (!Number.isFinite(index)) return "";
    const rows = [["Distancia", `${Math.round(data.distance[index])} m`]];
    // A 22-car tooltip is a wall, so it lists the reference, whatever is in
    // focus, and then stops — the readout under the transport has the rest.
    const shown = data.drivers.filter((d) => !isHidden(d.driver)
      && (d.driver === data.reference || isEmphasised(d.driver) || sel.focus.has(d.driver)))
      .slice(0, 6);
    const list = shown.length > 1 ? shown : data.drivers.filter((d) => !isHidden(d.driver)).slice(0, 6);
    for (const d of list) {
      rows.push([`${d.driver} vel.`, `${Math.round(d.speed[index])} km/h`]);
    }
    for (const d of list) {
      if (d.driver === data.reference) continue;
      rows.push([`Δ ${d.driver}`, `${delta(d.delta[index])} s`]);
    }
    if (ui.channels === "expert" && data.drivers[0].aLong) {
      for (const d of list) rows.push([`${d.driver} G long.`, `${num(d.aLong?.[index], 1)} g`]);
    }
    const near = nearestCorner(data.corners, data.distance[index]);
    const zone = ui.mapMode === "liftcoast" ? zoneAt(data.distance[index]) : null;
    if (zone) {
      rows.push([`${zone.driver} levanta`, `${Math.round(zone.event.liftBeforeBrake)} m antes de frenar`]);
      rows.push([`${zone.driver} coast`, `${Math.round(zone.event.coastDistance)} m · ${num(zone.event.coastTime, 2)} s`]);
    }
    return tipHtml("Punto de la vuelta", "#46d5c8", rows, near ? `Curva ${near.label}` : null);
  }

  /* ---------------- transport ---------------- */
  function transport() {
    return el("div.transport",
      playBtn,
      scrub,
      clock,
      segmented({
        options: [
          { value: 0.5, label: "0.5×" },
          { value: 1, label: "1×" },
          { value: 2, label: "2×" },
        ],
        value: 1,
        onChange: (v) => { ui.speed = Number(v); },
      }),
      readout);
  }

  function indexForTime(t) {
    if (!refTime.length) return null;
    let lo = 0;
    let hi = refTime.length - 1;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (refTime[mid] < t) lo = mid + 1; else hi = mid;
    }
    return lo;
  }

  function fmt(seconds) {
    const s = Math.max(0, seconds || 0);
    const m = Math.floor(s / 60);
    return `${m}:${(s - m * 60).toFixed(1).padStart(4, "0")}`;
  }

  function updateClock() {
    clock.textContent = `${fmt(playback.t)} / ${fmt(playback.total)}`;
    if (playback.total) scrub.value = String(Math.round((playback.t / playback.total) * 1000));
  }

  function updateReadout() {
    const i = sync.index;
    if (!Number.isFinite(i)) {
      mount(readout, el("span.micro", {}, "pasa el cursor por cualquier canal o por el circuito"));
      return;
    }
    const list = data.drivers.filter((d) => !isHidden(d.driver));
    mount(readout,
      el("span.r", el("span.micro", {}, `${Math.round(data.distance[i])} m`)),
      ...list.slice(0, 6).map((d) => el("span.r",
        el("span.bar", { style: { background: readable(d.color) } }),
        `${d.driver} ${Math.round(d.speed[i])} km/h`,
        d.driver !== data.reference ? ` (${delta(d.delta[i], 2)})` : "")),
      list.length > 6 ? el("span.r", el("span.micro", {}, `+${list.length - 6} más`)) : null);
  }

  function step(now) {
    if (!playback.playing) return;
    if (!playback.last) playback.last = now;
    playback.t += ((now - playback.last) / 1000) * ui.speed;
    playback.last = now;
    if (playback.t >= playback.total) {
      playback.t = playback.total;
      setCursor(indexForTime(playback.t));
      updateClock();
      stop();
      return;
    }
    setCursor(indexForTime(playback.t));
    updateClock();
  }

  function play() {
    if (!playback.total) return;
    if (playback.t >= playback.total) playback.t = 0;
    playback.playing = true;
    playback.last = 0;
    playBtn.textContent = "⏸";
    playback.stop = frameLoop(step);
  }

  function stop() {
    playback.playing = false;
    playback.stop?.();
    playback.stop = null;
    playBtn.textContent = "▶";
  }

  function toggle() { playback.playing ? stop() : play(); }

  function renderMapLegend() {
    if (ui.mapMode === "dominance" && dominance) {
      // Every mini-sector belongs to somebody, so the legend is a scoreboard:
      // driver, lap time, and how much of the lap they own. No neutral entry,
      // because there is no neutral segment.
      const total = dominance.miniSectorCount || 1;
      mount(mapLegend, legendList(dominance.drivers.map((d, i) => {
        const wins = dominance.miniSectors.wins?.[i] ?? 0;
        return { color: d.color, label: `${d.driver} · ${wins}/${total}` };
      })));
    } else if (ui.mapMode === "delta") {
      const subject = deltaSubject();
      mount(mapLegend, legendList([
        { color: "#46d5c8", label: `${subject?.driver ?? "rival"} gana tiempo` },
        { color: NEUTRAL, label: "sin diferencia" },
        { color: "#e2544a", label: `${data.reference} gana tiempo` },
      ]));
    } else if (ui.mapMode === "liftcoast") {
      const perDriver = new Map();
      for (const z of liftZones) {
        const entry = perDriver.get(z.driver) || { color: z.color, count: 0, metres: 0 };
        entry.count += 1;
        entry.metres += z.event.coastDistance;
        perDriver.set(z.driver, entry);
      }
      mount(mapLegend, legendList([
        ...[...perDriver.entries()].map(([driver, e]) => ({
          color: e.color, label: `${driver} · ${e.count} · ${Math.round(e.metres)} m`,
        })),
        { color: NEUTRAL, label: "sin lift detectado" },
      ]));
    } else if (ui.mapMode === "brake") {
      mount(mapLegend, legendList([
        { color: "#e2544a", label: `freno de ${data.reference}` },
        { color: NEUTRAL, label: "sin freno" },
      ]));
    } else {
      const label = MAP_MODES.find((m) => m.value === ui.mapMode)?.label || "";
      mount(mapLegend, legendList([
        { color: speedRamp(0), label: `${label} bajo` },
        { color: speedRamp(0.5), label: "" },
        { color: speedRamp(1), label: `${label} alto` },
      ]));
    }
  }
}

/* ========================================================================== */
/* HUD — the numbers at the cursor                                             */
/* ========================================================================== */
/**
 * A pit-wall readout for the point of the lap the cursor is on: where it is,
 * which corner, which sector, and every channel for every car on screen. It is
 * driven by the same shared cursor as the traces and the map, so hover, touch,
 * the scrubber and playback all update it without knowing it exists.
 *
 * @param {object} data      the lapcompare payload
 * @param {() => object[]} visible   which drivers to show, read at update time
 */
function createHud(data, visible) {
  const context = el("div.hud-context");
  const grid = el("div.hud-grid");
  const node = el("div.hud", context, grid);

  const CHANNELS = [
    { key: "delta", label: "Delta", unit: "s", fmt: (d, i) => (d.driver === data.reference ? "0.000" : delta(d.delta[i])) },
    { key: "speed", label: "Speed", unit: "km/h", fmt: (d, i) => round(d.speed[i]) },
    { key: "throttle", label: "Throttle", unit: "%", fmt: (d, i) => round(d.throttle[i]) },
    { key: "brake", label: "Brake", unit: "", fmt: (d, i) => (d.brake[i] ? "ON" : "OFF") },
    { key: "gear", label: "Gear", unit: "", fmt: (d, i) => round(d.gear[i]) },
  ];

  function round(v) {
    return isNum(v) ? String(Math.round(v)) : DASH;
  }

  function update(index) {
    const list = Number.isFinite(index) ? visible().slice(0, 5) : [];
    if (!list.length) {
      mount(context,
        el("div.hud-cell", el("span.k", {}, "Distancia"), el("span.v", {}, DASH)),
        el("div.hud-cell", el("span.k", {}, "Curva"), el("span.v", {}, DASH)),
        el("div.hud-cell", el("span.k", {}, "Sector"), el("span.v", {}, DASH)),
        el("div.hud-hint", {}, "pasa el cursor por un canal o por el circuito"));
      mount(grid);
      return;
    }

    const corner = nearestCorner(data.corners, data.distance[index]);
    mount(context,
      el("div.hud-cell", el("span.k", {}, "Distancia"),
        el("span.v", {}, `${Math.round(data.distance[index])} m`)),
      el("div.hud-cell", el("span.k", {}, "Curva"),
        el("span.v", {}, corner ? `T${corner.label}` : DASH)),
      el("div.hud-cell", el("span.k", {}, "Sector"),
        el("span.v", {}, sectorAt(data.distance[index]))));

    // One column per car, one row per channel. Laid out as a grid so the
    // numbers line up down the column and can be read as a comparison.
    grid.style.gridTemplateColumns = `minmax(64px, auto) repeat(${list.length}, minmax(58px, 1fr))`;
    const cells = [el("span.hud-corner", {}, "")];
    for (const d of list) {
      cells.push(el("span.hud-driver", {},
        el("span.bar", { style: { background: readable(d.color) } }),
        d.driver));
    }
    for (const ch of CHANNELS) {
      cells.push(el("span.hud-label", {}, ch.label));
      for (const d of list) {
        const value = d[ch.key] ? ch.fmt(d, index) : DASH;
        cells.push(el("span.hud-value", { class: value === DASH ? "none" : "" },
          value, ch.unit ? el("span.u", {}, ch.unit) : null));
      }
    }
    mount(grid, cells);
  }

  function sectorAt(distance) {
    const bounds = data.sectorBounds || [];
    for (const mark of bounds) {
      if (distance <= mark.distance) return mark.label;
    }
    return bounds.length ? bounds[bounds.length - 1].label : DASH;
  }

  update(null);
  return { node, update };
}

/** A legend whose text is always an ink token: the swatch carries the colour. */
function legendList(items) {
  return el("div.legend", items.map((item) => el("span.item",
    el("span.swatch.round", { style: { background: readable(item.color) } }),
    item.label)));
}

function nearestCorner(corners, distance) {
  if (!corners?.length) return null;
  let best = null;
  let bestDist = Infinity;
  for (const c of corners) {
    const d = Math.abs(c.distance - distance);
    if (d < bestDist) { bestDist = d; best = c; }
  }
  return bestDist < 120 ? best : null;
}
