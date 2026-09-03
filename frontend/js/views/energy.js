/* ==========================================================================
   ENERGÍA — estimated 2026 energy and ERS management
   --------------------------------------------------------------------------
   Nothing in this section is measured. The public feed publishes no state of
   charge, no MGU-K power, no MGU-K or ICE torque, no brake-by-wire request and
   no friction/regen split, so every number here is the output of a model — and
   the section is built so that a reader cannot mistake one for the other.

   Three rules run through all of it.

   The REGULATION is not an estimate. Article C5.2.8 makes the deployment
   ceiling a closed-form function of car speed and the speed is measured, so
   "the ceiling here was 200 kW" is exact. It is drawn behind the estimate, in
   its own colour, and labelled OFICIAL.

   The STATE OF CHARGE never appears as a bare line. It carries a band, and when
   the constraints do not pin its absolute level the chart shows the relative
   trace and says so rather than inventing a percentage.

   A lap the model cannot defend produces no numbers. Not zeros, not a shrug —
   a card that says which check failed and stops.
   ========================================================================== */

import { el, mount } from "../dom.js";
import { api } from "../api.js";
import { state, exportContext, writeUrl } from "../state.js";
import { emptyState } from "../ui/states.js";
import { chartCard, openPanel } from "../ui/card.js";
import { dataTable } from "../ui/table.js";
import { segmented, legend, searchableMulti, groupByTeam } from "../ui/controls.js";
import { createChart } from "../charts/engine.js";
import { composeSocial } from "../export/social.js";
import { energyTraceSpec, stateColor, STATE_COLORS } from "../charts/energyTrace.js";
import { waterfallSpec } from "../charts/waterfall.js";
import { trackMapSpec } from "../charts/trackmap.js";
import { stackedSpec } from "../charts/stacked.js";
import { rankingSpec } from "../charts/ranking.js";
import { linesSpec } from "../charts/lines.js";
import { DASH, num, pct, isNum, readable } from "../format.js";

const ESTIMATE_NOTE =
  "ESTIMADO. El feed público no publica SoC ni potencia del MGU-K: se modelan a partir "
  + "de la dinámica del coche y de los límites del reglamento 2026.";

/* The order recovery sources are always shown in, so two charts never disagree
   about which colour means braking. */
const MAX_ENERGY_DRIVERS = 4;
const LAP_RULE_ES = { fastest: "MEJOR", representative: "REPRESENTATIVA", manual: "MANUAL" };

const SOURCE_ORDER = [
  ["BRAKING_REGEN", "Frenada"],
  ["LIFT_COAST_REGEN", "Lift & coast"],
  ["PARTIAL_THROTTLE_REGEN", "Gas parcial"],
  ["SUPERCLIPPING", "Superclipping"],
  ["OTHER_REGEN", "Otra"],
  ["SUB_THRESHOLD", "Bajo umbral"],
];

const CONFIDENCE_LABEL = { HIGH: "alta", MEDIUM: "media", LOW: "baja", NONE: "sin confianza" };

export async function renderEnergy(root, { trackChart }) {
  mount(root,
    el("div.section-head",
      el("div",
        el("h2", {}, "Energía"),
        el("p.lede", {}, "Cómo gestiona cada coche los 4 MJ de ventana del Energy Store: "
          + "cuánta energía despliega, dónde la recupera, dónde la corta el reglamento y "
          + "dónde se queda sin ella. Todo ESTIMADO, con su banda de incertidumbre.")),
      el("div.rule")));

  const regSlot = el("div");
  const detailSlot = el("div");
  const raceSlot = el("div");
  const rankSlot = el("div");
  root.append(regSlot, detailSlot, raceSlot, rankSlot);

  /* The roster says WHO can be analysed. It was described here as a cheap
     input check and is not one: it needs the session's TELEMETRY layer, which
     measured 4.1 s locally and 15.6 s on the deployed Space, and awaiting it
     before the analysis meant the selected lap could not even start until it
     returned.

     It is only genuinely needed to CHOOSE a default driver. When the lap was
     handed over by Lap Discovery or the ideal-lap table, or when a selection
     is already remembered, nothing about the primary analysis depends on it —
     so it runs alongside and fills the selector in when it lands. */
  const rosterPromise = api.energyRoster(state.base).catch(() => null);

  // A lap handed over by lap discovery or the ideal-lap table wins over any
  // default: "Abrir en Energía" has to mean THIS lap, not this driver's best.
  const handover = state.energyLapRef;
  if (handover) {
    energySel.picks = [handover.driver];
    energySel.rule = "manual";
    energySel.manual.set(handover.driver, handover.lapNumber);
    // Consumed once. Leaving it set would pin Energy to this lap for the rest
    // of the session, which is not what "open this lap" asked for.
    state.energyLapRef = null;
    writeUrl();
  }

  let roster = null;
  if (!energySel.picks.length) {
    // Nothing handed over and nothing remembered: the roster is the only thing
    // that can say who is analysable, so this is the one path that must wait.
    roster = await rosterPromise;
    if (roster) {
      /* Two, as before. Narrowing this to one was tried and measured: a cold
         qualifying solve costs 25.5 s for one driver and 25.8 s for two, so the
         expense is shared setup inside the solve rather than per-lap work.
         Defaulting to one would have bought 0.3 s and cost the reader the
         comparison. */
      energySel.picks = roster.drivers.filter((d) => d.available)
        .slice(0, 2).map((d) => d.driver);
    }
  }

  // The selected lap comes FIRST and alone. The ranking solves the whole grid,
  // and on a one-core host those solves compete with this one for the CPU: the
  // page used to take 60-90 s to show an analysis the model had produced in 9.
  // So the primary analysis is awaited by itself, and the ranking is offered
  // afterwards as an explicit action rather than run on arrival.
  await loadDetail(detailSlot, regSlot, trackChart, roster);
  mountRankingLauncher(rankSlot, trackChart);

  // A stint only exists in a race or a sprint. Offering the evolution view for
  // a qualifying session would be offering a chart of one point. Not awaited:
  // it is a second analysis, and the selected lap above is the answer the page
  // was opened for.
  if (state.kind === "race") loadRaceEvolution(raceSlot, trackChart);

  // If the analysis started without it, the roster fills the selector in when
  // it arrives: same call, already resolved, so the re-render is a cache hit.
  if (!roster) {
    rosterPromise.then((late) => {
      if (late) loadDetail(detailSlot, regSlot, trackChart, late);
    });
  }
}

/* The ranking is secondary work, so it announces its cost and waits to be
   asked. Its failure is contained here and cannot touch the analysis above. */
function mountRankingLauncher(slot, trackChart) {
  const token = ++rankingToken;
  const host = el("div");
  const button = el("button.btn.btn-primary", { type: "button" }, "Calcular ranking");
  const status = el("span.micro", {}, "Resuelve el modelo para toda la parrilla; tarda bastante más que una vuelta.");
  const card = plainCard("Ranking energético", el("div.ranking-launch", button, status));
  mount(host, card);
  mount(slot, host);

  button.addEventListener("click", async () => {
    button.disabled = true;
    mount(status.parentElement, el("span.spinner", { "aria-hidden": "true" }),
      el("span.micro", { role: "status" }, "Calculando el ranking de la parrilla…"));
    try {
      await loadRanking(host, trackChart);
    } catch (error) {
      // Contained on purpose: a failed ranking must leave the selected-lap
      // analysis exactly as it was.
      mount(host, plainCard("Ranking energético",
        emptyState("No disponible", error.message)));
      return;
    }
    // A ranking that resolves after the session changed is stale and is dropped
    // rather than painted over whatever is on screen now.
    if (token !== rankingToken) mount(host, el("div"));
  });
}

