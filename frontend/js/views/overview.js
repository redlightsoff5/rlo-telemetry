/* ==========================================================================
   SESSION OVERVIEW
   --------------------------------------------------------------------------
   The answer to "what happened" before anything else. Six KPI cards, three to
   five rule-based conclusions, and three previews that lead into the deep
   sections. No chart wall on arrival.
   ========================================================================== */

import { el, mount } from "../dom.js";
import { api } from "../api.js";
import { state, exportContext } from "../state.js";
import { withState, emptyState } from "../ui/states.js";
import { chartCard } from "../ui/card.js";
import { createChart } from "../charts/engine.js";
import { linesSpec } from "../charts/lines.js";
import { tipHtml, compoundPill } from "./pace.js";
import { dataTable, tableCard, driverCell } from "../ui/table.js";
import { toggle } from "../ui/controls.js";
import { DASH, lapTime, delta, num, readable, isNum, compoundColor, compoundLabel, compoundShort } from "../format.js";

export async function renderOverview(target, { navigate, trackChart }) {
  return withState(target, async () => {
    const data = await api.overview(state.base);
    state.meta = data;
    return build(data, navigate, trackChart);
  }, { steps: ["Downloading the session timing", "Processing laps", "Working out the indicators"] });
}

function build(data, navigate, trackChart) {
  const root = el("div");

  root.append(
    el("div.section-head",
      el("div",
        el("h2", {}, "Session overview"),
        el("p.lede", {}, "What happened in this session, in six numbers and a few calculated conclusions.")),
      el("div.rule")),
    kpiGrid(data.kpis),
  );

  if (data.provisional) {
    root.append(el("div.notice.info",
      el("span.dot"),
      el("div", {}, "Recent session: F1 is still publishing data, so some figures may change. Reload in a few minutes for the final version.")));
    // A session that may still be running gets the timing tower here, where it
    // is useful, instead of a permanent tab that is empty for every past
    // session.
    const liveSlot = el("div");
    root.append(liveSlot);
    loadLiveTower(liveSlot);
  }

  root.append(insightsBlock(data));
  root.append(snapshotBlock(data, navigate));
  root.append(filteringBlock(data));

  /* The session's own classification. A race carries it in the Carrera view,
     which does not exist for practice or qualifying — so those sessions had a
     final table with nowhere to be. It is the SAME card, imported rather than
     rewritten, and it loads without blocking the page like everything else
     here. */
  const resultsSlot = el("div");
  const weatherSlot = el("div");
  const briefingSlot = el("div");
  root.append(resultsSlot, weatherSlot, briefingSlot);
  if (state.kind !== "race") loadResults(resultsSlot);
  loadWeather(weatherSlot, trackChart);
  loadBriefing(briefingSlot);

  return root;
}

/* ---------------- Session classification ---------------- */
async function loadResults(slot) {
  let data;
  try {
    data = await api.results(state.base);
  } catch {
    return;                                   // no classification published yet
  }
  if (!data?.results?.length) return;
  const { resultsCard } = await import("./race.js");
  mount(slot, resultsCard(data));
}

/* ---------------- KPI cards ---------------- */
function kpiGrid(kpis = []) {
  return el("div.kpi-grid", kpis.map((kpi) => {
    const missing = kpi.value == null;
    const value = missing
      ? DASH
      : (typeof kpi.value === "number" ? formatKpiNumber(kpi) : String(kpi.value));
    return el("div.kpi", {
      style: kpi.color ? { borderLeftColor: readable(kpi.color) } : null,
      title: kpi.note || "",
    },
      el("div.label", {}, kpi.label),
      el("div", { class: `value${missing ? " empty" : ""}` },
        value,
        !missing && kpi.unit ? el("span.unit", {}, kpi.unit) : null),
      kpi.driver ? el("div.who", {}, kpi.driver) : null,
      kpi.note ? el("div.note", {}, kpi.note) : null,
      kpi.kind === "derived" ? el("span.badge-derived", { title: "A derived metric, not a direct measurement" }, "derived") : null);
  }));
}

function formatKpiNumber(kpi) {
  if (!isNum(kpi.value)) return DASH;
  return kpi.unit === "km/h" || kpi.unit === "laps"
    ? String(Math.round(kpi.value))
    : kpi.value.toFixed(1);
}

