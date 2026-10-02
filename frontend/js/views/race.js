/* ==========================================================================
   CARRERA
   --------------------------------------------------------------------------
   Only ever shown for a race or a sprint. Position evolution, gaps, the story
   of the race in detected events, and a head-to-head duel between any two cars.
   ========================================================================== */

import { el } from "../dom.js";
import { api } from "../api.js";
import { state, exportContext } from "../state.js";
import { withState } from "../ui/states.js";
import { chartCard } from "../ui/card.js";
import { selectControl, driverSelector } from "../ui/controls.js";
import { createChart } from "../charts/engine.js";
import { linesSpec } from "../charts/lines.js";
import { tableCard, driverCell, textCell } from "../ui/table.js";
import { tipHtml } from "./pace.js";
import { raceTraceCard } from "./raceTrace.js";
import { DASH } from "../format.js";

export async function renderRace(target, { trackChart, navigate }) {
  return withState(target, async () => {
    /* The energy roster gates ONE button on a panel the user has not opened
       yet, and it is the slowest request on this page — around four seconds
       against a warm session. Waiting for it would hold the whole race back to
       decide the state of a control nobody is looking at, so it is started here
       and read whenever it lands. Until then the roster is simply unknown,
       which is the case Open-in already handles by allowing the navigation and
       letting Energy give the precise reason. */
    let roster = null;
    api.energyRoster(state.base)
      .then((value) => { roster = value; })
      .catch(() => { roster = null; });

    const [positions, gaps, moments, results, trace] = await Promise.all([
      api.positions(state.base),
      api.gaps(state.base).catch(() => null),
      api.keyMoments(state.base).catch(() => null),
      api.results(state.base).catch(() => null),
      api.raceTrace(state.base).catch(() => null),
    ]);

    const root = el("div");
    root.append(el("div.section-head",
      el("div",
        el("h2", {}, "Race"),
        el("p.lede", {}, "How it was decided: lap-by-lap positions, gaps, key moments and head-to-head duels.")),
      el("div.rule")));

    if (moments?.summary) root.append(summaryCard(moments));
    if (results?.results?.length) root.append(resultsCard(results));
    if (trace?.available) {
      const energyAvailable = (driver) => {
        const entry = (roster?.drivers || []).find((item) => item.driver === driver);
        return entry ? { available: entry.available, reason: entry.reason } : null;
      };
      root.append(raceTraceCard(trace, { navigate, energyAvailable }));
    }
    root.append(positionsCard(positions, trackChart).node);
    if (gaps?.drivers?.length) {
      root.append(gapsCard(gaps, trackChart).node);
      root.append(duelCard(gaps, trackChart).node);
    }
    if (moments?.events?.length) root.append(momentsCard(moments));

    return root;
  }, { steps: ["Downloading positions and times", "Detecting the key moments", "Building the view"] });
}

/* ---------------- Race summary ---------------- */
function summaryCard(moments) {
  const card = chartCard({
    id: "race-summary",
    title: "How it was won",
    filename: "how-it-was-won",
    methodology: {
      source: "Lap-by-lap positions, pit stops and track status from official timing.",
      filtering: "None: the summary is built on the complete race.",
      calculation: "Template sentences filled with the detected facts (winner, starting position, stops, flag periods). There is no free text generation and no interpretation.",
      assumptions: "None beyond those the key moments already declare.",
      limitations: "It summarises what the timing and position data say; it does not cover team radio, penalties or the sporting context.",
    },
    context: () => exportContext(),
    csv: () => [{ summary: moments.summary }],
  });
  card.setMeta(["a summary generated from the race data"]);
  card.setBody(el("div", { style: { fontSize: "var(--fs-md)" } }, moments.summary));
  card.setTableExport(() => ({
    head: [{ label: "How it was won", align: "left" }],
    rows: [{ cells: [{ text: moments.summary, mono: false }] }],
  }));
  return card.node;
}

/* ---------------- Classification ---------------- */
/* Exported because the Race view only exists for races, and the
   classification is not a race-only fact: a qualifying session has one, and so
   does a practice session. The Overview mounts THIS card for those, rather than
   a second, weaker table living somewhere else. */