/* ========================================================================== */
/* The regulation card — what is OFICIAL before anything is estimated          */
/* ========================================================================== */
function regulationCard(card) {
  if (!card) return null;
  const rows = card.rows.map((r) => el("div.reg-row",
    el("span.reg-label", {}, r.label),
    el("span.reg-value", { class: r.known ? "reg-value" : "reg-value reg-unknown" }, r.text),
    el("span.reg-art", { title: r.note }, r.article)));

  return chartCard({
    id: "energy-regulation",
    title: "Reglamento energético",
    meta: [card.source, `Sesión ${card.session}`],
    filename: "reglamento-energia",
    context: exportContext,
    note: "Un límite que la FIA fija por competición y no publica se muestra como rango, "
      + "nunca como número.",
  })
    .setBody(
      el("div.reg-grid", rows),
      el("div.reg-notes", (card.notes || []).map((n) => el("p.micro", {}, n))))
    .setTableExport(() => ({
      head: ["Límite", "Valor", "Artículo"],
      rows: card.rows.map((r) => ({
        cells: [{ text: r.label, mono: false }, { text: r.text, bold: true },
          { text: r.article }],
      })),
      message: "Reglamento FIA 2026 · Sección C [Técnico] y Sección B [Deportivo].",
    }))
    .node;
}

/* ========================================================================== */
/* Per-lap detail: SoC, MGU-K, waterfall, breakdown, maps                      */
/* ========================================================================== */
/* Selection state for the energy detail. The roster says WHO can be analysed;
   the picks say who and which lap actually is. Both are exact identities: a lap
   named here is the lap the model runs on, or the request fails. */
const energySel = { picks: [], rule: "fastest", manual: new Map() };

/* Bumped whenever an Energy page is built, so a slow ranking cannot land on a
   later session's page. */
let rankingToken = 0;

async function loadDetail(slot, regSlot, trackChart, roster) {
  mount(slot, loadingCard("Gestión energética"));
  const spec = energySel.picks
    .map((abbr) => (energySel.rule === "manual" && energySel.manual.get(abbr)
      ? `${abbr}:${energySel.manual.get(abbr)}`
      : abbr))
    .join(",");
  let data;
  try {
    data = await api.energy(state.base, spec, energySel.rule);
  } catch (error) {
    mount(slot, plainCard("Gestión energética", emptyState("No disponible", error.message)));
    return;
  }

  mount(regSlot, regulationCard(data.regulationCard));

  const available = data.drivers.filter((d) => d.available);
  if (!available.length) {
    mount(slot, plainCard("Gestión energética",
      emptyState("No se puede estimar",
        data.drivers.map((d) => `${d.driver}: ${d.reason || "sin datos"}`).join(" · "))));
    return;
  }

  const ui = {
    unit: "pct",
    focus: available.map((d) => d.driver),
    mapMode: "energy",
  };
  const wrap = el("div");
  mount(slot, wrap);

  const render = () => {
    mount(wrap,
      energySelectorCard(roster, data, () => loadDetail(slot, regSlot, trackChart, roster)),
      socSemanticsCard(data, available),
      summaryCards(data, available),
      traceCard(data, available, ui, render, trackChart),
      waterfallCard(data, available, trackChart),
      breakdownCard(data, available, trackChart),
      mapCard(data, available, ui, render, trackChart),
      sectorCard(data, available),
      modelCard(data));
  };
  render();
}

/* ---------- Summary cards, one per driver ---------- */
function energySelectorCard(roster, data, rerender) {
  const drivers = roster?.drivers || [];
  const analysed = data.drivers || [];

  const chip = (entry) => {
    const on = energySel.picks.includes(entry.driver);
    return el("button.energy-driver", {
      type: "button",
      disabled: !entry.available,
      "aria-pressed": String(on),
      dataset: { on: String(on) },
      // A driver the model cannot analyse says why, rather than vanishing.
      title: entry.available
        ? `${entry.driver}${entry.team ? ` · ${entry.team}` : ""}`
        : `${entry.driver} · no disponible — ${entry.reason}`,
      onclick: () => {
        if (!entry.available) return;
        const next = new Set(energySel.picks);
        if (next.has(entry.driver)) next.delete(entry.driver); else next.add(entry.driver);
        energySel.picks = [...next].slice(0, MAX_ENERGY_DRIVERS);
        if (energySel.rule === "manual") {
          for (const abbr of energySel.picks) {
            if (energySel.manual.has(abbr)) continue;
            const first = (data.lapOptions?.[abbr] || [])[0];
            if (first) energySel.manual.set(abbr, first.lap);
          }
        }
        rerender();
      },
    },
    el("span.bar", { style: { background: entry.color || "#666" } }),
    entry.driver,
    entry.available ? null : el("span.energy-off", {}, "—"));
  };

  const ruleControl = segmented({
    label: "Vuelta",
    options: [
      { value: "fastest", label: "Mejor" },
      { value: "representative", label: "Representativa" },
      { value: "manual", label: "Manual" },
    ],
    value: energySel.rule,
    onChange: (value) => {
      // Switching to Manual seeds each driver with the lap already on screen,
      // so the rule never leaves the UI in a state the backend must refuse.
      if (value === "manual") {
        for (const entry of analysed) {
          if (Number.isInteger(entry.lap) && !energySel.manual.has(entry.driver)) {
            energySel.manual.set(entry.driver, entry.lap);
          }
        }
        // A driver picked but not yet analysed has no lap to seed from, so it
        // falls back to its first timed lap rather than sending nothing.
        for (const abbr of energySel.picks) {
          if (energySel.manual.has(abbr)) continue;
          const first = (data.lapOptions?.[abbr] || [])[0];
          if (first) energySel.manual.set(abbr, first.lap);
        }
      }
      energySel.rule = value;
      rerender();
    },
  });

  const manualControls = energySel.rule === "manual"
    ? energySel.picks.map((abbr) => {
      const laps = (data.lapOptions?.[abbr]) || [];
      const select = el("select", {
        "aria-label": `Vuelta manual de ${abbr}`,
        onchange: (event) => { energySel.manual.set(abbr, Number(event.target.value)); rerender(); },
      }, laps.map((lap) => el("option", {
        value: lap.lap, selected: lap.lap === energySel.manual.get(abbr),
      }, `V${lap.lap}${lap.time ? ` · ${lap.time}` : ""}`)));
      return el("label.energy-manual", el("span.micro", {}, abbr), select);
    })
    : [];

  const unavailable = drivers.filter((d) => !d.available);

  const card = chartCard({
    id: "energy-selection",
    title: "Piloto y vuelta",
    filename: "seleccion-energia",
    context: () => exportContext(),
    methodology: roster?.methodology,
  });
  card.setControls([ruleControl, ...manualControls]);
  card.setBody(
    el("div.energy-drivers", drivers.map(chip)),
    // The exact identity the model actually ran on, so the page can never show
    // one lap's number above another lap's analysis.
    el("div.energy-laprefs", analysed.map((d) => el("div.energy-lapref",
      el("span.bar", { style: { background: d.color || "#666" } }),
      el("strong", {}, d.driver),
      el("span.mono", {}, `V${d.lap}`),
      el("span.micro", {}, d.lapTime || DASH),
      el("span.tag", {}, LAP_RULE_ES[d.selectionRule] || d.selectionRule || "")))),
    unavailable.length
      ? el("p.micro.energy-unavailable", {},
        `${unavailable.length} piloto(s) sin datos suficientes: `
        + unavailable.map((d) => `${d.driver} (${d.reason})`).join(" · "))
      : null);
  card.setMeta([
    `${roster?.availableCount ?? analysed.length} de ${drivers.length || analysed.length} disponibles`,
    `mínimo ${roster?.minSamples ?? "?"} muestras`,
  ]);
  card.setNote("La comprobación de disponibilidad solo mira las entradas del modelo; "
    + "el modelo energético se ejecuta únicamente para la vuelta seleccionada.");
  return card.node;
}