/* ---------------- Insights ---------------- */
function insightsBlock(data) {
  const insights = data.insights || [];
  const card = chartCard({
    id: "insights",
    title: "Session conclusions",
    filename: "conclusions",
    methodology: data.methodology,
    context: () => exportContext(),
    csv: () => insights.map((insight, i) => ({
      n: i + 1,
      conclusion: insight.text,
      how_it_is_calculated: insight.how,
      metric: insight.metric ?? "",
    })),
  });
  card.setMeta(["deterministic rules", "no automatic interpretation"]);

  if (!insights.length) {
    card.setBody(emptyState("No conclusions", "This session does not have enough representative laps to draw reliable conclusions."));
    return card.node;
  }

  const list = el("div.insights");
  insights.forEach((insight, i) => {
    const node = el("div.insight",
      el("div.idx", {}, String(i + 1).padStart(2, "0")),
      el("div.body",
        el("div.text", {}, insight.text),
        el("button.how-toggle", {
          type: "button",
          onclick: () => node.classList.toggle("open"),
        }, "How it is calculated"),
        el("div.how", {}, insight.how)));
    list.append(node);
  });
  card.setBody(list);
  // Prose, so the export renderer gets prose columns: no monospace, and the
  // conclusion column takes the width it needs.
  card.setTableExport(() => ({
    head: [{ label: "#", align: "right" }, { label: "Conclusion", align: "left" }],
    rows: insights.map((insight, i) => ({
      cells: [
        { text: String(i + 1).padStart(2, "0"), dim: true },
        { text: insight.text, mono: false },
      ],
    })),
  }));
  return card.node;
}

/* ---------------- Snapshot ---------------- */
function snapshotBlock(data, navigate) {
  const snap = data.snapshot || {};
  const cards = [];

  if (snap.pace?.length) {
    cards.push(snapCard({
      title: "Pace",
      subtitle: "Median of representative laps",
      rows: snap.pace.map((r) => ({
        color: r.color,
        name: r.driver,
        value: lapTime(r.median),
        aux: r.delta ? delta(r.delta) : null,
      })),
      go: "See the pace distribution",
      onClick: () => navigate("pace"),
    }));
  }

  if (snap.sectors?.length) {
    cards.push(snapCard({
      title: "Sectors",
      subtitle: "Outright best time in each sector",
      rows: snap.sectors.map((s) => ({
        color: s.color,
        name: `S${s.sector}`,
        value: num(s.seconds, 3),
        aux: s.driver,
      })),
      go: "See the sector matrix",
      onClick: () => navigate("sectors"),
    }));
  }

  if (snap.speed?.length) {
    cards.push(snapCard({
      title: "Speed",
      subtitle: "Highest speed trap per driver",
      rows: snap.speed.map((s) => ({
        color: s.color,
        name: s.driver,
        value: `${Math.round(s.speed)} km/h`,
        aux: s.delta ? num(s.delta, 0) : null,
      })),
      go: "See the speed ranking",
      onClick: () => navigate("sectors"),
    }));
  }

  if (!cards.length) return el("div");
  return el("div",
    el("div.section-head",
      el("div", el("h2", {}, "Where to start")),
      el("div.rule")),
    el("div.snapshot-grid", cards));
}

function snapCard({ title, subtitle, rows, go, onClick }) {
  return el("button.snap", { type: "button", onclick: onClick },
    el("div",
      el("h4", {}, title),
      el("div.micro", { style: { textTransform: "none", letterSpacing: "0" } }, subtitle)),
    el("div.rows", rows.map((r) => el("div.row",
      el("span.bar", { style: { background: readable(r.color) } }),
      el("span.name", {}, r.name),
      r.aux ? el("span.micro", { style: { textTransform: "none" } }, r.aux) : null,
      el("span.val", {}, r.value)))),
    el("div.go", {}, `${go} →`));
}