export function resultsCard(data) {
  const rows = data.results;
  /* Three session shapes, decided by what the data actually carries rather
     than by a session code. A practice session has no grid, no points and no
     classification status, and showing it those columns full of dashes — which
     is what it used to get — implies a race that everybody failed to finish. */
  const isQuali = rows.some((r) => r.q1 || r.q2 || r.q3);
  const isPractice = !isQuali
    && rows.some((r) => r.best)
    && !rows.some((r) => r.time || r.points || r.grid);

  const head = isQuali
    ? ["Pos", "Driver", "Team", "Q1", "Q2", "Q3"]
    : isPractice
      ? ["Pos", "Driver", "Team", "Best lap", "Gap", "Laps"]
      : ["Pos", "Driver", "Team", "Grid", "Time", "Points", "Status"];

  const body = rows.map((r) => [
    el("td.pos", {}, r.position ?? DASH),
    driverCell(r.abbreviation, { color: r.teamColor }),
    textCell(r.team),
    ...(isQuali
      ? [r.q1, r.q2, r.q3]
      : isPractice
        ? [r.best, r.gap, r.laps]
        : [r.grid, r.time, r.points, textCell(r.status)]),
  ]);

  return tableCard({
    id: "results",
    title: "Classification",
    filename: "classification",
    methodology: {
      source: "The session's official classification via FastF1 (Ergast for sessions already published).",
      filtering: "Every entered driver is shown, the unclassified included.",
      calculation: "No calculation: these are the published data. In practice, where there is no official classification, the order is derived from the best lap and best time, gap and laps completed are shown instead of grid, points and status.",
      assumptions: "None.",
      limitations: "The classification of a session that has just ended can take a while to publish and appear incomplete.",
    },
    context: () => exportContext(),
    head: head.map((label, i) => ({ label, sticky: i === 1, align: i <= 2 ? "left" : "right" })),
    rows: body,
    meta: [data.event || "", `${rows.length} drivers`],
    csv: () => rows.map((r) => ({
      position: r.position, driver: r.abbreviation, name: r.driver, team: r.team,
      grid: r.grid, time: r.time, points: r.points, status: r.status,
      q1: r.q1, q2: r.q2, q3: r.q3,
      best_lap: r.best, gap: r.gap, laps: r.laps,
    })),
  }).node;
}

/* ---------------- Position evolution ---------------- */
function positionsCard(data, trackChart) {
  const selected = new Set(data.drivers.slice(0, 5).map((d) => d.driver));
  const card = chartCard({
    id: "positions",
    title: "Position evolution",
    filename: "position-evolution",
    methodology: {
      source: "Lap-by-lap position from official timing via FastF1.",
      filtering: "Every lap with a published position is drawn; a retired driver's line stops at their last lap.",
      calculation: "No derived calculation: it is the position recorded crossing the line on each lap.",
      assumptions: "The timing position includes pit cycles, so the swings around a stop are real, not an error.",
      limitations: "It does not tell an on-track pass from a position change caused by pit stops.",
    },
    context: () => exportContext(),
    csv: () => data.drivers.flatMap((d) => d.points.map((p) => ({
      driver: d.driver, lap: p.lap, position: p.position,
    }))),
  });

  const box = el("div.chart");
  card.setBody(box);
  const chart = trackChart(createChart(box, spec()));
  card.setChart(chart, spec);
  card.setControls([
    driverSelector({
      drivers: data.drivers.map((d) => ({ driver: d.driver, color: d.color })),
      selected: [...selected],
      label: "Highlight",
      onChange: (list) => { selected.clear(); list.forEach((v) => selected.add(v)); chart.update(spec()); },
    }),
  ]);
  card.setMeta([`${data.drivers.length} drivers`, "P1 at the top"]);
  return card;

  function spec() {
    const maxPos = Math.max(...data.drivers.flatMap((d) => d.points.map((p) => p.position)));
    return linesSpec({
      series: data.drivers.map((d) => ({
        id: d.driver, label: d.driver, color: d.color,
        highlight: selected.has(d.driver),
        points: d.points.map((p) => ({ x: p.lap, y: p.position, payload: p })),
      })),
      invertY: true,
      // Clamp to the real field size: padding the axis past the last car
      // invents positions that never existed.
      yDomain: [0.4, maxPos + 0.6],
      yTicks: Array.from({ length: maxPos }, (_, i) => i + 1).filter((v) => v === 1 || v % 2 === 0),
      yLabel: "Position",
      xLabel: "Lap",
      yFormat: (v) => `P${Math.round(v)}`,
      xFormat: (v) => String(Math.round(v)),
      labelEnds: true,
      tooltip: ({ x }) => {
        const rows = data.drivers
          .filter((d) => selected.has(d.driver))
          .map((d) => {
            const point = d.points.find((p) => p.lap === x);
            return [d.driver, point ? `P${point.position}` : DASH];
          });
        return tipHtml(`Lap ${x}`, "#46d5c8", rows.length ? rows : [["No drivers highlighted", ""]]);
      },
    });
  }
}