/* What the model can and cannot say about the state of charge, stated before
   any SoC number is shown. */
function socSemanticsCard(data, drivers) {
  const first = drivers[0];
  const soc = first?.soc || {};
  const windowMj = soc.windowMj ?? data.model?.windowMj;
  const rows = [
    ["Ventana reglamentaria ΔSoC", windowMj != null ? `${Number(windowMj).toFixed(2)} MJ` : DASH,
     "Artículo C5.2.9 — diferencia máxima entre SoC máximo y mínimo. No es la capacidad de la batería."],
    ["SoC absoluto", soc.absolute
      ? `${Number(soc.startMj).toFixed(2)} MJ al inicio`
      : "no observable con datos públicos",
     soc.absolute
       ? "Las restricciones de la ventana fijan el nivel en esta vuelta."
       : (soc.absoluteReason || "El nivel de partida no queda determinado por la ventana.")],
    // The convention the main chart is drawn against, stated where the rest of
    // the SoC vocabulary is defined rather than buried in a chart note.
    ["SoC estimado · anclaje superior", (!soc.absolute && soc.estimatedStartMj != null)
      ? `parte de ${Number(soc.estimatedStartMj).toFixed(2)} MJ`
      : (soc.absolute ? "nivel fijado por las restricciones" : DASH),
     soc.estimatedAnchorNote
       || "El gráfico principal dibuja un nivel en MJ; cuando la ventana no fija el punto de partida, se ancla en el mayor nivel inicial compatible con ella."],
    // The four numbers that describe the anchored trajectory, together, so the
    // shape of the lap is readable without hovering the chart.
    ["Recorrido estimado (ini · máx · mín · fin)",
     [soc.estimatedStartMj, soc.estimatedPeakMj, soc.estimatedMinMj, soc.estimatedEndMj]
       .every((v) => v != null)
       ? `${soc.estimatedStartMj.toFixed(2)} · ${soc.estimatedPeakMj.toFixed(2)} · `
         + `${soc.estimatedMinMj.toFixed(2)} · ${soc.estimatedEndMj.toFixed(2)} MJ`
       : DASH,
     "El máximo toca el techo de la ventana por construcción: eso ES el anclaje superior."],
    ["Intervalo E0 factible",
     (soc.feasibleE0LowMj != null && soc.feasibleE0HighMj != null)
       ? `${soc.feasibleE0LowMj.toFixed(2)} – ${soc.feasibleE0HighMj.toFixed(2)} MJ`
       : DASH,
     "Todo nivel inicial dentro de este intervalo mantiene la vuelta dentro de la ventana."],
    ["Recorrido en la vuelta", soc.spanMj != null ? `${soc.spanMj.toFixed(2)} MJ` : DASH,
     "Diferencia entre el punto más alto y el más bajo del trazado modelado."],
  ];
  const card = chartCard({
    id: "energy-soc-semantics",
    title: "Qué significa el SoC aquí",
    filename: "soc-semantica",
    context: () => exportContext(),
  });
  card.setBody(
    el("div.soc-semantics", rows.map(([label, value, note]) => el("div.soc-row",
      el("span.k", {}, label),
      el("span.v", {}, value),
      el("span.n.micro", {}, note)))),
    el("div.provenance",
      el("span.tag.observed", {}, "DATOS OBSERVADOS · FastF1"),
      el("span.micro", {}, "velocidad · acelerador · freno · marcha · RPM"),
      el("span.tag.modelled", {}, "MODELO RLO"),
      el("span.micro", {}, "despliegue MGU-K · recuperación · ΔSoC · banda factible")));
  card.setNote("El gráfico principal muestra un SoC ESTIMADO en MJ. Trayectoria anclada al mayor "
    + "nivel inicial compatible con la ventana reglamentaria de 4 MJ: es una cota superior del "
    + "recorrido reconstruido, no un SoC identificado. El intervalo factible de ese nivel se "
    + "publica arriba, y ΔSoC sigue disponible como magnitud puramente relativa.");
  return card.node;
}

function summaryCards(data, drivers) {
  const cards = drivers.map((d) => {
    const soc = d.soc;
    const row = (label, value, cls) => el("div.esum-row",
      el("span", {}, label), el("strong", { class: cls || "" }, value));
    const mj = (v) => (isNum(v) ? `${v.toFixed(2)} MJ` : DASH);
    const percentage = (v) => (isNum(v) ? `${Math.round(v)} %` : DASH);
    const band = isNum(soc.bandPct) ? ` ± ${Math.round(soc.bandPct)} %` : "";

    return el("div.esum",
      el("header.esum-head",
        el("span.esum-driver", { style: { color: readable(d.color) } }, d.driver),
        el("span.esum-lap", {}, `V${d.lap} · ${d.lapTime || DASH}`)),
      el("div.esum-body",
        row(soc.absolute ? "SoC salida" : "SoC salida (rel.)", percentage(soc.startPct) + band),
        row("SoC mínimo", percentage(soc.minPct)),
        row("SoC final", percentage(soc.endPct)),
        el("div.esum-sep"),
        row("Desplegada", mj(d.deployment.totalMj)),
        row("Recuperada", mj(d.recovery.totalMj)),
        el("div.esum-sep"),
        ...SOURCE_ORDER.slice(0, 4).map(([key, label]) =>
          row(label, mj(d.recovery.bySource?.[key]))),
        el("div.esum-sep"),
        row("Clipping", pct(d.clipping.lapTimePct)),
        row("Superclipping", pct(d.superclipping.lapTimePct)),
        row("Recorte reglam.", pct(d.taper.lapTimePct))),
      el("footer.esum-foot",
        el("span.badge.badge-est", {}, "ESTIMADO"),
        el("span.micro", {}, `confianza ${CONFIDENCE_LABEL[d.confidence.level] || "?"}`),
        soc.absolute ? null : el("span.micro", { title: soc.reason }, "· nivel relativo")));
  });

  return chartCard({
    id: "energy-summary",
    title: "Resumen energético",
    meta: [`${drivers.length} coche(s)`, "por vuelta"],
    filename: "resumen-energia",
    context: exportContext,
    methodology: data.methodology,
    note: ESTIMATE_NOTE,
    csv: () => drivers.map((d) => ({
      piloto: d.driver, vuelta: d.lap, tiempo: d.lapTime,
      soc_salida_pct: d.soc.startPct, soc_min_pct: d.soc.minPct, soc_final_pct: d.soc.endPct,
      soc_absoluto: d.soc.absolute, soc_banda_pct: d.soc.bandPct,
      desplegada_mj: d.deployment.totalMj, recuperada_mj: d.recovery.totalMj,
      ...Object.fromEntries(SOURCE_ORDER.map(([k, l]) => [`rec_${l.toLowerCase().replace(/\W+/g, "_")}_mj`, d.recovery.bySource?.[k]])),
      clipping_pct: d.clipping.lapTimePct, superclipping_pct: d.superclipping.lapTimePct,
      recorte_reglamentario_pct: d.taper.lapTimePct,
      confianza: d.confidence.level,
    })),
  })
    .setBody(el("div.esum-grid", cards))
    .setTableExport(() => ({
      head: ["Piloto", "SoC ini", "SoC mín", "SoC fin", "Desplegada", "Recuperada",
        "Clipping", "Superclip", "Conf."],
      rows: drivers.map((d) => ({
        accent: d.color,
        cells: [
          { text: d.driver, bold: true, color: d.color },
          { text: fmtPct(d.soc.startPct) }, { text: fmtPct(d.soc.minPct) },
          { text: fmtPct(d.soc.endPct) },
          { text: fmtMj(d.deployment.totalMj) }, { text: fmtMj(d.recovery.totalMj) },
          { text: fmtPct(d.clipping.lapTimePct) },
          { text: fmtPct(d.superclipping.lapTimePct) },
          { text: (CONFIDENCE_LABEL[d.confidence.level] || DASH) },
        ],
      })),
      message: "ESTIMADO · el SoC es la posición dentro de la ventana utilizable de 4 MJ "
        + "del artículo C5.2.9, no el estado electroquímico de las celdas.",
    }))
    .node;
}

