/* ==========================================================================
   RITMO
   --------------------------------------------------------------------------
   Answers "who is actually fast". The distribution comes first because a single
   best lap is the least informative number in a session; the consistency
   scatter, the lap progression and the long runs then explain the shape of it.
   ========================================================================== */

import { el, mount } from "../dom.js";
import { api } from "../api.js";
import { state, exportContext } from "../state.js";
import { withState, emptyState } from "../ui/states.js";
import { chartCard } from "../ui/card.js";
import { tableCard, driverCell, textCell } from "../ui/table.js";
import { segmented, compoundFilter, driverSelector, legend } from "../ui/controls.js";
import { createChart } from "../charts/engine.js";
import { spreadSpec } from "../charts/spread.js";
import { scatterSpec } from "../charts/scatter.js";
import { rankingSpec } from "../charts/ranking.js";
import { progressionSpec, CATEGORY_STYLE } from "../charts/progression.js";
import { stintTraceSpec } from "../charts/stintTrace.js";
import { stats as computeStats } from "../stats.js";
import { DASH, lapTime, delta, num, pct, isNum, readable, compoundColor, compoundLabel, compoundShort } from "../format.js";

export async function renderPace(target, { trackChart }) {
  return withState(target, async () => {
    const data = await api.pace(state.base);
    return build(data, trackChart);
  }, { steps: ["Downloading laps", "Filtering representative laps", "Computing distributions"] });
}

function build(data, trackChart) {
  const root = el("div");
  root.append(el("div.section-head",
    el("div",
      el("h2", {}, "Pace"),
      el("p.lede", {}, "Not just who set the fastest lap, but how each car behaves lap after lap.")),
    el("div.rule")));

  // In practice the question is Sunday, so the race runs come first.
  const practice = state.kind === "practice";
  const longRunSlot = el("div");
  if (practice) root.append(longRunSlot);

  root.append(paceDistributionCard(data, trackChart).node);
  root.append(consistencyCard(data, trackChart).node);
  root.append(progressionCard(data, trackChart).node);

  // A race gets the fuel-corrected pace ranking: over a full race the fuel
  // effect dominates the raw median, so removing it is what makes two cars
  // comparable.
  if (state.kind === "race") {
    const truePaceSlot = el("div");
    root.append(truePaceSlot);
    loadTruePace(truePaceSlot, trackChart);
  }

  // Long runs load on demand: they are a second request and not every session
  // has them, so the section only appears when there is something to show.
  if (!practice) root.append(longRunSlot);
  loadLongRuns(longRunSlot, trackChart);

  return root;
}

