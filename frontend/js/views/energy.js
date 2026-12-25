/* ==========================================================================
   ENERGY — estimated 2026 energy and ERS management
   --------------------------------------------------------------------------
   Nothing in this section is measured. The public feed publishes no state of
   charge, no MGU-K power, no MGU-K or ICE torque, no brake-by-wire request and
   no friction/regen split, so every number here is the output of a model — and
   the section is built so that a reader cannot mistake one for the other.

   Three rules run through all of it.

   The REGULATION is not an estimate. Article C5.2.8 makes the deployment
   ceiling a closed-form function of car speed and the speed is measured, so
   "the ceiling here was 200 kW" is exact. It is drawn behind the estimate, in
   its own colour, and labelled OFFICIAL.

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
import { driverSummary, energyLead } from "../energyStory.js";
import { energyRulesCard } from "./energyRules.js";
import { linesSpec } from "../charts/lines.js";
import { DASH, num, pct, isNum, readable } from "../format.js";

const ESTIMATE_NOTE =
  "ESTIMATED. The public feed publishes no SoC and no MGU-K power: they are modelled from "
  + "the car's dynamics and the limits of the 2026 regulations.";

/* The order recovery sources are always shown in, so two charts never disagree
   about which colour means braking. */
const MAX_ENERGY_DRIVERS = 4;
const LAP_RULE_LABEL = { fastest: "BEST", representative: "REPRESENTATIVE", manual: "MANUAL" };

const SOURCE_ORDER = [
  ["BRAKING_REGEN", "Braking"],
  ["LIFT_COAST_REGEN", "Lift & coast"],
  ["PARTIAL_THROTTLE_REGEN", "Partial throttle"],
  ["SUPERCLIPPING", "Superclipping"],
  ["OTHER_REGEN", "Other"],
  ["SUB_THRESHOLD", "Below threshold"],
];

const CONFIDENCE_LABEL = { HIGH: "high", MEDIUM: "medium", LOW: "low", NONE: "no confidence" };

export async function renderEnergy(root, { trackChart }) {
  mount(root,
    el("div.section-head",
      el("div",
        el("h2", {}, "Energy"),
        el("p.lede", {}, "Where each car uses its battery, where it recharges and where it runs "
          + "short. Teams publish none of this: it is ESTIMATED from speed, throttle and brake.")),
      el("div.rule")));

  const regSlot = el("div");
  const detailSlot = el("div");
  const raceSlot = el("div");
  const rankSlot = el("div");
  const tabsSlot = el("div.energy-tabs");
  const selectorSlot = el("div");
  const rulesSlot = el("div", regSlot, energyRulesCard());

  /* One question per tab. The slots stay in the page and are only hidden, so a
     result that lands while another tab is open is there when it is opened. */
  const showTab = (tab) => {
    energyTab = tab;
    detailSlot.hidden = !DETAIL_TABS.has(tab);
    raceSlot.hidden = tab !== "race";
    rankSlot.hidden = tab !== "field";
    rulesSlot.hidden = tab !== "rules";
    selectorSlot.hidden = !DETAIL_TABS.has(tab);
    detailSlot.dispatchEvent(new CustomEvent("energytab"));
  };
  if (energyTab === "race" && state.kind !== "race") energyTab = "summary";
  mount(tabsSlot, segmented({
    options: [
      { value: "summary", label: "Summary" },
      { value: "track", label: "On track" },
      { value: "balance", label: "Balance" },
      ...(state.kind === "race" ? [{ value: "race", label: "Lap by lap" }] : []),
      { value: "field", label: "All drivers" },
      { value: "model", label: "Model" },
      { value: "rules", label: "Rules" },
    ],
    value: energyTab,
    onChange: showTab,
  }));
  root.append(tabsSlot, selectorSlot, detailSlot, raceSlot, rankSlot, rulesSlot);
  detailSlot.selectorSlot = selectorSlot;
  showTab(energyTab);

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
  // default: "Open in Energy" has to mean THIS lap, not this driver's best.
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
  const button = el("button.btn.btn-primary", { type: "button" }, "Rank the field");
  const status = el("span.micro", {}, "Solves the model for the whole grid; it takes considerably longer than one lap.");
  const card = plainCard("Energy ranking", el("div.ranking-launch", button, status));
  mount(host, card);
  mount(slot, host);

  button.addEventListener("click", async () => {
    button.disabled = true;
    mount(status.parentElement, el("span.spinner", { "aria-hidden": "true" }),
      el("span.micro", { role: "status" }, "Computing the grid ranking…"));
    try {
      await loadRanking(host, trackChart);
    } catch (error) {
      // Contained on purpose: a failed ranking must leave the selected-lap
      // analysis exactly as it was.
      mount(host, plainCard("Energy ranking",
        emptyState("Not available", error.message)));
      return;
    }
    // A ranking that resolves after the session changed is stale and is dropped
    // rather than painted over whatever is on screen now.
    if (token !== rankingToken) mount(host, el("div"));
  });
}