/* ---------- SoC + MGU-K traces ---------- */
function traceCard(data, drivers, ui, rerender, trackChart) {
  const unitToggle = segmented({
    label: "Unidad",
    options: [{ value: "pct", label: "%" }, { value: "mj", label: "MJ" }],
    value: ui.unit,
    onChange: (v) => { ui.unit = v; rerender(); },
  });

  const spec = () => energyTraceSpec(buildTraceOpts(data, drivers, ui));

  const card = chartCard({
    id: "energy-trace",
    title: "Estado del ES y potencia MGU-K estimados",
    exportTitle: "SoC y MGU-K estimados",
    meta: [`${drivers.length} coche(s)`, "distancia sincronizada", "ESTIMADO"],
    controls: [unitToggle, legend([
      { label: "Despliegue", color: STATE_COLORS.DEPLOY },
      { label: "Recorte reglamentario", color: STATE_COLORS.REGULATORY_TAPER },
      { label: "Clipping", color: STATE_COLORS.CLIPPING },
      { label: "Superclipping", color: STATE_COLORS.SUPERCLIPPING },
      { label: "Frenada", color: STATE_COLORS.BRAKING_REGEN },
      { label: "Lift & coast", color: STATE_COLORS.LIFT_COAST_REGEN },
      { label: "Gas parcial", color: STATE_COLORS.PARTIAL_THROTTLE_REGEN },
    ])],
    filename: "soc-mguk",
    context: exportContext,
    methodology: data.methodology,
    note: "La envolvente punteada detrás de la potencia es el artículo C5.2.8 evaluado a la "
      + "velocidad medida: eso es OFICIAL. La línea de color es la estimación. El SoC se "
      + "dibuja como nivel TOTAL en MJ; a trazos cuando su punto de partida no lo fijan las "
      + "restricciones y se ancla en el más alto compatible con la ventana de 4 MJ.",
    csv: () => traceCsv(drivers),
  });

  // A social card is a different picture, not the same one squeezed.
  //
  // On screen this chart carries up to five panels and there is room for all of
  // them. Composed into a 16:9 plate each panel ends up 40 px high, the traces
  // flatten into bands and the axes thin themselves down to one label. So the
  // share image gets the two panels the story is actually about — the store and
  // the MGU-K — at a height where they read.
  card.setSocialLayout((format, frame) => {
    const reduced = energyTraceSpec({
      ...buildTraceOpts(data, drivers, ui),
      panels: buildTraceOpts(data, drivers, ui).panels.slice(0, 2),
    });
    return withDetachedChart(reduced, (chart) => composeSocial(chart, frame));
  });

  const host = el("div.chart");
  card.setBody(host);
  card.setChart(trackChart(createChart(host, spec())), spec);
  return card.node;
}

/** Build a chart offscreen, render from it, throw it away. */
function withDetachedChart(spec, fn) {
  const holder = el("div", {
    style: {
      position: "absolute", left: "-100000px", top: "0",
      width: "1200px", pointerEvents: "none",
    },
  });
  document.body.append(holder);
  const chart = createChart(holder, spec);
  try {
    return fn(chart);
  } finally {
    chart.destroy();
    holder.remove();
  }
}

function buildTraceOpts(data, drivers, ui) {
  const usePct = ui.unit === "pct";
  const reference = drivers[0];
  const grid = reference.trace.distance;

  const series = drivers.map((d) => {
    const t = d.trace;
    /* The main chart answers "what was the battery doing", so it plots a TOTAL
       level in MJ whenever one can be estimated — which is always, unless the
       reconstructed trajectory does not fit the window at all.

       Order of preference: the level the constraints PINNED (socMj), then the
       level anchored at the top of the feasible interval (socEstimatedMj), and
       only if neither exists the relative trace. The relative shape is still
       right, and still unreadable as an answer: "the store moved 2.6 MJ" does
       not say whether the car was managing a full battery or an empty one. */
    const socKey = usePct
      ? (t.socAbsolute ? "socPct" : (t.socEstimatedPct ? "socEstimatedPct" : "socDeltaPct"))
      : (t.socAbsolute ? "socMj" : (t.socEstimatedMj ? "socEstimatedMj" : "socDeltaMj"));
    const bandPct = d.soc.bandPct;
    const band = usePct ? bandPct : (isNum(bandPct) ? bandPct / 100 * (d.soc.windowMj || 4) : null);
    return {
      id: d.driver, label: d.driver, color: d.color, styleIndex: d.styleIndex,
      emphasis: ui.focus.includes(d.driver),
      grid: t.distance,
      absolute: t.socAbsolute,
      values: { soc: t[socKey], mguk: t.mgukKw, speed: t.speed },
      band: { soc: band },
      states: t.state,
      ceiling: t.deployCeilingKw,
      floor: t.regenFloorKw,
      expected: t.expectedKw,
    };
  });

  /* "estimado" and the anchor, never a bare "SoC": the level is a bound the
     regulation's window implies, not a quantity anyone measured. */
  const socLabel = reference.trace.socAbsolute
    ? "SoC estimado"
    : (reference.trace.socEstimatedMj
      ? "SoC estimado · anclaje superior"
      : "SoC relativo al inicio de vuelta");

  // Two cars get a difference panel. "Where does he spend more" and "where does
  // he claw it back" are questions about the GAP, and a reader asked to
  // subtract two overlaid curves by eye will not do it.
  const pair = drivers.length === 2 ? drivers : null;
  if (pair) {
    const [a, b] = pair;
    const socOf = (d) => (d.trace.socAbsolute
      ? (usePct ? d.trace.socPct : d.trace.socMj)
      : (usePct ? (d.trace.socEstimatedPct || d.trace.socDeltaPct)
        : (d.trace.socEstimatedMj || d.trace.socDeltaMj))) || [];
    const sa = socOf(a);
    const sb = socOf(b);
    const pa = a.trace.mgukKw || [];
    const pb = b.trace.mgukKw || [];
    const n = Math.min(sa.length, sb.length, pa.length, pb.length);
    const diff = (x, y) => Array.from({ length: n }, (_, i) =>
      (isNum(x[i]) && isNum(y[i]) ? x[i] - y[i] : null));
    series.push({
      id: "delta", label: `${a.driver} − ${b.driver}`,
      color: "#aab3c0", emphasis: true, grid: a.trace.distance.slice(0, n),
      values: { dsoc: diff(sa, sb), dmguk: diff(pa, pb) },
      band: {}, absolute: true,
    });
  }

  return {
    distance: grid,
    series,
    corners: data.corners,
    sectors: data.sectorBounds,
    panels: [
      {
        key: "soc", kind: "soc", label: socLabel,
        unit: usePct ? "% de la ventana de 4 MJ" : "MJ",
        h: 150,
        format: (v) => (usePct ? `${Math.round(v)}` : v.toFixed(1)),
        domain: reference.trace.socAbsolute
          ? (usePct ? [0, 100] : [0, reference.soc.windowMj || 4])
          : null,
      },
      {
        key: "mguk", kind: "power", label: "Potencia MGU-K estimada",
        unit: "kW · + despliega / − recupera", h: 170,
        format: (v) => `${Math.round(v)}`,
        domain: [-380, 380],
        ticks: [-350, -175, 0, 175, 350],
      },
      {
        key: "speed", kind: "line", label: "Velocidad", unit: "km/h", h: 90,
        format: (v) => `${Math.round(v)}`,
      },
      ...(pair ? [
        {
          key: "dsoc", kind: "line", h: 80,
          label: `Δ estado del ES · ${pair[0].driver} − ${pair[1].driver}`,
          unit: usePct ? "puntos de la ventana" : "MJ",
          format: (v) => (usePct ? `${Math.round(v)}` : v.toFixed(1)),
        },
        {
          key: "dmguk", kind: "line", h: 80,
          label: `Δ potencia MGU-K · ${pair[0].driver} − ${pair[1].driver}`,
          unit: "kW", format: (v) => `${Math.round(v)}`,
        },
      ] : []),
    ],
    tooltip: ({ index }) => {
      const rows = drivers.map((d) => {
        const t = d.trace;
        const soc = usePct
          ? (t.socAbsolute ? t.socPct?.[index] : t.socDeltaPct?.[index])
          : (t.socAbsolute ? t.socMj?.[index] : t.socDeltaMj?.[index]);
        return `<tr><td><b style="color:${readable(d.color)}">${d.driver}</b></td>`
          + `<td>${fmt(t.speed?.[index], 0, " km/h")}</td>`
          + `<td>${fmt(t.throttle?.[index], 0, " %")}</td>`
          + `<td>${fmt(t.mgukKw?.[index], 0, " kW")}</td>`
          + `<td>${fmt(soc, 1, usePct ? " %" : " MJ")}</td>`
          + `<td style="color:${stateColor(t.state?.[index])}">${data.stateLabels[t.state?.[index]] || DASH}</td></tr>`;
      }).join("");
      return `<div class="tip-title">${Math.round(reference.trace.distance[index])} m</div>`
        + `<table class="tip-table"><tr><th></th><th>vel</th><th>gas</th><th>MGU-K</th>`
        + `<th>${usePct ? "SoC" : "ES"}</th><th>estado</th></tr>${rows}</table>`;
    },
  };
}