/* ---------------- Weather ---------------- */
async function loadWeather(slot, trackChart) {
  let data;
  try {
    data = await api.weather(state.base);
  } catch {
    return;                                   // no weather feed for this session
  }
  if (!data.minutes?.length) return;

  const card = chartCard({
    id: "weather",
    title: "Session conditions",
    filename: "weather",
    methodology: {
      source: "The circuit's weather station, published with the session timing (FastF1).",
      filtering: "Every reading recorded during the session is shown.",
      calculation: "No derived calculation: these are the readings as they came, placed at the session minute they were taken.",
      assumptions: "The station sits at the circuit, so it may not reflect rain localised in a single sector.",
      limitations: "Track temperature is one measurement point, not a map of the layout.",
    },
    context: () => exportContext(),
    csv: () => data.minutes.map((m, i) => ({
      minute: m, airTemp: data.airTemp[i], trackTemp: data.trackTemp[i],
      humidity: data.humidity[i], wind: data.windSpeed[i], rainfall: data.rainfall[i],
    })),
  });

  const box = el("div.chart");
  card.setBody(box);
  card.setMeta([
    `${data.minutes.length} readings`,
    data.raining ? "rain recorded" : "no rain",
  ]);
  if (data.raining) {
    card.setNote("Rain was recorded during the session: lap times from those stretches are not comparable with dry-track ones.");
  }

  const weatherSpec = () =>linesSpec({
    series: [
      {
        id: "track", label: "Track", color: "#e8a33b", highlight: true,
        points: data.minutes.map((m, i) => ({ x: m, y: data.trackTemp[i] })).filter((d) => isNum(d.y)),
      },
      {
        id: "air", label: "Air", color: "#46d5c8", highlight: true, styleIndex: 1,
        points: data.minutes.map((m, i) => ({ x: m, y: data.airTemp[i] })).filter((d) => isNum(d.y)),
      },
    ],
    yLabel: "Temperature (°C)",
    xLabel: "Session minute",
    yFormat: (v) => `${v.toFixed(0)}°`,
    xFormat: (v) => String(Math.round(v)),
    labelEnds: true,
    tooltip: ({ x }) => {
      const i = data.minutes.findIndex((m) => m >= x);
      const idx = i < 0 ? data.minutes.length - 1 : i;
      return tipHtml(`Minute ${Math.round(x)}`, "#e8a33b", [
        ["Track", isNum(data.trackTemp[idx]) ? `${data.trackTemp[idx].toFixed(1)} °C` : DASH],
        ["Air", isNum(data.airTemp[idx]) ? `${data.airTemp[idx].toFixed(1)} °C` : DASH],
        ["Humidity", isNum(data.humidity[idx]) ? `${Math.round(data.humidity[idx])} %` : DASH],
        ["Wind", isNum(data.windSpeed[idx]) ? `${data.windSpeed[idx].toFixed(1)} m/s` : DASH],
        ["Rain", data.rainfall[idx] ? "Yes" : "No"],
      ]);
    },
  });
  const chart = trackChart(createChart(box, weatherSpec()));
  card.setChart(chart, weatherSpec);
  mount(slot, card.node);
}

/* ---------------- GP history ---------------- */
async function loadBriefing(slot) {
  let data;
  try {
    data = await api.briefing(state.base);
  } catch {
    return;                                   // no history available
  }
  if (!data.editions?.length) return;

  const deep = data.deep;
  const stats = [];
  if (isNum(data.summary?.poleWinPct)) {
    stats.push(["Pole wins", `${Math.round(data.summary.poleWinPct)} %`, `${data.editions.length} editions`]);
  }
  if (isNum(data.summary?.avgAbsChange)) {
    stats.push(["Average grid → finish change", `${data.summary.avgAbsChange.toFixed(1)}`, "positions"]);
  }
  if (deep) {
    if (isNum(deep.medianStops)) stats.push(["Typical stops", String(deep.medianStops), `${deep.year} edition`]);
    if (isNum(deep.pitLoss)) stats.push(["Cost of stopping", `${deep.pitLoss.toFixed(1)} s`, "estimated net loss"]);
    stats.push(["Safety Car", deep.hadSC ? `Yes · ${deep.scLaps} laps` : "No", `${deep.year} edition`]);
  }

  mount(slot,
    el("div.section-head", el("div", el("h2", {}, "Grand Prix record")), el("div.rule")),
    stats.length ? el("div.kpi-grid", stats.map(([label, value, note]) =>
      el("div.kpi", el("div.label", {}, label), el("div.value", {}, value),
        note ? el("div.note", {}, note) : null))) : null,
    tableCard({
      id: "gp-history",
      title: "Recent editions",
      filename: "gp-record",
      methodology: {
        source: "Historical results from the same Grand Prix (Ergast) and data from the latest edition via FastF1.",
        filtering: "Up to five previous seasons in which the event was run.",
        calculation: "No calculation in the table. The indicators above are percentages and medians over those editions.",
        assumptions: "The same Grand Prix is identified by name or locality.",
        limitations: "A change of layout or date makes editions not strictly comparable.",
      },
      context: () => exportContext(),
      head: [
        { label: "Year", sticky: true },
        { label: "Winner", align: "left" },
        { label: "Team", align: "left" },
        { label: "From" },
        { label: "Pole" },
        { label: "Pole won?" },
      ],
      rows: data.editions.map((e) => [
        el("td.col-driver", {}, e.year),
        el("td", { style: { textAlign: "left", fontFamily: "var(--font)" } }, e.winner || DASH),
        el("td", { style: { textAlign: "left", fontFamily: "var(--font)" } }, e.winnerTeam || DASH),
        isNum(e.winnerGrid) ? `P${Math.round(e.winnerGrid)}` : null,
        e.pole || null,
        el("td", { class: e.poleWon ? "" : "none" }, e.poleWon ? "Yes" : "No"),
      ]),
      meta: [data.event || "", `${data.editions.length} editions`],
      csv: () => data.editions.map((e) => ({
        year: e.year, winner: e.winner, team: e.winnerTeam,
        fromGrid: e.winnerGrid, pole: e.pole, poleWon: e.poleWon,
        avgPositionChange: e.avgAbsChange,
      })),
      note: "The same Grand Prix in previous seasons. It is context for the circuit, not a prediction.",
    }).node);
}