/* ========================================================================== */
/* 1 · Pace distribution                                                       */
/* ========================================================================== */
function paceDistributionCard(data, trackChart) {
  const driverMeta = new Map(data.drivers.map((d) => [d.driver, d]));
  const allLaps = new Map((data.progression || []).map((d) => [d.driver, d.laps]));
  const available = data.compoundsUsed?.length ? data.compoundsUsed : ["SOFT", "MEDIUM", "HARD"];

  const ui = {
    view: "drivers",
    axis: "absolute",
    sort: "median",
    scope: "clean",
    laps: false,
    compounds: [...available],
  };

  const card = chartCard({
    id: "pace-distribution",
    title: "Pace distribution",
    filename: "pace-distribution",
    methodology: {
      ...data.methodology,
      calculation: "Per driver (or team, pooling both cars' laps) the sample of representative laps is sorted and the median, the best lap and the middle 50 % are read from it: the band between the 25th and the 75th percentile. The list is sorted by median and the gap is measured against the session's best median, not against the fastest lap.",
      assumptions: "The median describes typical pace and is insensitive to one ruined lap; the middle 50 % describes how repeatable that pace is.",
    },
    context: () => exportContext(),
    // The CSV is the view, not a fixed dump: the ranking when the ranking is on
    // screen, every lap when the laps are.
    csv: () => (ui.laps
      ? currentRows().flatMap((row) => row.points.map((pt) => ({
        grupo: row.label,
        equipo: row.team || "",
        vuelta: pt.payload.lap,
        tiempo_s: pt.payload.seconds,
        delta_mejor_sesion_s: isNum(pt.payload.seconds) ? +(pt.payload.seconds - data.sessionBest).toFixed(3) : "",
        compuesto: pt.payload.compound || "",
        vida_neumatico_vueltas: pt.payload.tyreAge ?? "",
        category: pt.payload.category || "representative",
      })))
      : summaryRows().map((row) => ({
        grupo: row.label,
        equipo: row.team || "",
        mediana_s: row.median,
        mediana_texto: lapTime(row.median),
        delta_vs_mejor_mediana_s: row.deltaMedian,
        mejor_vuelta_s: row.best,
        mejor_vuelta_texto: lapTime(row.best),
        percentil25_s: row.p25,
        percentil75_s: row.p75,
        variacion_central_s: row.spread,
        vueltas: row.n,
      }))),
  });

  const chartBox = el("div.chart");
  const legendBox = el("div");
  card.setBody(chartBox, legendBox);

  const chart = trackChart(createChart(chartBox, buildSpec()));
  card.setChart(chart, buildSpec);

  card.setControls([
    segmented({
      label: "View",
      options: [{ value: "drivers", label: "Drivers" }, { value: "teams", label: "Teams" }],
      value: ui.view,
      onChange: (v) => { ui.view = v; refresh(); },
    }),
    segmented({
      label: "Eje",
      options: [
        { value: "absolute", label: "Time" },
        { value: "delta", label: "Δ to the best", title: "Gap to the session's fastest lap" },
      ],
      value: ui.axis,
      onChange: (v) => { ui.axis = v; refresh(); },
    }),
    segmented({
      label: "Orden",
      options: [
        { value: "median", label: "Median" },
        { value: "best", label: "Best lap" },
        { value: "name", label: "Driver" },
        { value: "team", label: "Team" },
      ],
      value: ui.sort,
      onChange: (v) => { ui.sort = v; refresh(); },
    }),
    segmented({
      label: "Laps",
      options: [
        { value: "clean", label: "Representative", title: "Standard filter: no pit laps, deleted laps, flags or off-pace laps" },
        { value: "all", label: "All" },
      ],
      value: ui.scope,
      onChange: (v) => { ui.scope = v; refresh(); },
    }),
    segmented({
      label: "Individual laps",
      options: [
        { value: "off", label: "Hide" },
        { value: "on", label: "Show", title: "Every lap as a point, coloured by compound" },
      ],
      value: "off",
      onChange: (v) => { ui.laps = v === "on"; refresh(); },
    }),
    compoundFilter({
      available,
      selected: ui.compounds,
      onChange: (list) => { ui.compounds = list; refresh(); },
    }),
  ]);

  refresh();
  return card;

  /* ---- data shaping ---- */
  function lapsFor(driver) {
    if (ui.scope === "clean") return driverMeta.get(driver)?.laps || [];
    // "All" keeps every timed lap except pit in/out laps: a pit lap's time is
    // the pit lane, not the car's pace, so it would only distort the axis.
    return (allLaps.get(driver) || []).filter((l) => !l.pit);
  }

  function currentRows() {
    const compounds = new Set(ui.compounds);
    const keep = (lap) => !lap.compound || compounds.has(String(lap.compound).toUpperCase());

    let groups;
    if (ui.view === "teams") {
      const byTeam = new Map();
      for (const d of data.drivers) {
        if (!d.team) continue;
        const bucket = byTeam.get(d.team) || { id: d.team, label: d.team, team: d.team, color: d.color, drivers: [], laps: [] };
        bucket.drivers.push(d.driver);
        bucket.laps.push(...lapsFor(d.driver).filter(keep));
        byTeam.set(d.team, bucket);
      }
      groups = [...byTeam.values()].map((b) => ({ ...b, sublabel: b.drivers.join(" / ") }));
    } else {
      groups = data.drivers.map((d) => ({
        id: d.driver, label: d.driver, team: d.team, color: d.color,
        styleIndex: d.styleIndex, laps: lapsFor(d.driver).filter(keep),
      }));
    }

    const rows = [];
    for (const group of groups) {
      const values = group.laps.map((l) => l.seconds).filter(isNum);
      if (values.length < 1) continue;
      const s = computeStats(values);
      rows.push({
        ...group,
        stats: s,
        points: group.laps.filter((l) => isNum(l.seconds)).map((l) => ({
          value: l.seconds,
          color: l.compound ? compoundColor(l.compound) : null,
          payload: l,
        })),
      });
    }
    return rows;
  }

  /** The ranking itself: one row per driver or team, in display order. */
  function summaryRows() {
    const rows = currentRows().map((row) => ({
      id: row.id,
      label: row.label,
      team: row.team,
      color: row.color,
      styleIndex: row.styleIndex,
      teamMates: row.sublabel,
      median: row.stats.median,
      best: row.stats.min,
      p25: row.stats.q1,
      p75: row.stats.q3,
      spread: +(row.stats.q3 - row.stats.q1).toFixed(3),
      n: row.stats.n,
      points: row.points,
    }));
    rows.sort((a, b) => {
      if (ui.sort === "best") return a.best - b.best;
      if (ui.sort === "name") return a.label.localeCompare(b.label);
      if (ui.sort === "team") return (a.team || "").localeCompare(b.team || "") || a.label.localeCompare(b.label);
      return a.median - b.median;
    });
    // The reference is the best MEDIAN, not the best lap: the column says
    // "vs mejor mediana", so that is what it has to be measured against.
    const bestMedian = Math.min(...rows.map((r) => r.median));
    for (const row of rows) row.deltaMedian = +(row.median - bestMedian).toFixed(3);
    return rows;
  }

  function buildSpec() {
    const rows = summaryRows();
    const toAxis = (v) => (ui.axis === "delta" ? v - data.sessionBest : v);

    // With "All" the axis would be dominated by cool-down laps, so the visible
    // range is trimmed to the bulk of the data and the count left outside is
    // reported rather than silently dropped.
    let domain = null;
    let outside = 0;
    if (ui.scope === "all" && ui.laps) {
      const values = rows.flatMap((r) => r.points.map((pt) => pt.value)).sort((a, b) => a - b);
      if (values.length > 10) {
        const hi = values[Math.floor(values.length * 0.97)];
        outside = values.filter((v) => v > hi).length;
        domain = [toAxis(values[0]) - 0.2, toAxis(hi) + 0.2];
      }
    }

    const specRows = rows.map((row) => ({
      id: row.id,
      label: row.label,
      sublabel: ui.view === "teams" ? `${row.teamMates} · ${row.n} l` : `${row.n} laps`,
      color: row.color,
      styleIndex: row.styleIndex,
      team: row.team,
      median: toAxis(row.median),
      best: toAxis(row.best),
      p25: toAxis(row.p25),
      p75: toAxis(row.p75),
      n: row.n,
      points: row.points.map((pt) => ({ ...pt, value: toAxis(pt.value) })),
      value: lapTime(row.median),
      delta: row.deltaMedian,
      raw: row,
    }));

    card.setMeta([
      `${state.meta?.sessionLabel || state.session}`,
      `${rows.reduce((a, r) => a + r.n, 0)} laps`,
      ui.compounds.length === available.length ? "every compound" : ui.compounds.map(compoundShort).join("+"),
      ui.scope === "clean" ? "representative only" : "every lap",
    ]);
    card.setNote(outside
      ? `${outside} laps fall outside the visible scale (slower than the 97th percentile). They still count in the statistics.`
      : (ui.view === "teams"
        ? "In the team view the laps of both cars are pooled into a single sample; it is not the mean of two medians."
        : "Sorted by median. The gap on the right is measured against the session's best median, not against the fastest lap."));

    mount(legendBox, spreadLegend({
      bestLabel: "best lap",
      compounds: ui.laps ? available : null,
    }));

    return spreadSpec({
      rows: specRows,
      domain,
      showPoints: ui.laps,
      valueLabel: ui.axis === "delta"
        ? `Δ to the session's fastest lap (${lapTime(data.sessionBest)})`
        : "Lap time",
      format: (v) => (ui.axis === "delta" ? (v === 0 ? "0" : delta(v, v % 1 === 0 ? 0 : 1)) : lapTime(v, 1)),
      deltaFormat: (v) => (v === 0 ? DASH : delta(v)),
      reference: ui.axis === "delta"
        ? { value: 0, label: "best lap" }
        : { value: data.sessionBest, label: "best lap" },
      tooltip: (payload) => (payload.kind === "lap" ? lapTooltip(payload) : rowTooltip(payload)),
    });
  }

  function refresh() {
    chart.update(buildSpec());
  }

  function lapTooltip({ row, point }) {
    const lap = point.payload;
    const rows = [
      ["Lap", lap.lap ?? DASH],
      ["Time", lapTime(lap.seconds)],
      ["Δ session best", delta(lap.seconds - data.sessionBest)],
      ["Compound", lap.compound ? compoundLabel(lap.compound) : DASH],
      ["Tyre life", isNum(lap.tyreAge) ? `${Math.round(lap.tyreAge)} laps` : DASH],
    ];
    if (lap.personalBest != null) rows.push(["Personal best", lap.personalBest ? "Yes" : "No"]);
    const flags = [];
    if (lap.neutral) flags.push("SC / VSC / red");
    if (lap.yellow) flags.push("Yellow flag");
    if (lap.deleted) flags.push("Deleted lap");
    if (lap.category && lap.category !== "clean") flags.push(CATEGORY_STYLE[lap.category]?.label);
    return tipHtml(row.label, row.color, rows, flags.filter(Boolean).join(" · ") || "Green track");
  }

  function rowTooltip({ row }) {
    const r = row.raw;
    return tipHtml(row.label, row.color, [
      ["Median", lapTime(r.median)],
      ["Δ vs best median", r.deltaMedian === 0 ? "reference" : delta(r.deltaMedian)],
      ["Best lap", lapTime(r.best)],
      ["Middle 50 %", `${lapTime(r.p25, 3)} – ${lapTime(r.p75, 3)}`],
      ["Central spread", `${num(r.spread, 3)} s`],
      ["Laps", r.n],
    ], row.sublabel);
  }
}