/* ---------- Waterfall ---------- */
function waterfallCard(data, drivers, trackChart) {
  const d = drivers[0];
  const b = d.balance;
  const specFor = (driver) => {
    const bal = driver.balance;
    const steps = [{ label: "ES inicio", value: bal.startMj ?? 0, kind: "start", color: "#7f8794" }];
    for (const [key, label] of SOURCE_ORDER) {
      const value = bal.bySource?.[key];
      if (!isNum(value) || value < 0.005) continue;
      steps.push({ label, value, kind: "rise", color: stateColor(key) });
    }
    steps.push({ label: "Despliegue", value: bal.deployedMj, kind: "fall", color: STATE_COLORS.DEPLOY });
    steps.push({ label: "ES final", value: bal.endMj ?? 0, kind: "end", color: "#7f8794" });
    return waterfallSpec({
      steps,
      unit: "MJ",
      format: (v) => v.toFixed(2),
      note: bal.closes
        ? `Cierra: residual ${Math.abs(bal.residualMj ?? 0).toFixed(3)} MJ`
        : `NO cierra: residual ${(bal.residualMj ?? 0).toFixed(3)} MJ — modelo de baja confianza`,
      tooltip: (p) => `<div class="tip-title">${p.label}</div>${(p.delta ?? p.to).toFixed(3)} MJ`,
    });
  };

  const card = chartCard({
    id: "energy-waterfall",
    title: `Balance energético · ${d.driver}`,
    exportTitle: `Balance energético · ${d.driver} V${d.lap}`,
    meta: [`Vuelta ${d.lap}`, b.closes ? "cierra" : "no cierra", "ESTIMADO"],
    filename: `waterfall-${d.driver}`,
    context: exportContext,
    methodology: data.methodology,
    note: "Inicio + recuperada − desplegada = final. Si el residual no es cero, la "
      + "contabilidad no cuadra y el modelo se marca de baja confianza.",
    csv: () => [{
      piloto: d.driver, vuelta: d.lap,
      es_inicio_mj: b.startMj, es_final_mj: b.endMj,
      recuperada_mj: b.recoveredMj, desplegada_mj: b.deployedMj,
      residual_mj: b.residualMj,
      ...Object.fromEntries(SOURCE_ORDER.map(([k, l]) => [`rec_${l.toLowerCase().replace(/\W+/g, "_")}_mj`, b.bySource?.[k]])),
    }],
  });
  const host = el("div.chart");
  card.setBody(host);
  card.setChart(trackChart(createChart(host, specFor(d))), () => specFor(d));
  return card.node;
}

/* ---------- Recovery breakdown ---------- */
function breakdownCard(data, drivers, trackChart) {
  const ui = { unit: "mj" };
  const card = chartCard({
    id: "energy-breakdown",
    title: "Energía recuperada por origen",
    meta: [`${drivers.length} coche(s)`, "ESTIMADO"],
    filename: "recuperacion-origen",
    context: exportContext,
    methodology: data.methodology,
    note: "Los estados son mutuamente excluyentes, así que las partes suman exactamente el "
      + "total recuperado. No hay doble contabilidad.",
    csv: () => drivers.map((d) => ({
      piloto: d.driver, total_mj: d.recovery.totalMj,
      ...Object.fromEntries(SOURCE_ORDER.map(([k, l]) => [l, d.recovery.bySource?.[k]])),
    })),
  });

  const spec = () => {
    const rows = drivers.map((d) => {
      const total = d.recovery.totalMj || 1;
      return {
        id: d.driver, label: d.driver,
        sublabel: `${(d.recovery.totalMj ?? 0).toFixed(2)} MJ`,
        color: d.color, available: true,
        parts: SOURCE_ORDER.map(([key]) => ({
          key,
          value: ui.unit === "mj"
            ? (d.recovery.bySource?.[key] ?? 0) / total * 100
            : (d.recovery.bySource?.[key] ?? 0) / total * 100,
        })),
      };
    });
    return stackedSpec({
      rows,
      segments: SOURCE_ORDER.map(([key, label]) => ({ key, label, color: stateColor(key) })),
      format: (v) => `${v.toFixed(1)} %`,
      tooltip: (p) => `<div class="tip-title">${p.label || ""}</div>${(p.value ?? 0).toFixed(1)} %`,
    });
  };

  const host = el("div.chart");
  card.setBody(host);
  card.setChart(trackChart(createChart(host, spec())), spec);
  return card.node;
}