/* ---------------- Gap to leader ---------------- */
function gapsCard(data, trackChart) {
  const ui = { reference: "leader", selected: new Set(data.drivers.slice(0, 6).map((d) => d.driver)) };

  const card = chartCard({
    id: "gaps",
    title: "Cumulative gap",
    filename: "gaps",
    methodology: {
      source: "Session time crossing the line on each lap, from official timing.",
      filtering: "Only laps with a published crossing time.",
      calculation: "Gap = the driver's cumulative time minus the reference's on the same lap. With \u201cleader\u201d as the reference, that lap's lowest cumulative time is used.",
      assumptions: "Laps of the same number are compared, so a lost lap shifts the curve.",
      limitations: "Under a Safety Car the gaps compress artificially; it is not a pace indicator over those stretches.",
    },
    context: () => exportContext(),
    csv: () => data.drivers.flatMap((d) => d.points.map((p) => ({
      driver: d.driver, lap: p.lap, gapToLeader: p.gap,
    }))),
  });

  const box = el("div.chart");
  card.setBody(box);
  const chart = trackChart(createChart(box, spec()));
  card.setChart(chart, spec);

  card.setControls([
    selectControl({
      label: "Reference",
      options: [
        { value: "leader", label: "Leader of each lap" },
        ...data.drivers.map((d) => ({ value: d.driver, label: d.driver })),
      ],
      value: ui.reference,
      onChange: (v) => { ui.reference = v; chart.update(spec()); },
    }),
    driverSelector({
      drivers: data.drivers.map((d) => ({ driver: d.driver, color: d.color })),
      selected: [...ui.selected],
      label: "Highlight",
      onChange: (list) => { ui.selected = new Set(list); chart.update(spec()); },
    }),
  ]);
  return card;

  function referenceGap(lap) {
    if (ui.reference === "leader") return 0;
    const ref = data.drivers.find((d) => d.driver === ui.reference);
    return ref?.points.find((p) => p.lap === lap)?.gap ?? null;
  }

  function spec() {
    const label = ui.reference === "leader" ? "the leader" : ui.reference;
    card.setMeta([`reference: ${label}`, `${ui.selected.size} highlighted`]);
    return linesSpec({
      series: data.drivers.map((d) => ({
        id: d.driver, label: d.driver, color: d.color,
        highlight: ui.selected.has(d.driver),
        points: d.points.map((p) => {
          const ref = referenceGap(p.lap);
          return ref == null ? null : { x: p.lap, y: p.gap - ref, payload: p };
        }).filter(Boolean),
      })),
      invertY: true,
      yLabel: `Gap to ${label} (s)`,
      xLabel: "Lap",
      yFormat: (v) => `${v > 0 ? "+" : ""}${v.toFixed(0)}`,
      xFormat: (v) => String(Math.round(v)),
      zeroLine: true,
      labelEnds: true,
      tooltip: ({ x }) => {
        const rows = data.drivers
          .filter((d) => ui.selected.has(d.driver))
          .map((d) => {
            const point = d.points.find((p) => p.lap === x);
            const ref = referenceGap(x);
            return [d.driver, point && ref != null ? `${(point.gap - ref).toFixed(1)} s` : DASH];
          });
        return tipHtml(`Lap ${x}`, "#46d5c8", rows);
      },
    });
  }
}