/* ---------------- Live timing tower ---------------- */
async function loadLiveTower(slot) {
  let timer = null;
  let rows = [];

  const badge = el("span.session-tag.live-tag.hidden", {}, "● LIVE");
  const body = el("div");

  const card = chartCard({
    id: "live-tower",
    title: "Timing tower",
    filename: "timing-tower",
    methodology: {
      source: "The last lap F1 timing published for each car.",
      filtering: "None: the tower is the raw state of the session, pit laps and slow laps included.",
      calculation: "No calculation. Position, last lap, best lap, compound, tyre life and stops exactly as timing publishes them.",
      assumptions: "During a running session the values change; outside one they are the final published state.",
      limitations: "Timing can be slow to publish a car's last lap. A value that has not arrived is shown as \u201c\u2014\u201d.",
    },
    context: () => exportContext(),
    csv: () => rows.map((r) => ({
      position: r.position, driver: r.driver, team: r.team,
      lap: r.lap, last_lap: r.lastLap, best_lap: r.bestLap,
      compound: r.compound || "", tyre_life_laps: r.tyreLife, stops: r.stops,
    })),
  });
  card.titleNode.append(" ", badge);
  card.setBody(body);
  card.setMeta(["the last lap published by timing"]);
  card.setControls([
    toggle({
      label: "Auto 15 s",
      checked: false,
      title: "Refresh every 15 seconds",
      onChange: (on) => {
        clearInterval(timer);
        if (on) timer = setInterval(refresh, 15000);
      },
    }),
    el("button.tool-btn", { type: "button", onclick: () => refresh() }, "Refresh"),
  ]);
  card.setTableExport(() => ({
    head: [
      { label: "Pos", align: "right" }, { label: "Driver", align: "left" },
      { label: "Lap" }, { label: "Last" }, { label: "Best" },
      { label: "Comp." }, { label: "Life" }, { label: "Stops" },
    ],
    rows: rows.map((r) => ({
      accent: r.color,
      cells: [
        { text: r.position ?? DASH },
        { text: r.driver, bold: true },
        { text: r.lap ?? DASH, dim: r.lap == null },
        { text: r.lastLap || DASH, dim: !r.lastLap },
        { text: r.bestLap || DASH, bold: !!r.isOverallBest },
        { text: r.compound ? compoundShort(r.compound) : DASH, pill: r.compound ? compoundColor(r.compound) : null },
        { text: isNum(r.tyreLife) ? String(Math.round(r.tyreLife)) : DASH, dim: !isNum(r.tyreLife) },
        { text: r.stops ?? DASH, dim: r.stops == null },
      ],
    })),
  }));

  mount(slot, card.node);
  // Stop polling when the card leaves the page.
  const observer = new MutationObserver(() => {
    if (!card.node.isConnected) { clearInterval(timer); observer.disconnect(); }
  });
  observer.observe(document.body, { childList: true, subtree: true });

  await refresh();

  async function refresh() {
    try {
      const data = await api.live(state.base);
      badge.classList.toggle("hidden", !data.live);
      rows = data.rows || [];
      if (!rows.length) {
        mount(body, emptyState("No timing tower yet", data.message
          || "F1 has not published data for this session yet."));
        return;
      }
      mount(body, dataTable({
        head: [
          { label: "Pos", sticky: true },
          { label: "Driver", align: "left" },
          { label: "Lap" }, { label: "Last" }, { label: "Best" },
          { label: "Comp." }, { label: "Life" }, { label: "Stops" },
        ],
        rows: rows.map((r) => [
          el("td.col-driver", {}, r.position ?? DASH),
          driverCell(r.driver, { color: r.color, team: r.team, sticky: false }),
          r.lap ?? null,
          r.lastLap ?? null,
          el("td", { class: r.isOverallBest ? "best" : "" }, r.bestLap || DASH),
          r.compound ? el("td", compoundPill(r.compound)) : null,
          isNum(r.tyreLife) ? Math.round(r.tyreLife) : null,
          r.stops ?? null,
        ]),
      }));
    } catch (error) {
      mount(body, emptyState("Tower not available", error.message));
    }
  }
}