/* ========================================================================== */
/* The regulation card — what is OFFICIAL before anything is estimated          */
/* ========================================================================== */
function regulationCard(card) {
  if (!card) return null;
  const rows = card.rows.map((r) => el("div.reg-row",
    el("span.reg-label", {}, r.label),
    el("span.reg-value", { class: r.known ? "reg-value" : "reg-value reg-unknown" }, r.text),
    el("span.reg-art", { title: r.note }, r.article)));

  return chartCard({
    id: "energy-regulation",
    title: "Energy regulations",
    meta: [card.source, `${card.session} session`],
    filename: "reglamento-energia",
    context: exportContext,
    note: "A limit the FIA sets per competition and does not publish is shown as a range, "
      + "never as a number.",
  })
    .setBody(
      el("div.reg-grid", rows),
      el("div.reg-notes", (card.notes || []).map((n) => el("p.micro", {}, n))))
    .setTableExport(() => ({
      head: ["Limit", "Value", "Article"],
      rows: card.rows.map((r) => ({
        cells: [{ text: r.label, mono: false }, { text: r.text, bold: true },
          { text: r.article }],
      })),
      message: "2026 FIA regulations · Section C [Technical] and Section B [Sporting].",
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

/* The open tab outlives a change of driver, lap or session. */
let energyTab = "summary";
let pickerOpen = false;
const DETAIL_TABS = new Set(["summary", "track", "balance", "model"]);

/* Bumped whenever an Energy page is built, so a slow ranking cannot land on a
   later session's page. */
let rankingToken = 0;

async function loadDetail(slot, regSlot, trackChart, roster) {
  mount(slot, loadingCard("Energy management"));
  const spec = energySel.picks
    .map((abbr) => (energySel.rule === "manual" && energySel.manual.get(abbr)
      ? `${abbr}:${energySel.manual.get(abbr)}`
      : abbr))
    .join(",");
  let data;
  try {
    data = await api.energy(state.base, spec, energySel.rule);
  } catch (error) {
    mount(slot, plainCard("Energy management", emptyState("Not available", error.message)));
    return;
  }

  mount(regSlot, regulationCard(data.regulationCard));

  const available = data.drivers.filter((d) => d.available);
  if (!available.length) {
    mount(slot, plainCard("Energy management",
      emptyState("Cannot be estimated",
        data.drivers.map((d) => `${d.driver}: ${d.reason || "no data"}`).join(" · "))));
    return;
  }

  const ui = {
    unit: "pct",
    focus: available.map((d) => d.driver),
    mapMode: "energy",
  };
  const wrap = el("div");
  mount(slot, wrap);

  mount(slot.selectorSlot || el("div"),
    energySelectorCard(roster, data, () => loadDetail(slot, regSlot, trackChart, roster)));

  const cards = {
    summary: () => [summaryCards(data, available)],
    track: () => [traceCard(data, available, ui, render, trackChart),
      mapCard(data, available, ui, render, trackChart)],
    balance: () => [waterfallCard(data, available, trackChart),
      breakdownCard(data, available, trackChart), sectorCard(data, available)],
    model: () => [socSemanticsCard(data, available), modelCard(data)],
  };
  // Only the open tab is drawn: a chart built while hidden has no width.
  let drawn = null;
  const render = () => {
    if (!cards[energyTab]) return;
    drawn = energyTab;
    mount(wrap, ...cards[energyTab]());
  };
  if (slot.onTab) slot.removeEventListener("energytab", slot.onTab);
  slot.onTab = () => { if (energyTab !== drawn) render(); };
  slot.addEventListener("energytab", slot.onTab);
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
        : `${entry.driver} · not available — ${entry.reason}`,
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
    label: "Lap",
    options: [
      { value: "fastest", label: "Best" },
      { value: "representative", label: "Representative" },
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
        "aria-label": `Manual lap for ${abbr}`,
        onchange: (event) => { energySel.manual.set(abbr, Number(event.target.value)); rerender(); },
      }, laps.map((lap) => el("option", {
        value: lap.lap, selected: lap.lap === energySel.manual.get(abbr),
      }, `L${lap.lap}${lap.time ? ` · ${lap.time}` : ""}`)));
      return el("label.energy-manual", el("span.micro", {}, abbr), select);
    })
    : [];

  const unavailable = drivers.filter((d) => !d.available);

  const card = chartCard({
    id: "energy-selection",
    title: "Driver and lap",
    filename: "seleccion-energia",
    context: () => exportContext(),
    methodology: roster?.methodology,
  });
  card.setBody(
    // The exact identity the model actually ran on, so the page can never show
    // one lap's number above another lap's analysis.
    el("div.energy-laprefs", analysed.map((d) => el("div.energy-lapref",
      el("span.bar", { style: { background: d.color || "#666" } }),
      el("strong", {}, d.driver),
      el("span.mono", {}, `L${d.lap}`),
      el("span.micro", {}, d.lapTime || DASH),
      el("span.tag", {}, LAP_RULE_LABEL[d.selectionRule] || d.selectionRule || "")))),
    // Folded once chosen: the answer matters more than the picker, above all
    // on a phone. It stays open while the reader is using it.
    el("details.energy-change", {
      open: pickerOpen, ontoggle: (event) => { pickerOpen = event.currentTarget.open; },
    },
    el("summary", {}, "Change drivers or lap"),
    el("div.energy-drivers", {}, drivers.map(chip)),
    el("div.energy-rule", {}, ruleControl, ...manualControls)),
    unavailable.length
      ? el("p.micro.energy-unavailable", {},
        `${unavailable.length} driver(s) without enough data: `
        + unavailable.map((d) => `${d.driver} (${d.reason})`).join(" · "))
      : null);
  card.setMeta([
    `${roster?.availableCount ?? analysed.length} of ${drivers.length || analysed.length} available`,
    `minimum ${roster?.minSamples ?? "?"} samples`,
  ]);
  return card.node;
}

/* What the model can and cannot say about the state of charge, stated before
   any SoC number is shown. */
function socSemanticsCard(data, drivers) {
  const first = drivers[0];
  const soc = first?.soc || {};
  const windowMj = soc.windowMj ?? data.model?.windowMj;
  const rows = [
    ["Regulatory ΔSoC window", windowMj != null ? `${Number(windowMj).toFixed(2)} MJ` : DASH,
     "Article C5.2.9 — the maximum difference between the highest and lowest SoC. It is not the battery capacity."],
    ["Absolute SoC", soc.absolute
      ? `${Number(soc.startMj).toFixed(2)} MJ at the start`
      : "not observable from public data",
     soc.absolute
       ? "The window constraints pin the level on this lap."
       : (soc.absoluteReason || "The starting level is not determined by the window.")],
    // The convention the main chart is drawn against, stated where the rest of
    // the SoC vocabulary is defined rather than buried in a chart note.
    ["Estimated SoC · upper anchor", (!soc.absolute && soc.estimatedStartMj != null)
      ? `starts from ${Number(soc.estimatedStartMj).toFixed(2)} MJ`
      : (soc.absolute ? "level pinned by the constraints" : DASH),
     soc.estimatedAnchorNote
       || "The main chart draws a level in MJ; when the window does not pin the starting point, it is anchored to the highest starting level compatible with it."],
    // The four numbers that describe the anchored trajectory, together, so the
    // shape of the lap is readable without hovering the chart.
    ["Estimated excursion (start · max · min · end)",
     [soc.estimatedStartMj, soc.estimatedPeakMj, soc.estimatedMinMj, soc.estimatedEndMj]
       .every((v) => v != null)
       ? `${soc.estimatedStartMj.toFixed(2)} · ${soc.estimatedPeakMj.toFixed(2)} · `
         + `${soc.estimatedMinMj.toFixed(2)} · ${soc.estimatedEndMj.toFixed(2)} MJ`
       : DASH,
     "The maximum touches the top of the window by construction: that IS the upper anchor."],
    ["Feasible starting level",
     (soc.feasibleE0LowMj != null && soc.feasibleE0HighMj != null)
       ? `${soc.feasibleE0LowMj.toFixed(2)} – ${soc.feasibleE0HighMj.toFixed(2)} MJ`
       : DASH,
     "Any starting level inside this interval keeps the lap within the window."],
    ["Excursion over the lap", soc.spanMj != null ? `${soc.spanMj.toFixed(2)} MJ` : DASH,
     "The difference between the highest and lowest points of the modelled trace."],
  ];
  const card = chartCard({
    id: "energy-soc-semantics",
    title: "What SoC means here",
    filename: "soc-semantica",
    context: () => exportContext(),
  });
  card.setBody(
    el("div.soc-semantics", rows.map(([label, value, note]) => el("div.soc-row",
      el("span.k", {}, label),
      el("span.v", {}, value),
      el("span.n.micro", {}, note)))),
    el("div.provenance",
      el("span.tag.observed", {}, "OBSERVED DATA · FastF1"),
      el("span.micro", {}, "speed · throttle · brake · gear · RPM"),
      el("span.tag.modelled", {}, "RLO MODEL"),
      el("span.micro", {}, "MGU-K deployment · recovery · ΔSoC · feasible band")));
  card.setNote("The main chart shows an ESTIMATED SoC in MJ. The trajectory is anchored to the "
    + "highest starting level compatible with the 4 MJ regulatory window: it is an upper bound "
    + "on the reconstructed excursion, not an identified SoC. The feasible interval for that "
    + "level is published above, and ΔSoC remains available as a purely relative quantity.");
  return card.node;
}

function summaryCards(data, drivers) {
  const approx = (v, band) => (isNum(v)
    ? el("strong", {}, `${v.toFixed(1)} MJ`, isNum(band) ? el("small", {}, ` ± ${band.toFixed(1)}`) : null)
    : el("strong", {}, DASH));
  const share = (v) => el("strong", {}, isNum(v) ? `${Math.round(v)} %` : DASH);
  const row = (label, value, hint) => el("div.esum-row", { title: hint }, el("span", {}, label), value);

  const cards = drivers.map((d) => {
    const s = driverSummary(d);
    return el("div.esum",
      el("header.esum-head",
        el("span.esum-driver", { style: { color: readable(d.color) } }, d.driver),
        el("span.esum-lap", {}, `Lap ${d.lap} · ${d.lapTime || DASH}`)),
      el("div.esum-body",
        row("Energy used", approx(s.deployed, s.deployedBand), "Electrical energy sent to the wheels"),
        row("Energy recovered", approx(s.recovered, s.recoveredBand), "Electrical energy put back in the battery"),
        s.topSource ? row(`Recovered by ${s.topSource.label}`, share(s.topSource.share)) : null,
        el("div.esum-sep"),
        row("Lap with electric push", share(s.pushTime), "Share of the lap time with the motor driving the car"),
        row("Lap running short (clipping)", share(s.short), "Pushing less than this car does elsewhere at the same speed"),
        row("Lap cut by the rules (taper)", share(s.limited), "Above the speed where the rules lower the limit")),
      el("footer.esum-foot",
        el("span.badge.badge-est", {}, "ESTIMATED"),
        el("span.micro", {}, `confidence: ${CONFIDENCE_LABEL[d.confidence.level] || "?"}`)));
  });

  return chartCard({
    id: "energy-summary",
    title: "Energy summary",
    meta: [`${drivers.length} car(s)`, "per lap"],
    filename: "resumen-energia",
    context: exportContext,
    methodology: data.methodology,
    note: ESTIMATE_NOTE,
    csv: () => drivers.map((d) => ({
      driver: d.driver, lap: d.lap, time: d.lapTime,
      soc_salida_pct: d.soc.startPct, soc_min_pct: d.soc.minPct, soc_final_pct: d.soc.endPct,
      soc_absoluto: d.soc.absolute, soc_banda_pct: d.soc.bandPct,
      desplegada_mj: d.deployment.totalMj, recuperada_mj: d.recovery.totalMj,
      ...Object.fromEntries(SOURCE_ORDER.map(([k, l]) => [`rec_${l.toLowerCase().replace(/\W+/g, "_")}_mj`, d.recovery.bySource?.[k]])),
      clipping_pct: d.clipping.lapTimePct, superclipping_pct: d.superclipping.lapTimePct,
      recorte_reglamentario_pct: d.taper.lapTimePct,
      confianza: d.confidence.level,
    })),
  })
    .setBody(el("p.story-lead", {}, el("strong", {}, energyLead(drivers))),
      el("div.esum-grid", cards))
    .setTableExport(() => ({
      head: ["Driver", "SoC start", "SoC min", "SoC end", "Deployed", "Recovered",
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
      message: "ESTIMATED · SoC is the position inside the usable 4 MJ window of article "
        + "C5.2.9, not the electrochemical state of the cells.",
    }))
    .node;
}

/* ---------- SoC + MGU-K traces ---------- */
function traceCard(data, drivers, ui, rerender, trackChart) {
  const unitToggle = segmented({
    label: "Unit",
    options: [{ value: "pct", label: "%" }, { value: "mj", label: "MJ" }],
    value: ui.unit,
    onChange: (v) => { ui.unit = v; rerender(); },
  });

  const spec = () => energyTraceSpec(buildTraceOpts(data, drivers, ui));

  const card = chartCard({
    id: "energy-trace",
    title: "Estimated ES state and MGU-K power",
    exportTitle: "Estimated SoC and MGU-K",
    meta: [`${drivers.length} car(s)`, "synchronised by distance", "ESTIMATED"],
    controls: [unitToggle, legend([
      { label: "Deployment", color: STATE_COLORS.DEPLOY },
      { label: "Regulatory taper", color: STATE_COLORS.REGULATORY_TAPER },
      { label: "Clipping", color: STATE_COLORS.CLIPPING },
      { label: "Superclipping", color: STATE_COLORS.SUPERCLIPPING },
      { label: "Braking", color: STATE_COLORS.BRAKING_REGEN },
      { label: "Lift & coast", color: STATE_COLORS.LIFT_COAST_REGEN },
      { label: "Partial throttle", color: STATE_COLORS.PARTIAL_THROTTLE_REGEN },
    ])],
    filename: "soc-mguk",
    context: exportContext,
    methodology: data.methodology,
    note: "The dotted envelope behind the power trace is article C5.2.8 evaluated at the "
      + "measured speed: that is OFFICIAL. The coloured line is the estimate. SoC is drawn "
      + "as a TOTAL level in MJ; dashed when its starting point is not pinned by the "
      + "constraints, anchored to the highest one compatible with the 4 MJ window.",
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
    ? "Estimated SoC"
    : (reference.trace.socEstimatedMj
      ? "Estimated SoC · upper anchor"
      : "SoC relative to the start of the lap");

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
        unit: usePct ? "% of the 4 MJ window" : "MJ",
        h: 150,
        format: (v) => (usePct ? `${Math.round(v)}` : v.toFixed(1)),
        domain: reference.trace.socAbsolute
          ? (usePct ? [0, 100] : [0, reference.soc.windowMj || 4])
          : null,
      },
      {
        key: "mguk", kind: "power", label: "Estimated MGU-K power",
        unit: "kW · + deploys / − recovers", h: 170,
        format: (v) => `${Math.round(v)}`,
        domain: [-380, 380],
        ticks: [-350, -175, 0, 175, 350],
      },
      {
        key: "speed", kind: "line", label: "Speed", unit: "km/h", h: 90,
        format: (v) => `${Math.round(v)}`,
      },
      ...(pair ? [
        {
          key: "dsoc", kind: "line", h: 80,
          label: `Δ ES state · ${pair[0].driver} − ${pair[1].driver}`,
          unit: usePct ? "points of the window" : "MJ",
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
        + `<table class="tip-table"><tr><th></th><th>speed</th><th>throttle</th><th>MGU-K</th>`
        + `<th>${usePct ? "SoC" : "ES"}</th><th>state</th></tr>${rows}</table>`;
    },
  };
}

/* ---------- Waterfall ---------- */
function waterfallCard(data, drivers, trackChart) {
  const d = drivers[0];
  const b = d.balance;
  const specFor = (driver) => {
    const bal = driver.balance;
    const steps = [{ label: "ES start", value: bal.startMj ?? 0, kind: "start", color: "#7f8794" }];
    for (const [key, label] of SOURCE_ORDER) {
      const value = bal.bySource?.[key];
      if (!isNum(value) || value < 0.005) continue;
      steps.push({ label, value, kind: "rise", color: stateColor(key) });
    }
    steps.push({ label: "Deployment", value: bal.deployedMj, kind: "fall", color: STATE_COLORS.DEPLOY });
    steps.push({ label: "ES end", value: bal.endMj ?? 0, kind: "end", color: "#7f8794" });
    return waterfallSpec({
      steps,
      unit: "MJ",
      format: (v) => v.toFixed(2),
      note: bal.closes
        ? `It closes: residual ${Math.abs(bal.residualMj ?? 0).toFixed(3)} MJ`
        : `Does NOT close: residual ${(bal.residualMj ?? 0).toFixed(3)} MJ — low-confidence model`,
      tooltip: (p) => `<div class="tip-title">${p.label}</div>${(p.delta ?? p.to).toFixed(3)} MJ`,
    });
  };

  const card = chartCard({
    id: "energy-waterfall",
    title: `Energy balance · ${d.driver}`,
    exportTitle: `Energy balance · ${d.driver} L${d.lap}`,
    meta: [`Lap ${d.lap}`, b.closes ? "closes" : "does not close", "ESTIMATED"],
    filename: `waterfall-${d.driver}`,
    context: exportContext,
    methodology: data.methodology,
    note: "Start + recovered − deployed = end. If the residual is not zero, the accounting "
      + "does not balance and the model is flagged as low confidence.",
    csv: () => [{
      driver: d.driver, lap: d.lap,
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
    title: "Recovered energy by source",
    meta: [`${drivers.length} car(s)`, "ESTIMATED"],
    filename: "recovery-by-source",
    context: exportContext,
    methodology: data.methodology,
    note: "The states are mutually exclusive, so the parts add up exactly to the total "
      + "recovered. Nothing is counted twice.",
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
    label: "Mode",
    options: [
      { value: "energy", label: "Energy" },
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
      ? `${d.driver} · clipping, superclipping and regulatory taper only`
      : `${d.driver} · energy state`,
    tooltip: ({ index }) => `<div class="tip-title">${Math.round(d.map.distance[index])} m</div>`
      + `<table class="tip-table">`
      + `<tr><th>Speed</th><td>${fmt(d.map.speed[index], 0, " km/h")}</td></tr>`
      + `<tr><th>MGU-K</th><td>${fmt(d.map.mgukKw[index], 0, " kW")}</td></tr>`
      + `<tr><th>State</th><td style="color:${stateColor(d.map.state[index])}">`
      + `${data.stateLabels[d.map.state[index]] || DASH}</td></tr></table>`,
  });

  const items = ui.mapMode === "clipping"
    ? [["CLIPPING", "Clipping"], ["SUPERCLIPPING", "Superclipping"], ["REGULATORY_TAPER", "Regulatory taper"]]
    : SOURCE_ORDER.slice(0, 5).concat([["DEPLOY", "Deployment"], ["REGULATORY_TAPER", "Regulatory taper"], ["CLIPPING", "Clipping"]]);

  const card = chartCard({
    id: "energy-map",
    title: ui.mapMode === "clipping" ? "Where clipping appears" : "Circuit energy map",
    exportTitle: ui.mapMode === "clipping"
      ? `Clipping on track · ${d.driver}` : `Energy on track · ${d.driver}`,
    meta: [d.driver, `Lap ${d.lap}`, "ESTIMATED"],
    controls: [modeControl, legend(items.map(([key, label]) => ({ label, color: stateColor(key) })))],
    filename: `energy-map-${d.driver}`,
    context: exportContext,
    methodology: data.methodology,
    note: "The regulatory taper is where article C5.2.8 lowers the ceiling with speed. "
      + "Clipping is where the car deploys less than it deploys itself over the rest of the "
      + "lap at the same speed and gear.",
    csv: () => d.map.x.map((x, i) => ({
      distance_m: d.map.distance[i], x, y: d.map.y[i],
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

  const head = ["Driver", ...labels.flatMap((l) => [`${l} dep.`, `${l} rec.`]), "Final SoC"];
  const rows = withSectors.map((d) => [
    el("td.driver", { style: { color: readable(d.color) } }, d.driver),
    ...d.sectors.flatMap((s) => [fmtMj(s.deployMj), fmtMj(s.recoverMj)]),
    fmtPct(d.soc.endPct),
  ]);

  return chartCard({
    id: "energy-sectors",
    title: "Energy by sector",
    meta: ["ESTIMATED", `${withSectors.length} car(s)`],
    filename: "energy-by-sector",
    context: exportContext,
    methodology: data.methodology,
    csv: () => withSectors.flatMap((d) => d.sectors.map((s) => ({
      driver: d.driver, sector: s.label, deployed_mj: s.deployMj,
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
    c.identified ? "yes" : "no",
  ]);

  const detail = d ? el("div.model-detail",
    el("p.micro", {}, `Model residual for ${d.driver}: free simulation `
      + `RMSE ${fmt(d.residual.freeRmseKmh, 1, " km/h")}, `
      + `energy the regulations do not allow ${fmt(d.residual.shortfallMj, 3, " MJ")} `
      + `(${pct((d.residual.shortfallShare ?? 0) * 100)}). `
      + `Friction brakes ${fmt(d.residual.frictionBrakeMj, 2, " MJ")} — that energy is NOT recovered.`),
    el("p.micro", {}, (model.notes || []).join(" "))) : null;

  return chartCard({
    id: "energy-model",
    title: "Model calibration",
    meta: [`v${model.modelVersion}`, `rules ${model.regulation?.version}`,
      `calibrated on ${model.calibrationSession || DASH}`],
    filename: "calibracion-modelo",
    context: exportContext,
    note: "The effective resistive area is NOT an aerodynamic area: it also absorbs the ICE "
      + "map error, with which it is confounded. It is published because it is the "
      + "assumption everything else depends on.",
    csv: () => cals.map(([team, c]) => ({ equipo: team, ...c })),
  })
    .setBody(
      dataTable({
        head: ["Team", "Eff. resistive area (m²)", "Range", "Per car",
          "Fit residual", "Validation residual", "Identified"],
        rows,
      }),
      detail)
    .setTableExport(() => ({
      head: ["Team", "Eff. area", "Range", "Per car", "Fit", "Validation", "Ident."],
      rows: cals.map(([team, c]) => ({
        cells: [
          { text: team, bold: true, mono: false },
          { text: isNum(c.cdaEff) ? c.cdaEff.toFixed(3) : DASH },
          { text: `${(c.cdaLow ?? 0).toFixed(2)}–${(c.cdaHigh ?? 0).toFixed(2)}` },
          { text: Object.entries(c.perDriver || {}).map(([k, v]) => `${k} ${v.toFixed(2)}`).join(" ") },
          { text: isNum(c.residualMj) ? c.residualMj.toFixed(3) : DASH },
          { text: isNum(c.holdoutResidualMj) ? c.holdoutResidualMj.toFixed(3) : DASH },
          { text: c.identified ? "yes" : "no" },
        ],
      })),
      message: "Calibrated by requiring the lap to close energetically. Fitted on some laps "
        + "and validated on others.",
    }))
    .node;
}

/* ========================================================================== */
/* Race / long-run mode: how the strategy moves through a stint                */
/* ========================================================================== */
async function loadRaceEvolution(slot, trackChart) {
  mount(slot, loadingCard("Lap-by-lap energy evolution"));
  let data;
  try {
    data = await api.energyRace(state.base, "", 24);
  } catch (error) {
    mount(slot, plainCard("Lap-by-lap energy evolution",
      emptyState("Not available", error.message)));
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
  socEndPct: { label: "SoC at end", axis: "ES state crossing the line (%)", format: (v) => `${v.toFixed(0)} %` },
  socMinPct: { label: "Minimum SoC", axis: "Lowest ES point on the lap (%)", format: (v) => `${v.toFixed(0)} %` },
  deployMj: { label: "Deployed", axis: "Energy deployed per lap (MJ)", format: (v) => `${v.toFixed(2)} MJ` },
  recoverMj: { label: "Recovered", axis: "Energy recovered per lap (MJ)", format: (v) => `${v.toFixed(2)} MJ` },
  clippingPct: { label: "Clipping", axis: "% of lap time clipping", format: (v) => `${v.toFixed(1)} %` },
  superclipPct: { label: "Superclipping", axis: "% of lap time superclipping", format: (v) => `${v.toFixed(1)} %` },
};

function evolutionCard(data, ui, rerender, trackChart) {
  const metric = EVOLUTION_METRICS[ui.metric];
  const spec = () => linesSpec({
    series: data.drivers.map((d) => ({
      id: d.driver, label: d.driver, color: d.color, styleIndex: d.styleIndex,
      points: d.laps.filter((l) => l.available && isNum(l[ui.metric]))
        .map((l) => ({ x: l.lap, y: l[ui.metric], payload: { ...l, driver: d.driver } })),
    })),
    xLabel: "Lap", yLabel: metric.axis,
    format: metric.format, labelEnds: true,
    tooltip: (p) => `<div class="tip-title">${p.payload?.driver || ""} · L${p.payload?.lap}</div>`
      + `<table class="tip-table">`
      + `<tr><th>${metric.label}</th><td>${metric.format(p.y)}</td></tr>`
      + `<tr><th>Confidence</th><td>${CONFIDENCE_LABEL[p.payload?.confidence] || DASH}</td></tr></table>`,
  });

  const card = chartCard({
    id: "energy-evolution",
    title: `Lap-by-lap evolution · ${metric.label}`,
    meta: [`${data.drivers.length} car(s)`, "ESTIMATED"],
    controls: [segmented({
      label: "Metric",
      options: Object.entries(EVOLUTION_METRICS).map(([value, m]) => ({ value, label: m.label })),
      value: ui.metric,
      onChange: (v) => { ui.metric = v; rerender(); },
    })],
    filename: `evolucion-${ui.metric}`,
    context: exportContext,
    methodology: data.methodology,
    note: "One lap says what a driver did once. A stint says what the team was doing, and a "
      + "change of pattern halfway through is the interesting part.",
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
  const head = ["Driver", "L", "Time", "Comp.", "SoC start", "SoC end", "SoC min",
    "Dep.", "Rec.", "Braking", "Lift", "Superclip", "Clip %", "Superclip %", "Conf."];

  return chartCard({
    id: "energy-evolution-table",
    title: "Lap by lap",
    meta: [`${rows.length} laps`, "ESTIMATED"],
    filename: "energy-lap-by-lap",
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
  mount(slot, loadingCard("Energy ranking"));
  let data;
  try {
    data = await api.energyRanking(state.base);
  } catch (error) {
    mount(slot, plainCard("Energy ranking", emptyState("Not available", error.message)));
    return;
  }
  const usable = data.drivers.filter((d) => d.available);
  if (!usable.length) {
    mount(slot, plainCard("Energy ranking",
      emptyState("No estimates", "No lap in this session supports the model.")));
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
    label: "Clipping", axis: "% of lap time clipping",
    format: (v) => `${v.toFixed(1)} %`, lower: true,
    lede: "How much of the lap is spent deploying less than that same car deploys over the "
      + "rest of the lap at the same speed and gear.",
  },
  superclipPct: {
    label: "Superclipping", axis: "% of lap time superclipping",
    format: (v) => `${v.toFixed(1)} %`, lower: false,
    lede: "Recovering energy while holding full throttle, typically at the end of a straight.",
  },
  superclipMj: {
    label: "Superclip MJ", axis: "Energy recovered while superclipping (MJ)",
    format: (v) => `${v.toFixed(2)} MJ`, lower: false,
    lede: "How much energy comes in that way over a lap.",
  },
  recoveredMj: {
    label: "Recovered", axis: "Energy recovered per lap (MJ)",
    format: (v) => `${v.toFixed(2)} MJ`, lower: false,
    lede: "Total recovered. It is the better determined half of the model: the regulations "
      + "limit it, not the assumptions.",
  },
  deployedMj: {
    label: "Deployed", axis: "Energy deployed per lap (MJ)",
    format: (v) => `${v.toFixed(2)} MJ`, lower: false,
    lede: "Total deployed. It depends on the assumptions more than recovery does: look at the band.",
  },
  taperPct: {
    label: "Reg. taper", axis: "% of time under the article C5.2.8 taper",
    format: (v) => `${v.toFixed(1)} %`, lower: false,
    lede: "Where the regulations lower the MGU-K ceiling with speed. This is OFFICIAL, not estimated.",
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
      + `<tr><th>Lap</th><td>${p.payload.lap} · ${p.payload.lapTime}</td></tr>`
      + `<tr><th>Confidence</th><td>${CONFIDENCE_LABEL[p.payload.confidence]}</td></tr></table>`,
  });

  const card = chartCard({
    id: "energy-ranking",
    title: `Ranking · ${metric.label}`,
    exportTitle: `${metric.label} · ${data.sessionLabel || ""}`.trim(),
    meta: [`${sorted.length} drivers`, "each driver's best lap",
      ui.metric === "taperPct" ? "OFFICIAL" : "ESTIMATED"],
    controls: [segmented({
      label: "Metric",
      options: Object.entries(RANK_METRICS).map(([value, m]) => ({ value, label: m.label })),
      value: ui.metric,
      onChange: (v) => { ui.metric = v; rerender(); },
    })],
    filename: `ranking-${ui.metric}`,
    context: exportContext,
    methodology: data.methodology,
    note: metric.lede,
    csv: () => sorted.map((d) => ({
      driver: d.driver, team: d.team, lap: d.lap, time: d.lapTime,
      deployed_mj: d.deployedMj, recovered_mj: d.recoveredMj,
      clipping_pct: d.clippingPct, superclipping_pct: d.superclipPct,
      superclip_mj: d.superclipMj, taper_pct: d.taperPct,
      soc_end_pct: d.socEndPct, confidence: d.confidence,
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
    tooltip: (p) => `<div class="tip-title">${p.label || ""}</div>${(p.value ?? 0).toFixed(1)} % of the lap`,
  });

  const card = chartCard({
    id: "energy-fingerprint",
    title: "Energy management footprint",
    meta: [`${drivers.length} drivers`, "% of lap time", "ESTIMATED"],
    filename: "huella-energetica",
    context: exportContext,
    methodology: data.methodology,
    note: "Each lap split into mutually exclusive states. Two cars with the same lap time can "
      + "get there by very different energy routes, and this is how to see it.",
    csv: () => drivers.map((d) => ({ piloto: d.driver, equipo: d.team, ...d.states })),
  });
  const host = el("div.chart");
  card.setBody(host);
  card.setChart(trackChart(createChart(host, spec())), spec);
  return card.node;
}

const FINGERPRINT = [
  ["DEPLOY", "Deployment"],
  ["REGULATORY_TAPER", "Regulatory taper"],
  ["CLIPPING", "Clipping"],
  ["SUPERCLIPPING", "Superclipping"],
  ["BRAKING_REGEN", "Braking"],
  ["LIFT_COAST_REGEN", "Lift & coast"],
  ["PARTIAL_THROTTLE_REGEN", "Partial throttle"],
  ["OTHER_REGEN", "Other"],
  ["NEUTRAL", "Neutral"],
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
        driver: d.driver, lap: d.lap,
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
    el("div.card-body",
      el("p.chart-hint", { role: "status" }, "Working out the lap. The first time in a session it can take half a minute."),
      el("div.skeleton", { style: { height: "220px" } })));
}

function plainCard(title, body) {
  const card = chartCard({ id: "energy-empty", title, context: exportContext });
  card.setBody(body);
  return card.node;
}