/** The three marks, explained once, in the same words in every spread chart. */
export function spreadLegend({ bestLabel = "best", compounds = null, spreadLabel = "middle 50 % of the laps" } = {}) {
  return legend([
    { color: "#f2f5f8", label: "● median", round: true },
    { color: "#f2f5f8", label: `◆ ${bestLabel}` },
    { color: "#aab3c0", label: `— ${spreadLabel}`, line: true },
    ...(compounds || []).map((c) => ({ color: compoundColor(c), label: compoundLabel(c), round: true })),
  ]);
}

/* ========================================================================== */
/* 2 · Peak pace vs consistency                                                */
/* ========================================================================== */
function consistencyCard(data, trackChart) {
  const ui = { view: "drivers" };
  const card = chartCard({
    id: "consistency",
    title: "Peak pace against consistency",
    filename: "peak-pace-consistency",
    methodology: {
      source: "The session's representative laps.",
      filtering: "The same filter as the pace distribution. At least 3 laps per driver or team are needed.",
      calculation: "X axis — pace deficit: how far the driver's best lap is from the session's fastest, in seconds. Y axis — pace variation: the width of the middle 50 % of their laps, computed as the 75th minus the 25th percentile, a robust spread measure that one ruined lap does not destroy. The dashed lines mark the grid median on each axis and split the chart into four quadrants.",
      assumptions: "The variation describes the set of representative laps in this session, not the driver's consistency in the abstract.",
      limitations: "In practice, a programme with many high-fuel laps increases the spread without the car being any less consistent.",
    },
    context: () => exportContext(),
    csv: () => rowsFor().map((r) => ({
      grupo: r.label, equipo: r.team,
      deficit_ritmo_s: r.peak,
      variacion_ritmo_s: r.consistency,
      mediana_s: r.median, mejor_vuelta_s: r.best,
      desviacion_tipica_s: r.std, vueltas: r.n,
    })),
  });

  const box = el("div.chart");
  card.setBody(box, legend([
    { color: "#aab3c0", label: "dashed lines = grid median" },
    { color: "#46d5c8", label: "marker shape = team mate", round: true },
  ]));

  const chart = trackChart(createChart(box, spec()));
  card.setChart(chart, spec);
  card.setControls([
    segmented({
      label: "View",
      options: [{ value: "drivers", label: "Drivers" }, { value: "teams", label: "Teams" }],
      value: ui.view,
      onChange: (v) => { ui.view = v; chart.update(spec()); },
    }),
  ]);
  return card;

  function rowsFor() {
    return (ui.view === "teams" ? data.consistency.teams : data.consistency.drivers) || [];
  }

  function spec() {
    const rows = rowsFor();
    const axes = ui.view === "teams" ? data.consistency.teamsAxes : data.consistency.driversAxes;
    card.setMeta([`${rows.length} ${ui.view === "teams" ? "teams" : "drivers"}`, "middle 50 % variation"]);
    if (!rows.length) {
      return {
        height: () => 200,
        draw(g) { g.frame(); g.text("Not enough samples", g.width / 2, g.height / 2, { align: "center", color: g.t.text3 }); },
      };
    }
    return scatterSpec({
      points: rows.map((r) => ({
        id: r.id, label: r.label, color: r.color, styleIndex: r.styleIndex,
        x: r.peak, y: r.consistency, payload: r,
      })),
      // Both axes measure a shortfall, so both read "less is better" — and the
      // sub-labels say so rather than leaving the reader to infer it. Only Y is
      // flipped, to put the more consistent cars at the top.
      invertY: true,
      xLabel: "Pace deficit (s)",
      xSubLabel: "← lower is better",
      yLabel: "Pace variation (s)",
      ySubLabel: "↑ more consistent",
      xFormat: (v) => delta(v, 1),
      yFormat: (v) => num(v, 2),
      quadrants: axes ? {
        x: axes.peakMedian, y: axes.consistencyMedian,
        corners: {
          topLeft: "quick + consistent",
          topRight: "consistent",
          bottomLeft: "quick + variable",
          bottomRight: "variable",
        },
      } : null,
      tooltip: (point) => {
        const r = point.payload;
        return tipHtml(r.label, r.color, [
          ["Best lap", lapTime(r.best)],
          ["Median", lapTime(r.median)],
          ["Pace deficit", delta(r.peak)],
          ["Pace variation", `${num(r.consistency, 3)} s`],
          ["Std. deviation", r.std != null ? `${num(r.std, 3)} s` : DASH],
          ["Laps", r.n],
        ], r.team && r.team !== r.label ? r.team : null);
      },
    });
  }
}

