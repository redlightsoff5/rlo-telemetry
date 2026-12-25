/* ==========================================================================
   RACE PACE FROM PRACTICE
   --------------------------------------------------------------------------
   Who looks quick over a stint, and exactly which laps say so. Every run opens
   to show its laps: the ones that count, the ones left out and why, and a press
   on any of them changes the answer.
   ========================================================================== */

import { el, mount } from "../dom.js";
import { state, exportContext } from "../state.js";
import { chartCard } from "../ui/card.js";
import { segmented } from "../ui/controls.js";
import { emptyState } from "../ui/states.js";
import { createChart } from "../charts/engine.js";
import { stintTraceSpec } from "../charts/stintTrace.js";
import {
  changedLaps, commonCompound, createSelection, isIncluded, measure, runs, stintKey, teams, toggleLap, verdict,
} from "../racePaceModel.js";
import { compoundPill, tipHtml } from "./pace.js";
import { DASH, compoundLabel, compoundShort, delta, isNum, lapTime, num, readable } from "../format.js";

/* Hand-made choices outlive a change of section, one set per session. */
const remembered = new Map();
const TRACED = 5;

export function racePaceSection(data, trackChart) {
  const catalogue = data.catalogue;
  if (!remembered.has(state.base)) remembered.set(state.base, createSelection());
  const selection = remembered.get(state.base);
  const compounds = [...new Set(catalogue.map((s) => s.compound).filter(Boolean))];
  const ui = {
    compound: commonCompound(catalogue, selection), view: "runs", fuel: false, minLaps: 5,
    open: null, traced: null,          // traced: null follows the quickest five
  };
  const fuel = () => (ui.fuel ? data.fuel.coefficient : 0);
  const current = () => runs(catalogue, selection, { fuel: fuel(), minLaps: ui.minLaps, compound: ui.compound });
  const nameOf = (row) => (row.stint
    ? `${row.stint.driver}${ui.compound === "ALL" ? ` (${compoundLabel(row.stint.compound)})` : ""}` : row.team);
  const tracedRows = () => {
    const rows = current();
    return ui.traced ? rows.filter((r) => ui.traced.has(r.key)) : rows.slice(0, TRACED);
  };

  const card = chartCard({
    id: "race-pace",
    title: "Race pace",
    filename: "race-pace-from-practice",
    context: () => exportContext(),
    methodology: {
      ...data.methodology,
      calculation: "Runs are ranked by the median of the laps that count. Degradation is a straight line through lap time against tyre life, drawn from four laps up. The team view pools every counted lap of both cars.",
      assumptions: `With “Fuel corrected” on, every lap is carried to the fuel of the first lap of its run, at ${num(data.fuel.coefficient, 3)} s per lap (${data.fuel.source}). It is a model, not a measurement.`,
      limitations: "Nobody outside a team knows how much fuel it was carrying or which engine mode it ran, and either can hide several tenths. Treat small gaps as level.",
    },
    csv: () => catalogue.flatMap((s) => s.laps.map((lap) => ({
      driver: s.driver, team: s.team, stint: s.stint, compound: s.compound, lap: lap.lap,
      tyre_life: lap.age, time_s: lap.seconds, counted: isIncluded(selection, s, lap),
      proposed: lap.auto, reason: lap.reason || "", deleted: lap.deleted, yellow: lap.yellow,
    }))),
  });
  card.setTableExport(() => ({
    head: ["Rank", ui.view === "teams" ? "Team" : "Driver", "Tyre", "Laps", "Median", "Gap", "Deg. s/lap"].map((label, i) => ({ label, align: i === 1 ? "left" : "right" })),
    rows: (ui.view === "teams" ? teams(current()) : current()).map((r, i) => ({
      accent: r.stint?.color || r.color,
      cells: [{ text: String(i + 1) }, { text: r.stint?.driver || r.team, bold: true },
        { text: r.stint ? compoundShort(r.stint.compound) : DASH }, { text: String(r.n) },
        { text: lapTime(r.median) }, { text: r.gap ? delta(r.gap) : DASH },
        { text: isNum(r.slope) ? delta(r.slope, 3) : DASH, dim: !isNum(r.slope) }],
    })),
  }));

  const lead = el("p.story-lead");
  const list = el("ol.pace-list");
  const others = el("div.pace-others");
  card.setBody(lead, list, others);

  const trace = chartCard({
    id: "race-pace-trace",
    title: "The runs, lap by lap",
    filename: "race-pace-laps",
    context: () => exportContext(),
    methodology: data.methodology,
    csv: () => tracedRows().flatMap((r) => r.points.map((p) => ({
      driver: r.stint.driver, stint: r.stint.stint, compound: r.stint.compound,
      lap: p.lap, tyre_life: p.age, time_s: p.seconds, fuel_corrected: ui.fuel,
    }))),
  });
  const box = el("div.chart");
  const picker = el("div.story-rivals");
  trace.setBody(picker, box);
  trace.setNote("Each dot is a counted lap. The dashed line is the trend: the steeper it climbs, the faster the tyre fades.");
  const chart = trackChart(createChart(box, traceSpec()));
  trace.setChart(chart, traceSpec);

  render();
  return el("div", card.node, trace.node);

  function setControls() {
    const count = changedLaps(selection);
    card.setControls([
      compounds.length > 1 ? segmented({
        label: "Tyre", value: ui.compound,
        options: [...compounds.map((c) => ({ value: c, label: compoundLabel(c) })), { value: "ALL", label: "All" }],
        onChange: (v) => { ui.compound = v; ui.traced = null; render(); },
      }) : null,
      segmented({
        label: "Rank", value: ui.view,
        options: [{ value: "runs", label: "Drivers" }, { value: "teams", label: "Teams" }],
        onChange: (v) => { ui.view = v; render(); },
      }),
      segmented({
        label: "Times", value: ui.fuel ? "fuel" : "raw",
        options: [{ value: "raw", label: "As set" }, { value: "fuel", label: "Fuel corrected", title: "Modelled" }],
        onChange: (v) => { ui.fuel = v === "fuel"; render(); },
      }),
      segmented({
        label: "At least", value: ui.minLaps,
        options: [5, 8, 10].map((n) => ({ value: n, label: `${n} laps` })),
        onChange: (v) => { ui.minLaps = Number(v); render(); },
      }),
      count ? el("button.tool-btn", {
        type: "button", onclick: () => { selection.clear(); render(); },
      }, `Undo ${count} ${count === 1 ? "change" : "changes"}`) : null,
    ]);
  }

  function render() {
    setControls();
    const rows = current();
    const shown = ui.view === "teams" ? teams(rows) : rows;
    const changes = changedLaps(selection);
    card.setMeta([
      `${rows.length} ${rows.length === 1 ? "run" : "runs"}`,
      ui.compound === "ALL" ? "all tyres" : compoundLabel(ui.compound).toLowerCase(),
      ui.fuel ? "fuel corrected (modelled)" : null,
      changes ? `${changes} ${changes === 1 ? "lap" : "laps"} changed by hand` : null,
    ]);
    const mixed = ui.compound === "ALL" && new Set(rows.map((r) => r.stint.compound)).size > 1;
    const verdictText = verdict(shown, nameOf);
    mount(lead, el("strong", {}, verdictText), " ",
      mixed ? "These runs are on different tyres, which alone can be worth more than the gaps."
        : "Fuel loads are not published, so read small gaps as level.");

    const scale = Math.max(0.3, ...shown.map((r) => r.gap));
    mount(list, shown.length ? shown.map((row, i) => (row.stint ? runRow(row, i, scale) : teamRow(row, i, scale)))
      : el("li", emptyState("No runs to rank", "Try another tyre or a lower minimum.")));

    const listed = new Set(rows.map((r) => r.key));
    const rest = catalogue.filter((s) => !listed.has(stintKey(s)) && (ui.compound === "ALL" || s.compound === ui.compound));
    const wasOpen = others.querySelector("details")?.open;
    mount(others, rest.length && ui.view === "runs" ? el("details", { open: !!wasOpen },
      el("summary", {}, `${rest.length} more stints without a long enough run`),
      el("p.chart-hint", {}, "Open one and press laps to count them yourself."),
      el("ol.pace-list", {}, rest.map((s) => otherRow(s)))) : null);

    mount(picker, rows.map((r) => el("button.chip", {
      type: "button", "aria-pressed": String(tracedRows().some((t) => t.key === r.key)),
      onclick: () => {
        const next = new Set(tracedRows().map((t) => t.key));
        if (next.has(r.key)) next.delete(r.key); else next.add(r.key);
        ui.traced = next;
        render();
      },
    }, el("span.bar", { style: { background: readable(r.stint.color) } }), nameOf(r))));
    trace.node.classList.toggle("hidden", !rows.length);
    chart.update(traceSpec());
  }

  function barFor(row, scale, color) {
    return el("span.gapbar", el("i", { style: { width: `${Math.max(1.5, (row.gap / scale) * 100)}%`, background: readable(color) } }));
  }

  function runRow(row, i, scale) {
    const { stint } = row;
    const open = ui.open === row.key;
    return el("li", { class: open ? "is-open" : "" },
      el("button.pace-row", {
        type: "button", "aria-expanded": String(open),
        onclick: () => { ui.open = open ? null : row.key; render(); },
      },
      el("span.rank", {}, String(i + 1)),
      el("span.who", el("span.bar", { style: { background: readable(stint.color) } }), stint.driver, compoundPill(stint.compound)),
      barFor(row, scale, stint.color),
      el("span.time", {}, lapTime(row.median)),
      el("span.gap", {}, row.gap ? `+${row.gap.toFixed(2)}` : "best"),
      el("span.more", {}, `${row.n} laps${isNum(row.slope) ? ` · ${delta(row.slope, 2)} s/lap` : ""}${row.changed ? " · edited" : ""}`)),
      open ? lapPicker(stint) : null);
  }

  function teamRow(row, i, scale) {
    return el("li", el("div.pace-row",
      el("span.rank", {}, String(i + 1)),
      el("span.who", el("span.bar", { style: { background: readable(row.color) } }), row.team),
      barFor(row, scale, row.color),
      el("span.time", {}, lapTime(row.median)),
      el("span.gap", {}, row.gap ? `+${row.gap.toFixed(2)}` : "best"),
      el("span.more", {}, `${row.n} laps · ${row.drivers.join(", ")}`)));
  }

  function otherRow(stint) {
    const key = stintKey(stint);
    const open = ui.open === key;
    const row = measure(stint, selection, { fuel: fuel() });
    return el("li", { class: open ? "is-open" : "" },
      el("button.pace-row.is-other", {
        type: "button", "aria-expanded": String(open),
        onclick: () => { ui.open = open ? null : key; render(); },
      },
      el("span.who", el("span.bar", { style: { background: readable(stint.color) } }), stint.driver, compoundPill(stint.compound)),
      el("span.more", {}, `Stint ${stint.stint} · ${row?.n || 0} counted of ${stint.laps.length}`)),
      open ? lapPicker(stint) : null);
  }

  function lapPicker(stint) {
    return el("div.lap-toggle",
      el("p.chart-hint", {}, "Press a lap to count it or leave it out."),
      el("div.lap-toggles", {}, stint.laps.map((lap) => {
        const on = isIncluded(selection, stint, lap);
        const flags = [lap.deleted ? "deleted" : null, lap.yellow ? "yellow" : null].filter(Boolean);
        const why = on ? (flags.length ? `${flags.join(", ")}, on pace` : "counts") : (lap.reason || "left out by you");
        return el("button", {
          type: "button", disabled: !isNum(lap.seconds), "aria-pressed": String(on),
          onclick: () => { toggleLap(selection, stint, lap); render(); },
        },
        el("span.n", {}, `L${lap.lap}`),
        el("b", {}, isNum(lap.seconds) ? lapTime(lap.seconds, 1) : DASH),
        el("span.why", {}, why));
      })));
  }

  function traceSpec() {
    return stintTraceSpec({
      showTrend: true,
      stints: tracedRows().map((r) => {
        const ages = r.points.map((p) => p.age);
        const at = (x) => ({ x, value: r.intercept + r.slope * x });
        return {
          id: r.key, label: `${r.stint.driver} ${compoundShort(r.stint.compound)}`,
          color: r.stint.color, styleIndex: r.stint.styleIndex, compoundColor: r.stint.color,
          points: r.points.map((p) => ({ x: p.age, value: p.seconds, payload: p })),
          trend: isNum(r.slope) ? { from: at(Math.min(...ages)), to: at(Math.max(...ages)) } : null,
          row: r,
        };
      }),
      xLabel: "Tyre life (laps)", yLabel: ui.fuel ? "Lap time, fuel corrected" : "Lap time",
      format: (v) => lapTime(v, 1), xFormat: (v) => String(Math.round(v)),
      tooltip: ({ stint, point }) => tipHtml(stint.label, stint.color, [
        ["Lap", point.payload.lap], ["Tyre life", String(point.payload.age)], ["Time", lapTime(point.value)],
        ["Degradation", isNum(stint.row.slope) ? `${delta(stint.row.slope, 3)} s/lap` : DASH],
      ], ui.fuel ? "Fuel corrected (modelled)" : null),
    });
  }
}