/* ---------------- Filtering transparency ---------------- */
const REMOVAL_LABELS = {
  noTime: "no time",
  pitLap: "pit in/out lap",
  deleted: "deleted",
  neutralised: "SC / VSC / red",
  yellow: "yellow flag",
  offPace: "off the pace",
};

export function filteringSummary(filtering) {
  if (!filtering) return null;
  const removed = Object.entries(filtering.removed || {})
    .map(([key, value]) => `${REMOVAL_LABELS[key] || key}: ${value}`);
  return el("div.filter-summary",
    el("span", {}, ["n = ", el("b", {}, `${filtering.kept}`), " representative laps of ", el("b", {}, `${filtering.total}`)]),
    ...removed.map((text) => el("span", {}, text)));
}

function filteringBlock(data) {
  const counts = data.counts || {};
  const filtering = data.filtering || {};
  const removed = Object.entries(filtering.removed || {});

  // One list of facts, rendered three ways: as the summary on the page, as the
  // CSV, and as the export table.
  const facts = () => [
    { item: "drivers", value: counts.drivers ?? "", unit: "" },
    { item: "laps recorded", value: counts.laps ?? "", unit: "laps" },
    { item: "representative laps", value: counts.cleanLaps ?? "", unit: "laps" },
    ...removed.map(([key, value]) => ({
      item: `discarded · ${REMOVAL_LABELS[key] || key}`, value, unit: "laps",
    })),
    { item: "compounds used", value: (counts.compounds || []).join(" "), unit: "" },
    ...conditionRows(data.conditions),
  ];

  const card = chartCard({
    id: "session-data",
    title: "Session data",
    filename: "session-data",
    methodology: data.methodology,
    context: () => exportContext(),
    csv: facts,
  });
  card.setMeta([
    `${counts.drivers ?? DASH} drivers`,
    `${counts.laps ?? DASH} laps recorded`,
    `${counts.cleanLaps ?? DASH} representative`,
  ]);
  card.setBody(
    filteringSummary(data.filtering),
    counts.compounds?.length
      ? el("div.filter-summary", { style: { marginTop: "8px" } },
        el("span", {}, ["compounds used: ", el("b", {}, counts.compounds.join(" · "))]))
      : null,
    conditionsRow(data.conditions));
  card.setTableExport(() => ({
    head: [{ label: "Item", align: "left" }, { label: "Value", align: "right" }, { label: "Unit", align: "left" }],
    rows: facts().map((row) => ({
      cells: [
        { text: row.item, mono: false },
        { text: String(row.value ?? DASH) },
        { text: row.unit || DASH, mono: false, dim: !row.unit },
      ],
    })),
  }));
  return card.node;
}

/** The session's conditions as flat rows, for the CSV and the export table. */
function conditionRows(conditions) {
  if (!conditions) return [];
  const rows = [];
  if (isNum(conditions.airTemp)) rows.push({ item: "air temperature", value: conditions.airTemp.toFixed(1), unit: "°C" });
  if (isNum(conditions.trackTemp)) rows.push({ item: "track temperature", value: conditions.trackTemp.toFixed(1), unit: "°C" });
  if (isNum(conditions.humidity)) rows.push({ item: "humidity", value: Math.round(conditions.humidity), unit: "%" });
  if (isNum(conditions.wind)) rows.push({ item: "peak wind", value: conditions.wind.toFixed(1), unit: "m/s" });
  rows.push({ item: "rain recorded", value: conditions.rain ? "yes" : "no", unit: "" });
  return rows;
}

function conditionsRow(conditions) {
  if (!conditions) return null;
  const parts = [];
  if (isNum(conditions.airTemp)) parts.push(`air ${conditions.airTemp.toFixed(1)} °C`);
  if (isNum(conditions.trackTemp)) parts.push(`track ${conditions.trackTemp.toFixed(1)} °C`);
  if (isNum(conditions.humidity)) parts.push(`humidity ${Math.round(conditions.humidity)} %`);
  if (isNum(conditions.wind)) parts.push(`peak wind ${conditions.wind.toFixed(1)} m/s`);
  if (conditions.rain) parts.push("rain recorded");
  if (!parts.length) return null;
  return el("div.filter-summary", { style: { marginTop: "8px" } },
    ...parts.map((p) => el("span", {}, p)));
}