/* ========================================================================== */
/* 3 · Lap progression + track evolution                                      */
/* ========================================================================== */
function progressionCard(data, trackChart) {
  const drivers = data.progression || [];
  const ranked = data.drivers.map((d) => d.driver);
  const ui = {
    x: "lap",
    scope: "all",
    envelope: true,
    selected: ranked.slice(0, 6),
  };

  const card = chartCard({
    id: "lap-progression",
    title: "Session progression",
filename: "lap-progression",
    methodology: {
      source: "Every timed lap of the session.",
      filtering: "No lap is hidden: each is drawn in the style of its category (representative, off the pace, pit, yellow flag, SC/VSC, deleted).",
      calculation: "The red envelope is the session's running best lap at each moment. The track evolution line compares the best lap of the first time window with the best of the session, in windows of equal length.",
      assumptions: "The point colour shows the compound fitted on that lap according to timing.",
      limitations: "Track evolution is only computed when there are enough clean laps spread across time; in short or interrupted sessions it is not shown.",
    },
    context: () => exportContext(),
    csv: () => visibleSeries().flatMap((s) => s.laps.map((l) => ({
      driver: s.driver, lap: l.lap, minute: l.minute, time: l.seconds,
      compound: l.compound || "", category: l.category,
    }))),
  });

  const box = el("div.chart");
  card.setBody(box, legend([
    { color: "#f2f5f8", label: "representative lap", round: true },
    { color: "#838b96", label: "off the pace / pit / flag", round: true },
    { color: "#e10600", label: "running best lap", line: true },
    { color: "#46d5c8", label: "track evolution", line: true, dash: true },
  ]));

  const chart = trackChart(createChart(box, spec()));
  card.setChart(chart, spec);

  card.setControls([
    segmented({
      label: "Eje X",
      options: [{ value: "lap", label: "Lap" }, { value: "minute", label: "Session minute" }],
      value: ui.x,
      onChange: (v) => { ui.x = v; chart.update(spec()); },
    }),
    segmented({
      label: "Laps",
      options: [{ value: "all", label: "All" }, { value: "clean", label: "Representative only" }],
      value: ui.scope,
      onChange: (v) => { ui.scope = v; chart.update(spec()); },
    }),
    driverSelector({
      drivers: data.drivers.map((d) => ({ driver: d.driver, team: d.team, color: d.color, styleIndex: d.styleIndex })),
      selected: ui.selected,
      onChange: (list) => { ui.selected = list; chart.update(spec()); },
    }),
  ]);
  return card;

  function visibleSeries() {
    const set = new Set(ui.selected);
    return drivers.filter((d) => set.has(d.driver));
  }

  function spec() {
    const series = visibleSeries().map((d) => ({
      id: d.driver, label: d.driver, color: d.color, styleIndex: d.styleIndex,
      laps: d.laps
        .filter((l) => isNum(l.seconds) && (ui.scope === "all" || l.category === "clean"))
        .map((l) => ({
          x: ui.x === "lap" ? l.lap : l.minute,
          value: l.seconds,
          category: l.category,
          color: l.compound ? compoundColor(l.compound) : d.color,
          driver: d.driver,
          payload: l,
        }))
        .filter((l) => isNum(l.x)),
    }));

    // Running session best across the drivers shown.
    const flat = series.flatMap((s) => s.laps.filter((l) => l.category === "clean"))
      .sort((a, b) => a.x - b.x);
    let best = Infinity;
    const envelope = [];
    for (const lap of flat) {
      if (lap.value < best) { best = lap.value; envelope.push({ x: lap.x, value: best }); }
    }
    if (envelope.length) envelope.push({ x: flat[flat.length - 1].x, value: best });

    const evo = data.evolution;
    let trend = null;
    if (evo && ui.x === "minute" && evo.windows.length >= 3) {
      trend = {
        from: { x: evo.windows[0].minute, value: evo.windows[0].best },
        to: { x: evo.windows[evo.windows.length - 1].minute, value: Math.min(...evo.windows.map((w) => w.best)) },
      };
    }

    card.setMeta([
      `${series.length} drivers`,
      `${series.reduce((a, s) => a + s.laps.length, 0)} laps`,
      evo ? `evolution ${delta(-evo.improvementSec, 2)} s` : null,
    ]);
    card.setNote(evo
      ? `Estimated track evolution: ${num(evo.improvementSec, 2)} s (${pct(evo.improvementPct)}) between the session's first window and its best moment.`
      : null);

    return progressionSpec({
      series,
      envelope: ui.envelope ? envelope : null,
      trend,
      yLabel: "Lap time",
      xLabel: ui.x === "lap" ? "Lap" : "Session minute",
      format: (v) => lapTime(v, 1),
      xFormat: (v) => String(Math.round(v)),
      tooltip: ({ lap, series: s }) => {
        const l = lap.payload;
        return tipHtml(s.label, s.color, [
          ["Lap", l.lap ?? DASH],
          ["Time", lapTime(l.seconds)],
          ["Δ session best", delta(l.seconds - data.sessionBest)],
          ["Compound", l.compound ? compoundLabel(l.compound) : DASH],
          ["Tyre life", isNum(l.tyreAge) ? `${Math.round(l.tyreAge)}` : DASH],
        ], CATEGORY_STYLE[l.category]?.label);
      },
    });
  }
}