/* ---------- Track maps: energy flow and clipping ---------- */
function mapCard(data, drivers, ui, rerender, trackChart) {
  const d = drivers.find((x) => x.map) || drivers[0];
  if (!d?.map) return null;

  const modeControl = segmented({
    label: "Modo",
    options: [
      { value: "energy", label: "Energía" },
      { value: "clipping", label: "Clipping" },
    ],
    value: ui.mapMode,
    onChange: (v) => { ui.mapMode = v; rerender(); },
  });

  const CLIP_ONLY = new Set(["CLIPPING", "SUPERCLIPPING", "REGULATORY_TAPER"]);
  const spec = () => trackMapSpec({
    x: d.map.x, y: d.map.y,
    corners: data.corners,
    colorAt: (i) => {
      const st = d.map.state[i];
      if (ui.mapMode === "clipping") return CLIP_ONLY.has(st) ? stateColor(st) : "#2a2e35";
      return stateColor(st);
    },
    caption: ui.mapMode === "clipping"
      ? `${d.driver} · sólo clipping, superclipping y recorte reglamentario`
      : `${d.driver} · estado energético`,
    tooltip: ({ index }) => `<div class="tip-title">${Math.round(d.map.distance[index])} m</div>`
      + `<table class="tip-table">`
      + `<tr><th>Velocidad</th><td>${fmt(d.map.speed[index], 0, " km/h")}</td></tr>`
      + `<tr><th>MGU-K</th><td>${fmt(d.map.mgukKw[index], 0, " kW")}</td></tr>`
      + `<tr><th>Estado</th><td style="color:${stateColor(d.map.state[index])}">`
      + `${data.stateLabels[d.map.state[index]] || DASH}</td></tr></table>`,
  });

  const items = ui.mapMode === "clipping"
    ? [["CLIPPING", "Clipping"], ["SUPERCLIPPING", "Superclipping"], ["REGULATORY_TAPER", "Recorte reglamentario"]]
    : SOURCE_ORDER.slice(0, 5).concat([["DEPLOY", "Despliegue"], ["REGULATORY_TAPER", "Recorte reglam."], ["CLIPPING", "Clipping"]]);

  const card = chartCard({
    id: "energy-map",
    title: ui.mapMode === "clipping" ? "Dónde aparece el clipping" : "Mapa energético del circuito",
    exportTitle: ui.mapMode === "clipping"
      ? `Clipping en pista · ${d.driver}` : `Energía en pista · ${d.driver}`,
    meta: [d.driver, `Vuelta ${d.lap}`, "ESTIMADO"],
    controls: [modeControl, legend(items.map(([key, label]) => ({ label, color: stateColor(key) })))],
    filename: `mapa-energia-${d.driver}`,
    context: exportContext,
    methodology: data.methodology,
    note: "El recorte reglamentario es dónde el artículo C5.2.8 baja el techo por velocidad. "
      + "El clipping es dónde el coche despliega menos de lo que despliega él mismo en el "
      + "resto de la vuelta a la misma velocidad y marcha.",
    csv: () => d.map.x.map((x, i) => ({
      distancia_m: d.map.distance[i], x, y: d.map.y[i],
      velocidad_kmh: d.map.speed[i], mguk_kw: d.map.mgukKw[i], estado: d.map.state[i],
    })),
  });
  const host = el("div.chart");
  card.setBody(host);
  card.setChart(trackChart(createChart(host, spec())), spec);
  return card.node;
}

/* ---------- Per-sector table ---------- */
function sectorCard(data, drivers) {
  const withSectors = drivers.filter((d) => (d.sectors || []).length);
  if (!withSectors.length) return null;
  const labels = withSectors[0].sectors.map((s) => s.label);

  const head = ["Piloto", ...labels.flatMap((l) => [`${l} desp.`, `${l} recup.`]), "SoC final"];
  const rows = withSectors.map((d) => [
    el("td.driver", { style: { color: readable(d.color) } }, d.driver),
    ...d.sectors.flatMap((s) => [fmtMj(s.deployMj), fmtMj(s.recoverMj)]),
    fmtPct(d.soc.endPct),
  ]);

  return chartCard({
    id: "energy-sectors",
    title: "Energía por sector",
    meta: ["ESTIMADO", `${withSectors.length} coche(s)`],
    filename: "energia-por-sector",
    context: exportContext,
    methodology: data.methodology,
    csv: () => withSectors.flatMap((d) => d.sectors.map((s) => ({
      piloto: d.driver, sector: s.label, desplegada_mj: s.deployMj,
      recuperada_mj: s.recoverMj, soc_mj: s.socMj, soc_pct: s.socPct,
    }))),
  })
    .setBody(dataTable({ head, rows }))
    .setTableExport(() => ({
      head: head.map((h, i) => ({ label: h, align: i === 0 ? "left" : "right" })),
      rows: withSectors.map((d) => ({
        accent: d.color,
        cells: [
          { text: d.driver, bold: true, color: d.color },
          ...d.sectors.flatMap((s) => [{ text: fmtMj(s.deployMj) }, { text: fmtMj(s.recoverMj) }]),
          { text: fmtPct(d.soc.endPct) },
        ],
      })),
    }))
    .node;
}

/* ---------- Model card: what it was calibrated on, and how well ---------- */
function modelCard(data) {
  const model = data.model || {};
  const cals = Object.entries(model.calibrations || {});
  const d = data.drivers.find((x) => x.available);

  const rows = cals.map(([team, c]) => [
    el("td.driver", {}, team),
    isNum(c.cdaEff) ? c.cdaEff.toFixed(3) : DASH,
    `${(c.cdaLow ?? 0).toFixed(2)} – ${(c.cdaHigh ?? 0).toFixed(2)}`,
    Object.entries(c.perDriver || {}).map(([k, v]) => `${k} ${v.toFixed(2)}`).join(" · ") || DASH,
    isNum(c.residualMj) ? `${c.residualMj.toFixed(3)} MJ` : DASH,
    isNum(c.holdoutResidualMj) ? `${c.holdoutResidualMj.toFixed(3)} MJ` : DASH,
    c.identified ? "sí" : "no",
  ]);

  const detail = d ? el("div.model-detail",
    el("p.micro", {}, `Residual del modelo en ${d.driver}: simulación libre `
      + `RMSE ${fmt(d.residual.freeRmseKmh, 1, " km/h")}, `
      + `energía que el reglamento no permite ${fmt(d.residual.shortfallMj, 3, " MJ")} `
      + `(${pct((d.residual.shortfallShare ?? 0) * 100)}). `
      + `Frenos de fricción ${fmt(d.residual.frictionBrakeMj, 2, " MJ")} — esa energía NO se recupera.`),
    el("p.micro", {}, (model.notes || []).join(" "))) : null;

  return chartCard({
    id: "energy-model",
    title: "Calibración del modelo",
    meta: [`v${model.modelVersion}`, `reglamento ${model.regulation?.version}`,
      `calibrado en ${model.calibrationSession || DASH}`],
    filename: "calibracion-modelo",
    context: exportContext,
    note: "El área resistiva efectiva NO es un área aerodinámica: absorbe también el error "
      + "del mapa del ICE, con el que está confundida. Se publica porque es el supuesto del "
      + "que depende todo lo demás.",
    csv: () => cals.map(([team, c]) => ({ equipo: team, ...c })),
  })
    .setBody(
      dataTable({
        head: ["Equipo", "Área resistiva ef. (m²)", "Rango", "Por coche",
          "Residual ajuste", "Residual validación", "Identificado"],
        rows,
      }),
      detail)
    .setTableExport(() => ({
      head: ["Equipo", "Área ef.", "Rango", "Por coche", "Ajuste", "Validación", "Ident."],
      rows: cals.map(([team, c]) => ({
        cells: [
          { text: team, bold: true, mono: false },
          { text: isNum(c.cdaEff) ? c.cdaEff.toFixed(3) : DASH },
          { text: `${(c.cdaLow ?? 0).toFixed(2)}–${(c.cdaHigh ?? 0).toFixed(2)}` },
          { text: Object.entries(c.perDriver || {}).map(([k, v]) => `${k} ${v.toFixed(2)}`).join(" ") },
          { text: isNum(c.residualMj) ? c.residualMj.toFixed(3) : DASH },
          { text: isNum(c.holdoutResidualMj) ? c.holdoutResidualMj.toFixed(3) : DASH },
          { text: c.identified ? "sí" : "no" },
        ],
      })),
      message: "Calibrado exigiendo que la vuelta cierre energéticamente. Se ajusta en unas "
        + "vueltas y se valida en otras.",
    }))
    .node;
}