/* ---------------- Race duel ---------------- */
function duelCard(data, trackChart) {
  const list = data.drivers.map((d) => d.driver);
  const ui = { a: list[0], b: list[1] };

  const card = chartCard({
    id: "race-duel",
    title: "Duel",
    filename: "duel",
    methodology: {
      source: "Cumulative lap time from official timing.",
      filtering: "Only laps on which both drivers have a crossing time.",
      calculation: "The gap between the two drivers lap by lap. Above zero, driver A is ahead.",
      assumptions: "Both have completed the same number of laps over the stretch compared.",
      limitations: "The gap includes pit cycles: a large jump is usually a stop, not pace.",
    },
    context: () => exportContext(),
    csv: () => duelPoints().map((p) => ({ lap: p.x, gap: p.y })),
  });

  const box = el("div.chart");
  card.setBody(box);
  const chart = trackChart(createChart(box, spec()));
  card.setChart(chart, spec);
  card.setControls([
    selectControl({
      label: "Driver A", options: list.map((d) => ({ value: d, label: d })), value: ui.a,
      onChange: (v) => { ui.a = v; chart.update(spec()); },
    }),
    selectControl({
      label: "Driver B", options: list.map((d) => ({ value: d, label: d })), value: ui.b,
      onChange: (v) => { ui.b = v; chart.update(spec()); },
    }),
  ]);
  return card;

  function duelPoints() {
    const a = data.drivers.find((d) => d.driver === ui.a);
    const b = data.drivers.find((d) => d.driver === ui.b);
    if (!a || !b) return [];
    const bByLap = new Map(b.points.map((p) => [p.lap, p.gap]));
    return a.points
      .filter((p) => bByLap.has(p.lap))
      .map((p) => ({ x: p.lap, y: bByLap.get(p.lap) - p.gap }));
  }

  function spec() {
    const points = duelPoints();
    card.setMeta([`${ui.a} vs ${ui.b}`, `${points.length} laps compared`]);
    card.setNote(`Above zero, ${ui.a} is ahead of ${ui.b}.`);
    const colorA = data.drivers.find((d) => d.driver === ui.a)?.color;
    return linesSpec({
      series: [{
        id: "duel", label: `${ui.a} – ${ui.b}`, color: colorA, highlight: true,
        points,
      }],
      yLabel: `${ui.a} advantage (s)`,
      xLabel: "Lap",
      yFormat: (v) => `${v > 0 ? "+" : ""}${v.toFixed(0)}`,
      xFormat: (v) => String(Math.round(v)),
      zeroLine: true,
      tooltip: ({ x }) => {
        const point = points.find((p) => p.x === x);
        return tipHtml(`Lap ${x}`, colorA, [
          ["Advantage", point ? `${point.y > 0 ? "+" : ""}${point.y.toFixed(2)} s` : DASH],
          ["Ahead", point ? (point.y > 0 ? ui.a : ui.b) : DASH],
        ]);
      },
    });
  }
}

/* ---------------- Key moments ---------------- */
const MOMENT_LABEL = {
  sc: "Safety Car", vsc: "Virtual Safety Car", red: "Red flag",
  start: "Start", overtake: "Overtake", undercut: "Undercut", decisive: "Decisive moment",
};

function momentsCard(data) {
  const clean = (text) => text.replace(/^[^\p{L}\p{N}]+/u, "");
  return tableCard({
    id: "key-moments",
    title: "Key moments",
    filename: "key-moments",
    methodology: {
      source: "Lap-by-lap positions, pit laps and track status from official timing.",
      filtering: "Position changes during pit cycles and under flags are ignored, since they are not overtakes.",
      calculation: "Deterministic rules: position changes inside the top 10 with the displaced car identified, stops that result in a change of order, and contiguous SC, VSC or red-flag periods.",
      assumptions: "A position change outside a pit window is an on-track overtake.",
      limitations: "It does not tell an overtake from a retirement or from a penalty being served.",
    },
    context: () => exportContext(),
    head: [
      { label: "Lap", sticky: true },
      { label: "Type", align: "left" },
      { label: "What happened", align: "left" },
    ],
    rows: data.events.map((e) => [
      el("td.col-driver", {}, `L${e.lap}`),
      textCell(MOMENT_LABEL[e.type] || e.type),
      // The backend prefixes each event with an emoji for its own log; the UI
      // carries the type in its own column, so strip it here.
      textCell(clean(e.text)),
    ]),
    exportRows: () => data.events.map((e) => ({
      cells: [
        { text: `L${e.lap}` },
        { text: MOMENT_LABEL[e.type] || e.type, mono: false },
        { text: clean(e.text), mono: false },
      ],
    })),
    meta: [`${data.events.length} events detected`, `${data.totalLaps} laps`],
    csv: () => data.events.map((e) => ({
      lap: e.lap, type: MOMENT_LABEL[e.type] || e.type, description: clean(e.text),
    })),
    note: "Automatic rule-based detection over the lap data: position changes outside pit cycles, stops that result in a change of order, and flag periods.",
  }).node;
}