/* ========================================================================== */
/* Fuel-corrected race pace                                                    */
/* ========================================================================== */
async function loadTruePace(slot, trackChart) {
  let data;
  try {
    data = await api.truePace(state.base);
  } catch {
    return;                                  // not a race, or too few clean laps
  }
  if (!data.drivers?.length) return;

  const card = chartCard({
    id: "true-pace",
    title: "Fuel-corrected pace",
filename: "corrected-pace",
    methodology: {
      source: "Race lap times (FastF1).",
      filtering: "Accurate laps outside the pit cycles only. At least 5 per driver are needed.",
      calculation: `Each lap is carried to the end-of-race fuel level by subtracting ${num(data.fuelPerLap, 3)} s for every lap that was still to come. The coefficient is fitted from the median trend of this race's own drivers. A trimmed median is then taken, which discards laps ruined by traffic.`,
      assumptions: "The fuel effect is assumed to be linear and common to every car.",
      limitations: "It is a MODELLED estimate, not an observed time. It does not correct for traffic, the Safety Car or tyre wear.",
    },
    context: () => exportContext(),
    csv: () => data.drivers.map((d) => ({
      driver: d.driver, team: d.team, correctedPace: d.truePace,
      rawMedian: d.rawMedian, gap: d.gap, laps: d.laps,
    })),
  });

  const box = el("div.chart");
  card.setBody(box);
  card.setMeta([
    `${data.drivers.length} drivers`,
    `${num(data.fuelPerLap, 3)} s/lap of fuel`,
    `${data.totalLaps} laps`,
  ]);
  card.setNote("A modelled estimate: it is not a time anyone set. It is for comparing cars, not for reading a lap time.");

  const truePaceSpec = () =>rankingSpec({
    rows: data.drivers.map((d) => ({
      id: d.driver, label: d.driver, team: d.team, color: d.color,
      value: d.truePace, delta: d.gap, payload: d,
    })),
    axisLabel: "Fuel-corrected pace",
    format: (v) => lapTime(v, 3),
    deltaFormat: (v) => (v === 0 ? "reference" : delta(v)),
    tooltip: (row) => tipHtml(row.label, row.color, [
      ["Corrected pace", lapTime(row.payload.truePace)],
      ["Raw median", lapTime(row.payload.rawMedian)],
      ["Gap to the best", delta(row.payload.gap)],
      ["Laps used", row.payload.laps],
    ], "Modelled metric"),
  });
  const chart = trackChart(createChart(box, truePaceSpec()));
  card.setChart(chart, truePaceSpec);
  mount(slot,
    el("div.section-head", el("div", el("h2", {}, "True race pace")), el("div.rule")),
    card.node);
}