/* ========================================================================== */
/* Race / long-run mode: how the strategy moves through a stint                */
/* ========================================================================== */
async function loadRaceEvolution(slot, trackChart) {
  mount(slot, loadingCard("Evolución energética por vuelta"));
  let data;
  try {
    data = await api.energyRace(state.base, "", 24);
  } catch (error) {
    mount(slot, plainCard("Evolución energética por vuelta",
      emptyState("No disponible", error.message)));
    return;
  }
  const ui = { metric: "socEndPct" };
  const wrap = el("div");
  mount(slot, wrap);
  const render = () => mount(wrap,
    evolutionCard(data, ui, render, trackChart),
    evolutionTable(data));
  render();
}

const EVOLUTION_METRICS = {
  socEndPct: { label: "SoC final", axis: "Estado del ES al cruzar la línea (%)", format: (v) => `${v.toFixed(0)} %` },
  socMinPct: { label: "SoC mínimo", axis: "Punto más bajo del ES en la vuelta (%)", format: (v) => `${v.toFixed(0)} %` },
  deployMj: { label: "Desplegada", axis: "Energía desplegada por vuelta (MJ)", format: (v) => `${v.toFixed(2)} MJ` },
  recoverMj: { label: "Recuperada", axis: "Energía recuperada por vuelta (MJ)", format: (v) => `${v.toFixed(2)} MJ` },
  clippingPct: { label: "Clipping", axis: "% del tiempo de vuelta en clipping", format: (v) => `${v.toFixed(1)} %` },
  superclipPct: { label: "Superclipping", axis: "% del tiempo de vuelta en superclipping", format: (v) => `${v.toFixed(1)} %` },
};

function evolutionCard(data, ui, rerender, trackChart) {
  const metric = EVOLUTION_METRICS[ui.metric];
  const spec = () => linesSpec({
    series: data.drivers.map((d) => ({
      id: d.driver, label: d.driver, color: d.color, styleIndex: d.styleIndex,
      points: d.laps.filter((l) => l.available && isNum(l[ui.metric]))
        .map((l) => ({ x: l.lap, y: l[ui.metric], payload: { ...l, driver: d.driver } })),
    })),
    xLabel: "Vuelta", yLabel: metric.axis,
    format: metric.format, labelEnds: true,
    tooltip: (p) => `<div class="tip-title">${p.payload?.driver || ""} · V${p.payload?.lap}</div>`
      + `<table class="tip-table">`
      + `<tr><th>${metric.label}</th><td>${metric.format(p.y)}</td></tr>`
      + `<tr><th>Confianza</th><td>${CONFIDENCE_LABEL[p.payload?.confidence] || DASH}</td></tr></table>`,
  });

  const card = chartCard({
    id: "energy-evolution",
    title: `Evolución por vuelta · ${metric.label}`,
    meta: [`${data.drivers.length} coche(s)`, "ESTIMADO"],
    controls: [segmented({
      label: "Métrica",
      options: Object.entries(EVOLUTION_METRICS).map(([value, m]) => ({ value, label: m.label })),
      value: ui.metric,
      onChange: (v) => { ui.metric = v; rerender(); },
    })],
    filename: `evolucion-${ui.metric}`,
    context: exportContext,
    methodology: data.methodology,
    note: "Una vuelta dice lo que hizo un piloto una vez. Una tanda dice lo que estaba "
      + "haciendo el equipo, y un cambio de patrón a mitad es la parte interesante.",
    csv: () => data.drivers.flatMap((d) => d.laps.map((l) => ({ piloto: d.driver, ...l }))),
  });
  const host = el("div.chart");
  card.setBody(host);
  card.setChart(trackChart(createChart(host, spec())), spec);
  return card.node;
}

function evolutionTable(data) {
  const rows = data.drivers.flatMap((d) => d.laps.filter((l) => l.available).map((l) => [
    el("td.driver", { style: { color: readable(d.color) } }, d.driver),
    l.lap, l.lapTime || DASH, l.compound || DASH,
    fmtPct(l.socStartPct), fmtPct(l.socEndPct), fmtPct(l.socMinPct),
    fmtMj(l.deployMj), fmtMj(l.recoverMj),
    fmtMj(l.bySource?.BRAKING_REGEN), fmtMj(l.bySource?.LIFT_COAST_REGEN),
    fmtMj(l.bySource?.SUPERCLIPPING),
    fmtPct(l.clippingPct), fmtPct(l.superclipPct),
    CONFIDENCE_LABEL[l.confidence] || DASH,
  ]));
  const head = ["Piloto", "V", "Tiempo", "Comp.", "SoC ini", "SoC fin", "SoC mín",
    "Desp.", "Recup.", "Frenada", "Lift", "Superclip", "Clip %", "Superclip %", "Conf."];

  return chartCard({
    id: "energy-evolution-table",
    title: "Vuelta a vuelta",
    meta: [`${rows.length} vueltas`, "ESTIMADO"],
    filename: "energia-vuelta-a-vuelta",
    context: exportContext,
    methodology: data.methodology,
    csv: () => data.drivers.flatMap((d) => d.laps.map((l) => ({ piloto: d.driver, ...l }))),
  })
    .setBody(dataTable({ head, rows }))
    .setTableExport(() => ({
      head: head.map((h, i) => ({ label: h, align: i === 0 ? "left" : "right" })),
      rows: data.drivers.flatMap((d) => d.laps.filter((l) => l.available).map((l) => ({
        accent: d.color,
        cells: [
          { text: d.driver, bold: true, color: d.color },
          { text: String(l.lap) }, { text: l.lapTime || DASH }, { text: l.compound || DASH },
          { text: fmtPct(l.socStartPct) }, { text: fmtPct(l.socEndPct) }, { text: fmtPct(l.socMinPct) },
          { text: fmtMj(l.deployMj) }, { text: fmtMj(l.recoverMj) },
          { text: fmtMj(l.bySource?.BRAKING_REGEN) }, { text: fmtMj(l.bySource?.LIFT_COAST_REGEN) },
          { text: fmtMj(l.bySource?.SUPERCLIPPING) },
          { text: fmtPct(l.clippingPct) }, { text: fmtPct(l.superclipPct) },
          { text: CONFIDENCE_LABEL[l.confidence] || DASH },
        ],
      }))),
    }))
    .node;
}

/* ========================================================================== */
/* Session ranking                                                            */
/* ========================================================================== */
async function loadRanking(slot, trackChart) {
  mount(slot, loadingCard("Ranking energético"));
  let data;
  try {
    data = await api.energyRanking(state.base);
  } catch (error) {
    mount(slot, plainCard("Ranking energético", emptyState("No disponible", error.message)));
    return;
  }
  const usable = data.drivers.filter((d) => d.available);
  if (!usable.length) {
    mount(slot, plainCard("Ranking energético",
      emptyState("Sin estimaciones", "Ninguna vuelta de esta sesión soporta el modelo.")));
    return;
  }

  const ui = { metric: "clippingPct" };
  const wrap = el("div");
  mount(slot, wrap);
  const render = () => mount(wrap, rankingCard(data, usable, ui, render, trackChart),
    fingerprintCard(data, usable, trackChart));
  render();
}

const RANK_METRICS = {
  clippingPct: {
    label: "Clipping", axis: "% del tiempo de vuelta en clipping",
    format: (v) => `${v.toFixed(1)} %`, lower: true,
    lede: "Cuánto de la vuelta pasa desplegando menos de lo que ese mismo coche despliega "
      + "en el resto de la vuelta a la misma velocidad y marcha.",
  },
  superclipPct: {
    label: "Superclipping", axis: "% del tiempo de vuelta en superclipping",
    format: (v) => `${v.toFixed(1)} %`, lower: false,
    lede: "Recuperar energía manteniendo el acelerador a fondo, típicamente al final de una recta.",
  },
  superclipMj: {
    label: "Superclip MJ", axis: "Energía recuperada en superclipping (MJ)",
    format: (v) => `${v.toFixed(2)} MJ`, lower: false,
    lede: "Cuánta energía entra por esa vía en una vuelta.",
  },
  recoveredMj: {
    label: "Recuperada", axis: "Energía recuperada por vuelta (MJ)",
    format: (v) => `${v.toFixed(2)} MJ`, lower: false,
    lede: "Total recuperado. Es la mitad mejor determinada del modelo: la limita el "
      + "reglamento, no los supuestos.",
  },
  deployedMj: {
    label: "Desplegada", axis: "Energía desplegada por vuelta (MJ)",
    format: (v) => `${v.toFixed(2)} MJ`, lower: false,
    lede: "Total desplegado. Depende más de los supuestos que la recuperación: mira la banda.",
  },
  taperPct: {
    label: "Recorte reglam.", axis: "% del tiempo bajo el recorte del artículo C5.2.8",
    format: (v) => `${v.toFixed(1)} %`, lower: false,
    lede: "Dónde el reglamento baja el techo del MGU-K por velocidad. Esto es OFICIAL, no estimado.",
  },
};

function rankingCard(data, drivers, ui, rerender, trackChart) {
  const metric = RANK_METRICS[ui.metric];
  const sorted = [...drivers].sort((a, b) =>
    (metric.lower ? 1 : -1) * ((a[ui.metric] ?? 0) - (b[ui.metric] ?? 0)));

  const spec = () => rankingSpec({
    rows: sorted.map((d) => ({
      id: d.driver, label: d.driver, sublabel: d.team,
      color: d.color, styleIndex: d.styleIndex,
      value: d[ui.metric],
      payload: d,
    })),
    format: metric.format,
    axisLabel: metric.axis,
    zeroBased: true,
    tooltip: (p) => `<div class="tip-title">${p.label}</div>`
      + `<table class="tip-table">`
      + `<tr><th>${metric.label}</th><td>${metric.format(p.value ?? 0)}</td></tr>`
      + `<tr><th>Vuelta</th><td>${p.payload.lap} · ${p.payload.lapTime}</td></tr>`
      + `<tr><th>Confianza</th><td>${CONFIDENCE_LABEL[p.payload.confidence]}</td></tr></table>`,
  });

  const card = chartCard({
    id: "energy-ranking",
    title: `Ranking · ${metric.label}`,
    exportTitle: `${metric.label} · ${data.sessionLabel || ""}`.trim(),
    meta: [`${sorted.length} pilotos`, "mejor vuelta de cada uno",
      ui.metric === "taperPct" ? "OFICIAL" : "ESTIMADO"],
    controls: [segmented({
      label: "Métrica",
      options: Object.entries(RANK_METRICS).map(([value, m]) => ({ value, label: m.label })),
      value: ui.metric,
      onChange: (v) => { ui.metric = v; rerender(); },
    })],
    filename: `ranking-${ui.metric}`,
    context: exportContext,
    methodology: data.methodology,
    note: metric.lede,
    csv: () => sorted.map((d) => ({
      piloto: d.driver, equipo: d.team, vuelta: d.lap, tiempo: d.lapTime,
      desplegada_mj: d.deployedMj, recuperada_mj: d.recoveredMj,
      clipping_pct: d.clippingPct, superclipping_pct: d.superclipPct,
      superclip_mj: d.superclipMj, recorte_pct: d.taperPct,
      soc_final_pct: d.socEndPct, confianza: d.confidence,
    })),
  });
  const host = el("div.chart");
  card.setBody(host);
  card.setChart(trackChart(createChart(host, spec())), spec);
  return card.node;
}

/* ---------- Energy strategy fingerprint ---------- */
function fingerprintCard(data, drivers, trackChart) {
  const spec = () => stackedSpec({
    rows: drivers.map((d) => {
      const total = Object.values(d.states || {}).reduce((a, b) => a + (b || 0), 0) || 1;
      return {
        id: d.driver, label: d.driver, sublabel: d.team,
        color: d.color, available: true,
        parts: FINGERPRINT.map(([key]) => ({ key, value: (d.states?.[key] ?? 0) / total * 100 })),
      };
    }),
    segments: FINGERPRINT.map(([key, label]) => ({ key, label, color: stateColor(key) })),
    format: (v) => `${v.toFixed(1)} %`,
    tooltip: (p) => `<div class="tip-title">${p.label || ""}</div>${(p.value ?? 0).toFixed(1)} % de la vuelta`,
  });

  const card = chartCard({
    id: "energy-fingerprint",
    title: "Huella de gestión energética",
    meta: [`${drivers.length} pilotos`, "% del tiempo de vuelta", "ESTIMADO"],
    filename: "huella-energetica",
    context: exportContext,
    methodology: data.methodology,
    note: "Cada vuelta repartida en estados mutuamente excluyentes. Dos coches con el mismo "
      + "tiempo pueden llegar por caminos energéticos muy distintos, y esta es la forma de verlo.",
    csv: () => drivers.map((d) => ({ piloto: d.driver, equipo: d.team, ...d.states })),
  });
  const host = el("div.chart");
  card.setBody(host);
  card.setChart(trackChart(createChart(host, spec())), spec);
  return card.node;
}

const FINGERPRINT = [
  ["DEPLOY", "Despliegue"],
  ["REGULATORY_TAPER", "Recorte reglam."],
  ["CLIPPING", "Clipping"],
  ["SUPERCLIPPING", "Superclipping"],
  ["BRAKING_REGEN", "Frenada"],
  ["LIFT_COAST_REGEN", "Lift & coast"],
  ["PARTIAL_THROTTLE_REGEN", "Gas parcial"],
  ["OTHER_REGEN", "Otra"],
  ["NEUTRAL", "Neutro"],
];

/* ========================================================================== */
/* Helpers                                                                    */
/* ========================================================================== */
const fmt = (v, digits = 1, suffix = "") => (isNum(v) ? `${v.toFixed(digits)}${suffix}` : DASH);
const fmtMj = (v) => (isNum(v) ? v.toFixed(2) : DASH);
const fmtPct = (v) => (isNum(v) ? `${v.toFixed(1)} %` : DASH);

function traceCsv(drivers) {
  const rows = [];
  for (const d of drivers) {
    const t = d.trace;
    if (!t?.distance) continue;
    for (let i = 0; i < t.distance.length; i++) {
      rows.push({
        piloto: d.driver, vuelta: d.lap,
        distance: t.distance[i], time: t.time?.[i], speed: t.speed?.[i],
        throttle: t.throttle?.[i], brake: t.brake?.[i], gear: t.gear?.[i],
        MGUK_est_kw: t.mgukKw?.[i],
        deploy_ceiling_kw: t.deployCeilingKw?.[i],
        SoC_est_pct: t.socPct?.[i], SoC_est_mj: t.socMj?.[i],
        SoC_delta_mj: t.socDeltaMj?.[i],
        energy_state: t.state?.[i],
        confidence: d.confidence.level,
      });
    }
  }
  return rows;
}

export function loadingCard(title) {
  return el("section.card",
    el("header.card-head", el("div.head-text", el("h3", {}, title))),
    el("div.card-body", el("div.skeleton", { style: { height: "260px" } })));
}

function plainCard(title, body) {
  const card = chartCard({ id: "energy-empty", title, context: exportContext });
  card.setBody(body);
  return card.node;
}