/* ========================================================================== */
/* 4 · Long runs                                                               */
/* ========================================================================== */
async function loadLongRuns(slot, trackChart) {
  let data;
  try {
    data = await api.longruns(state.base);
  } catch (error) {
    // A qualifying has no long runs by definition — that is not an error worth
    // a red box, so it renders as a short explanation instead.
    mount(slot, el("section.card",
      el("header.card-head", el("div.head-text", el("h3", {}, "Long runs"))),
      el("div.card-body", emptyState("No long runs", error.message))));
    return;
  }
  if (state.kind === "practice" && data.catalogue?.length) {
    const { racePaceSection } = await import("./racePace.js");
    mount(slot, racePaceSection(data, trackChart));
    return;
  }
  if (!data.stints?.length) { mount(slot, el("div")); return; }
  mount(slot,
    el("div.section-head", el("div", el("h2", {}, "Long runs")), el("div.rule")),
    longRunCard(data, trackChart).node,
    longRunTable(data));
}

function longRunCard(data, trackChart) {
  const allDrivers = [...new Set(data.stints.map((s) => s.driver))];
  const ui = {
    mode: "trace", pace: "raw", compound: "ALL",
    // Default to the six quickest long runs: every stint at once is a texture,
    // not a comparison. The selector opens it up.
    drivers: new Set(data.stints.slice(0, 6).map((s) => s.driver)),
  };
  const compounds = [...new Set(data.stints.map((s) => s.compound).filter(Boolean))];

  const card = chartCard({
    id: "long-runs",
    title: "Long runs — pace and degradation",
    filename: "long-runs",
    methodology: data.methodology,
    context: () => exportContext(),
    csv: () => visible().flatMap((s) => pointsFor(s).map((p) => ({
      driver: s.driver, team: s.team, stint: s.stint, compound: s.compound,
      lap: p.lap, tyreLife: p.age, time: p.seconds,
      mode: ui.pace === "fuel" ? "fuel corrected" : "raw",
    }))),
  });

  const box = el("div.chart");
  card.setBody(box);
  const chart = trackChart(createChart(box, spec()));
  card.setChart(chart, spec);

  card.setControls([
    segmented({
      label: "Mode",
      options: [
        { value: "trace", label: "Stint trace" },
        { value: "summary", label: "Summary" },
      ],
      value: ui.mode,
      onChange: (v) => { ui.mode = v; chart.update(spec()); },
    }),
    segmented({
      label: "Pace",
      options: [
        { value: "raw", label: "Raw", title: "Observed times" },
        { value: "fuel", label: "Fuel corrected", title: "A modelled estimate" },
      ],
      value: ui.pace,
      onChange: (v) => { ui.pace = v; chart.update(spec()); },
    }),
    compounds.length > 1 ? segmented({
      label: "Compound",
      options: [{ value: "ALL", label: "All" },
        ...compounds.map((c) => ({ value: c, label: compoundShort(c), title: compoundLabel(c) }))],
      value: ui.compound,
      onChange: (v) => { ui.compound = v; chart.update(spec()); },
    }) : null,
    driverSelector({
      drivers: allDrivers.map((d) => {
        const stint = data.stints.find((s) => s.driver === d);
        return { driver: d, team: stint?.team, color: stint?.color, styleIndex: stint?.styleIndex };
      }),
      selected: [...ui.drivers],
      onChange: (list) => { ui.drivers = new Set(list); chart.update(spec()); },
    }),
  ]);
  return card;

  function visible() {
    return data.stints.filter((s) =>
      (ui.compound === "ALL" || s.compound === ui.compound)
      && (!ui.drivers.size || ui.drivers.has(s.driver)));
  }

  function pointsFor(stint) {
    return ui.pace === "fuel" ? stint.pointsFuelCorrected : stint.points;
  }

  function statsFor(stint) {
    return ui.pace === "fuel" ? stint.statsFuelCorrected : stint.stats;
  }

  function spec() {
    const stints = visible();
    card.setMeta([
      `${stints.length} stints`,
      `min. ${data.minLaps} laps`,
      ui.pace === "fuel" ? "corrected pace (modelled)" : "observed pace",
    ]);
    card.setNote(ui.pace === "fuel"
      ? `Modelled: the fuel effect is removed assuming ${num(data.fuel.coefficient, 3)} s per lap of load (${data.fuel.source}). It is not an observed time.`
      : "Each point is a real lap of the stint. The dashed line is the fitted degradation trend; it never replaces the data.");

    if (!stints.length) {
      return { height: () => 180, draw(g) { g.frame(); g.text("No stints match this filter", g.width / 2, g.height / 2, { align: "center", color: g.t.text3 }); } };
    }

    if (ui.mode === "summary") {
      const rows = stints.map((s) => {
        const pts = pointsFor(s);
        const values = pts.map((pt) => pt.seconds);
        const st = statsFor(s) || computeStats(values);
        return {
          id: `${s.driver}-${s.stint}`,
          label: s.driver,
          sublabel: `${compoundShort(s.compound)} · ${s.laps} laps · deg ${s.degradation != null ? delta(s.degradation, 3) : DASH}`,
          color: s.color,
          styleIndex: s.styleIndex,
          median: st.median,
          best: st.min,
          p25: st.q1,
          p75: st.q3,
          n: st.n,
          stats: st,
          points: pts.map((pt) => ({ value: pt.seconds, color: s.compoundColor, payload: { ...pt, stint: s } })),
          value: lapTime(st.median),
        };
      }).sort((a, b) => a.median - b.median);
      const bestMedian = Math.min(...rows.map((r) => r.median));
      for (const row of rows) row.delta = +(row.median - bestMedian).toFixed(3);

      return spreadSpec({
        rows,
        showPoints: true,
        valueLabel: "Lap time within the stint",
        format: (v) => lapTime(v, 1),
        deltaFormat: (v) => (v === 0 ? DASH : delta(v)),
        tooltip: (payload) => (payload.kind === "lap"
          ? tipHtml(payload.row.label, payload.row.color, [
            ["Lap", payload.point.payload.lap],
            ["Tyre life", `${payload.point.payload.age}`],
            ["Time", lapTime(payload.point.value)],
          ], payload.row.sublabel)
          : tipHtml(payload.row.label, payload.row.color, [
            ["Median", lapTime(payload.row.median)],
            ["Best", lapTime(payload.row.best)],
            ["Middle 50 %", `${lapTime(payload.row.p25, 3)} – ${lapTime(payload.row.p75, 3)}`],
            ["Central spread", `${num(payload.row.stats.q3 - payload.row.stats.q1, 3)} s`],
            ["Laps", payload.row.n],
          ], payload.row.sublabel)),
      });
    }

    return stintTraceSpec({
      showTrend: true,
      stints: stints.map((s) => {
        const pts = pointsFor(s);
        const values = pts.map((p) => p.seconds);
        const ages = pts.map((p) => p.age);
        const fit = s.degradation != null && ui.pace === "raw"
          ? { slope: s.degradation, intercept: s.degIntercept }
          : linearFallback(ages, values);
        return {
          id: `${s.driver}-${s.stint}`,
          label: `${s.driver} ${compoundShort(s.compound)}`,
          color: s.color,
          styleIndex: s.styleIndex,
          compoundColor: s.compoundColor,
          points: pts.map((p) => ({ x: p.age, value: p.seconds, payload: { ...p, stint: s } })),
          trend: fit ? {
            from: { x: Math.min(...ages), value: fit.intercept + fit.slope * Math.min(...ages) },
            to: { x: Math.max(...ages), value: fit.intercept + fit.slope * Math.max(...ages) },
          } : null,
        };
      }),
      xLabel: "Tyre life (laps)",
      yLabel: "Lap time",
      format: (v) => lapTime(v, 1),
      xFormat: (v) => String(Math.round(v)),
      tooltip: ({ stint, point }) => {
        const s = point.payload.stint;
        return tipHtml(`${s.driver} · stint ${s.stint}`, s.color, [
          ["Lap", point.payload.lap],
          ["Tyre life", `${point.payload.age}`],
          ["Time", lapTime(point.value)],
          ["Compound", compoundLabel(s.compound)],
          ["Degradation", s.degradation != null ? `${delta(s.degradation, 3)} s/lap` : DASH],
        ], ui.pace === "fuel" ? "Fuel-corrected pace (modelled)" : null);
      },
    });
  }
}

function linearFallback(xs, ys) {
  const n = xs.length;
  if (n < 4) return null;
  const sx = xs.reduce((a, b) => a + b, 0);
  const sy = ys.reduce((a, b) => a + b, 0);
  const sxx = xs.reduce((a, b) => a + b * b, 0);
  const sxy = xs.reduce((a, x, i) => a + x * ys[i], 0);
  const denom = n * sxx - sx * sx;
  if (!denom) return null;
  const slope = (n * sxy - sx * sy) / denom;
  return { slope, intercept: (sy - slope * sx) / n };
}

function longRunTable(data) {
  const head = [
    { label: "Driver", sticky: true, align: "left" },
    { label: "Team", align: "left" },
    { label: "Comp.", align: "left" },
    { label: "Laps" }, { label: "Life" },
    { label: "Median" }, { label: "Mean" },
    { label: "Central spread", title: "Width of the middle 50 % of the stint's laps: 75th minus 25th percentile" },
    { label: "Deg. s/lap" }, { label: "n" },
  ];
  const rows = data.stints.map((s) => [
    driverCell(s.driver, { color: s.color }),
    textCell(s.team),
    el("td", { style: { textAlign: "left" } }, compoundPill(s.compound)),
    `${s.startLap}–${s.endLap}`,
    `${num(s.ageStart, 0)}–${num(s.ageEnd, 0)}`,
    lapTime(s.stats?.median),
    lapTime(s.stats?.mean),
    num(s.stats?.iqr, 3),
    s.degradation == null ? el("td.none", {}, DASH) : delta(s.degradation, 3),
    String(s.laps),
  ]);

  return tableCard({
    id: "long-run-detail",
    title: "Stint detail",
filename: "stint-detail",
    methodology: data.methodology,
    context: () => exportContext(),
    head,
    rows,
    meta: [`${data.stints.length} stints`, `min. ${data.minLaps} clean laps`],
    csv: () => data.stints.map((s) => ({
      piloto: s.driver, equipo: s.team, compuesto: s.compound,
      vuelta_inicio: s.startLap, vuelta_fin: s.endLap, vueltas: s.laps,
      vida_inicio_vueltas: s.ageStart, vida_fin_vueltas: s.ageEnd,
      mediana_s: s.stats?.median, media_s: s.stats?.mean,
      percentil25_s: s.stats?.q1, percentil75_s: s.stats?.q3,
      variacion_central_s: s.stats?.iqr,
      degradacion_s_por_vuelta: s.degradation, muestras_ajuste: s.degSamples,
    })),
    exportRows: () => data.stints.map((s) => ({
      accent: s.color,
      cells: [
        { text: s.driver, bold: true },
        { text: s.team || DASH, mono: false, dim: true },
        { text: compoundShort(s.compound) || DASH, pill: s.compound ? compoundColor(s.compound) : null },
        { text: `${s.startLap}–${s.endLap}` },
        { text: `${num(s.ageStart, 0)}–${num(s.ageEnd, 0)}` },
        { text: lapTime(s.stats?.median) },
        { text: lapTime(s.stats?.mean) },
        { text: num(s.stats?.iqr, 3) },
        { text: s.degradation == null ? DASH : delta(s.degradation, 3), dim: s.degradation == null },
        { text: String(s.laps) },
      ],
    })),
  }).node;
}

export function compoundPill(compound) {
  if (!compound) return el("span.none", {}, DASH);
  return el("span.compound-pill", {
    style: { background: compoundColor(compound) },
    title: compoundLabel(compound),
  }, compoundShort(compound));
}

/* ---------------- Shared tooltip markup ---------------- */
export function tipHtml(title, color, rows, note) {
  const esc = (v) => String(v).replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" }[c]));
  const body = rows.map(([k, v]) => `<div class="t-row"><span class="k">${esc(k)}</span><span>${esc(v)}</span></div>`).join("");
  return `<div class="t-head"><span class="bar" style="background:${readable(color)}"></span>${esc(title)}</div>${body}` +
    (note ? `<div class="t-note">${esc(note)}</div>` : "");
}
