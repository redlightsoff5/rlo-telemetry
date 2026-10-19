/* ==========================================================================
   TEMPORADA
   --------------------------------------------------------------------------
   Deliberately a separate context from a session. Championship state, the
   development race, driver duels and the season's shape never appear mixed in
   with the telemetry of a Friday practice.
   ========================================================================== */

import { el, mount } from "../dom.js";
import { api } from "../api.js";
import { state } from "../state.js";
import { withState, emptyState } from "../ui/states.js";
import { chartCard } from "../ui/card.js";
import { searchableSelect, groupByTeam } from "../ui/controls.js";
import { createChart } from "../charts/engine.js";
import { linesSpec } from "../charts/lines.js";
import { rankingSpec } from "../charts/ranking.js";
import { radarSpec } from "../charts/radar.js";
import { tableCard, dataTable, driverCell, textCell, numCell } from "../ui/table.js";
import { simulate, earliestTitles, duplicates } from "../championshipSim.js";
import { tipHtml } from "./pace.js";
import { DASH, num, pct, isNum, readable } from "../format.js";

const seasonContext = () => ({ event: `Season ${state.year}`, session: "" });

/* ========================================================================== */
/* Standings                                                                   */
/* ========================================================================== */
export async function renderStandings(target) {
  return withState(target, async () => {
    const data = await api.standings(state.year);
    return el("div",
      head("Championship standings", `The official ${data.year} championship picture.`),
      el("div.grid-2",
        standingsTable("Drivers", data.drivers, true),
        standingsTable("Constructors", data.constructors, false)));
  }, { steps: ["Downloading the standings"] });
}

function standingsTable(title, rows, showTeam) {
  if (!rows?.length) {
    return el("section.card",
      el("header.card-head", el("div.head-text", el("h3", {}, title))),
      el("div.card-body", emptyState("No data", "There is no standings table for this season yet.")));
  }
  const head = [
    { label: "Pos", sticky: true },
    { label: "Name", align: "left" },
    ...(showTeam ? [{ label: "Team", align: "left" }] : []),
    { label: "Points" }, { label: "Wins" },
  ];
  const body = rows.map((r) => [
    el("td.col-driver", {}, r.position ?? DASH),
    textCell(r.name),
    ...(showTeam ? [textCell(r.team)] : []),
    numCell(r.points, { format: (v) => num(v, 0) }),
    numCell(r.wins, { format: (v) => num(v, 0) }),
  ]);
  return tableCard({
    id: `standings-${showTeam ? "drivers" : "teams"}`,
    title,
    filename: `standings-${showTeam ? "drivers" : "constructors"}`,
    methodology: {
      source: "The official championship standings (Ergast).",
      filtering: "Every scoring round so far.",
      calculation: "No calculation: these are the published points, sprints included.",
      assumptions: "None.",
      limitations: "A penalty applied after publication can take a while to show up here.",
    },
    context: seasonContext,
    head,
    rows: body,
    meta: [`${rows.length} ${showTeam ? "drivers" : "teams"}`],
    csv: () => rows.map((r) => ({
      posicion: r.position, nombre: r.name, equipo: r.team, puntos: r.points, victorias: r.wins,
    })),
  }).node;
}

/* ========================================================================== */
/* Championship calculator                                                     */
/* ========================================================================== */
export async function renderChampionship(target) {
  return withState(target, async () => {
    const data = await api.championship(state.year);
    const leader = data.drivers[0];
    const root = el("div",
      head("Championship calculator", "Who can still be champion, and how much is left to seal it."),
      el("div.kpi-grid",
        kpi("Rounds run", `${data.completed} / ${data.totalRounds}`),
        kpi("Rounds left", String(data.remaining)),
        kpi("Points available", String(data.maxRemaining), data.sprintsLeft ? "max. per driver, sprints included" : "max. per driver"),
        kpi("Leader", leader?.name || DASH, leader ? `${num(leader.points, 0)} points` : null),
        kpi("Still in it", String(data.drivers.filter((d) => d.alive).length), "drivers mathematically alive")));

    if (leader?.clinched) {
      root.append(el("div.notice.info", el("span.dot"),
        el("div", {}, `${leader.name} is already mathematically champion: nobody can catch them with the points that remain.`)));
    } else if (leader && isNum(leader.needToClinch)) {
      root.append(el("div.notice", el("span.dot"),
        el("div", {}, `${leader.name} needs ${leader.needToClinch} more points to seal the title, even if ${leader.rival || "the closest challenger"} wins every race that remains.`)));
    }

    root.append(champTable("Drivers", data.drivers), champTable("Constructors", data.constructors));
    const sprints = data.sprintsLeft
      ? ` plus 8 for each of the ${data.sprintsLeft} sprint${data.sprintsLeft === 1 ? "" : "s"} still to come`
      : "";
    root.append(el("section.card", el("div.card-note", { style: { borderTop: 0 } },
      `A driver can still collect 25 points per remaining race${sprints}. A constructor runs two cars, so its best weekend is a 1–2 finish: 43 per race${data.sprintsLeft ? " and 15 per sprint" : ""}. A tie on points is treated as still open.`)));
    return root;
  }, { steps: ["Downloading the standings", "Working out the scenarios"] });
}

function champTable(title, rows) {
  if (!rows?.length) return el("div");
  const head = [
    { label: "Name", sticky: true, align: "left" },
    { label: "Points" }, { label: "Gap" },
    { label: "Maximum possible" }, { label: "Can still win?" },
  ];
  const body = rows.map((r) => [
    driverCell(r.name, { color: r.color }),
    numCell(r.points, { format: (v) => num(v, 0) }),
    r.gap ? `−${num(r.gap, 0)}` : el("td.none", {}, "—"),
    numCell(r.maxPoints, { format: (v) => num(v, 0) }),
    el("td", { class: r.alive ? "" : "none" }, r.alive ? "Yes" : "No"),
  ]);
  return tableCard({
    id: `championship-${title.toLowerCase()}`,
    title,
    filename: `championship-${title.toLowerCase()}`,
    methodology: {
      source: "The official standings and the season calendar.",
      filtering: "Every round run so far.",
      calculation: "Maximum possible = current points plus the most the entry can still score: 25 per race left (+8 per sprint left) for a driver, 43 per race (+15 per sprint) for a constructor's two cars. A contender stays alive if that maximum reaches the leader.",
      assumptions: "A win in every remaining race; the fastest lap no longer scores.",
      limitations: "It ignores tie-breaks on countback and penalties applied after publication.",
    },
    context: seasonContext,
    head,
    rows: body,
    meta: [`${rows.length} in the table`],
    csv: () => rows.map((r) => ({
      name: r.name, points: r.points, gap: r.gap,
      maxPossible: r.maxPoints, canWin: r.alive,
    })),
  }).node;
}

/* ========================================================================== */
/* Development race                                                            */
/* ========================================================================== */
export async function renderDevelopment(target, { trackChart }) {
  return withState(target, async () => {
    const data = await api.development(state.year);
    const card = chartCard({
      id: "development",
      title: "Development race",
      filename: "development",
      methodology: {
        source: "Qualifying results from every Grand Prix (Ergast).",
        filtering: "Per round, each team's best time across Q1, Q2 and Q3 is taken.",
        calculation: "The percentage gap to that round's pole. A percentage neutralises circuit length, so rounds are comparable with each other.",
        assumptions: "A team's best time represents the car's potential that weekend.",
        limitations: "A wet qualifying or an early elimination distorts that round's point; the trend matters more than any single one.",
      },
      context: seasonContext,
      csv: () => data.teams.flatMap((t) => t.points.map((p) => ({
        team: t.team, round: p.round, gapPole: p.gap,
      }))),
    });
    const box = el("div.chart");
    card.setBody(box);
    card.setMeta([`${data.teams.length} teams`, `${data.rounds.length} qualifying sessions`]);
    const devSpec = () =>linesSpec({
      series: data.teams.map((t) => ({
        id: t.team, label: shortTeam(t.team), color: t.color, highlight: true,
        points: t.points.filter((p) => isNum(p.gap)).map((p) => ({ x: p.round, y: p.gap })),
      })),
      invertY: true,
      yLabel: "% off pole",
      xLabel: "Round",
      yFormat: (v) => `${v.toFixed(1)} %`,
      xFormat: (v) => String(Math.round(v)),
      labelEnds: true,
      tooltip: ({ x }) => tipHtml(`Round ${x}`, "#46d5c8",
        data.teams
          .map((t) => [shortTeam(t.team), fmtGap(t.points.find((p) => p.round === x)?.gap)])
          .filter(([, v]) => v !== DASH)
          .slice(0, 11)),
    });
    const chart = trackChart(createChart(box, devSpec()));
    card.setChart(chart, devSpec);
    card.setNote("Lower = closer to pole. The curve shows whether a team is improving or losing ground across the year.");
    return el("div", head("Development race", "Who improves the car across the season."), card.node);
  }, { steps: ["Downloading the season's qualifying", "Working out the gaps to pole"] });
}

const fmtGap = (v) => (isNum(v) ? `${v.toFixed(2)} %` : DASH);

/* ========================================================================== */
/* Head to head                                                                */
/* ========================================================================== */
export async function renderH2H(target, { trackChart }) {
  return withState(target, async () => {
    const list = await api.h2h(state.year);
    if (!list.drivers?.length) return emptyState("No data", "No races have been run in this season yet.");
    const ui = { a: list.drivers[0].code, b: list.drivers[1]?.code };
    const slot = el("div");
    /* Two searchable combos rather than two native selects spanning the page.
       The combo carries the team colour and the driver's full name, is
       searchable across twenty-three drivers, and is the control the rest of
       the app already uses for picking a driver. */
    const groups = groupByTeam(list.drivers.map((d) => ({ ...d, driver: d.code })));
    const pickA = searchableSelect({
      label: "Driver A", groups, value: ui.a,
      onChange: (v) => { ui.a = v; load(); },
    });
    const pickB = searchableSelect({
      label: "Driver B", groups, value: ui.b,
      onChange: (v) => { ui.b = v; load(); },
    });
    const root = el("div",
      head("Head to head", "A season-long duel between two drivers, with their percentile against the whole grid."),
      el("div.duel-picker", pickA, el("span.duel-vs", {}, "vs"), pickB),
      slot);
    load();
    return root;

    async function load() {
      if (!ui.a || !ui.b || ui.a === ui.b) {
        mount(slot, emptyState("Pick two different drivers", "The duel compares two drivers from the same season."));
        return;
      }
      mount(slot, el("div.skeleton", { style: { height: "320px" } }));
      try {
        const data = await api.h2h(state.year, ui.a, ui.b);
        mount(slot, duelBlock(data, trackChart));
      } catch (error) {
        mount(slot, emptyState("Not available", error.message));
      }
    }
  }, { steps: ["Downloading the season"] });
}

function duelBlock(data, trackChart) {
  const { d1, d2, duels } = data;
  const card = chartCard({
    id: "h2h-radar",
    title: "Compared profile",
    filename: `h2h-${d1.code}-${d2.code}`,
    methodology: {
      source: "Race, sprint and grid results from the whole season (Ergast).",
      filtering: "Every round run in which both drivers have a result.",
      calculation: "Each axis is the driver's percentile within the grid on that metric. Consistency uses the median absolute deviation of their finishing positions, not the standard deviation, so a single bad race cannot dominate it. Recoveries only count races started from P4 or worse, where there was real room to gain places.",
      assumptions: "Percentile 100 = best on the grid on that metric this season.",
      limitations: "It compares results, not raw pace: car reliability and team strategy feed into several axes.",
    },
    context: seasonContext,
    csv: () => data.radarAxes.map((axis, i) => ({
      metric: axis, [d1.code]: d1.radar[i], [d2.code]: d2.radar[i],
    })),
  });

  const box = el("div.chart");
  card.setBody(box);
  const radarChartSpec = () =>radarSpec({
    axes: data.radarAxes,
    entries: [
      { id: d1.code, label: d1.code, color: d1.color, values: d1.radar },
      { id: d2.code, label: d2.code, color: d2.color, values: d2.radar },
    ],
    tooltip: ({ entry, axis, value }) => tipHtml(entry.label, entry.color, [
      [axis, `percentile ${Math.round(value)}`],
    ]),
  });
  const chart = trackChart(createChart(box, radarChartSpec()));
  card.setChart(chart, radarChartSpec);
  card.setMeta([`${d1.code} vs ${d2.code}`, `${data.rounds.length} rounds`]);

  return el("div",
    el("div.kpi-grid",
      kpi(`${d1.code} points`, num(d1.points, 0), d1.team, d1.color),
      kpi(`${d2.code} points`, num(d2.points, 0), d2.team, d2.color),
      kpi("Race duel", `${duels.race[0]} – ${duels.race[1]}`),
      kpi("Qualifying duel", `${duels.quali[0]} – ${duels.quali[1]}`),
      ...(data.hasSprints ? [kpi("Sprint duel", `${duels.sprint[0]} – ${duels.sprint[1]}`)] : [])),
    card.node,
    roundsTable(data));
}

function roundsTable(data) {
  /* A car that was lapped finished the race. Reporting that as an abandonment
     was the Season view's oldest data defect: roughly half a field is
     classified "Lapped", so half the field read as retired. The three ways a
     race can end early are now distinguished, because they mean different
     things — a car that never started did not break down. */
  const OUTCOME = {
    retired: ["DNF", "Retired"],
    dns: ["DNS", "Did not start"],
    dsq: ["DSQ", "Disqualified"],
  };
  const posCell = (value, outcome) => {
    const mark = OUTCOME[outcome];
    if (mark) return el("td.none", { title: mark[1] }, mark[0]);
    return isNum(value) ? el("td", {}, `P${value}`) : el("td.none", {}, DASH);
  };
  const head = [
    { label: "GP", sticky: true, align: "left" },
    { label: `${data.d1.code} grid` }, { label: `${data.d1.code} finish` },
    { label: `${data.d2.code} grid` }, { label: `${data.d2.code} finish` },
  ];
  const rows = data.rounds.map((r) => [
    textCell(r.name, { sticky: true }),
    posCell(r.g1), posCell(r.p1, r.outcome1),
    posCell(r.g2), posCell(r.p2, r.outcome2),
  ]);
  return tableCard({
    id: "h2h-rounds",
    title: "Round by round",
    filename: `h2h-${data.d1.code}-${data.d2.code}-rounds`,
    methodology: {
      source: "Race and grid results from each round (Ergast).",
      filtering: "Rounds in which both drivers have a result.",
      calculation: "No calculation: the published positions. A lapped car FINISHED the race; DNF marks a retirement, DNS a failure to start and DSQ a disqualification.",
      assumptions: "None.",
      limitations: "It does not reflect penalties applied outside the published result.",
    },
    context: seasonContext,
    head,
    rows,
    meta: [`${data.rounds.length} races`],
    csv: () => data.rounds.map((r) => ({
      round: r.round, gp: r.name,
      [`${data.d1.code}_grid`]: r.g1, [`${data.d1.code}_finish`]: r.p1, [`${data.d1.code}_outcome`]: r.outcome1,
      [`${data.d2.code}_grid`]: r.g2, [`${data.d2.code}_finish`]: r.p2, [`${data.d2.code}_outcome`]: r.outcome2,
    })),
  }).node;
}

/* ========================================================================== */
/* Driver ranking                                                              */
/* ========================================================================== */
export async function renderRanking(target, { trackChart }) {
  return withState(target, async () => {
    const data = await api.ranking(state.year);
    const card = chartCard({
      id: "ranking",
      title: "Form rating",
      filename: "driver-ranking",
      methodology: {
        source: "Race and sprint results from the season (Ergast).",
        filtering: "Every round run.",
        calculation: "A composite index: 50 % points per race, 20 % podium rate, 20 % average finishing position and 10 % finishing rate. The result is scaled so the leader sits at 100.",
        assumptions: "Points per race capture the combined performance of driver and car.",
        limitations: "It does not separate the driver from the car: an excellent driver in a slow car scores low. It measures results, not talent.",
      },
      context: seasonContext,
      csv: () => data.drivers.map((d) => ({
        driver: d.driver, name: d.name, team: d.team, rating: d.rating,
        points: d.points, wins: d.wins, podiums: d.podiums,
        avgFinish: d.avgFinish, finishRate: d.finishRate, placesGained: d.placesGained,
      })),
    });
    const box = el("div.chart");
    card.setBody(box);
    card.setMeta([`${data.drivers.length} drivers`, "index 0–100", "leader = 100"]);
    const rankingChartSpec = () =>rankingSpec({
      rows: data.drivers.map((d) => ({
        id: d.driver, label: d.driver, team: d.team, color: d.color,
        value: d.rating, payload: d,
      })),
      zeroBased: true,
      axisLabel: "Rating (0–100)",
      format: (v) => v.toFixed(1),
      tooltip: (row) => {
        const d = row.payload;
        return tipHtml(d.name, row.color, [
          ["Rating", num(d.rating, 1)],
          ["Points", num(d.points, 0)],
          ["Wins / podiums", `${d.wins} / ${d.podiums}`],
          ["Average finish", num(d.avgFinish, 1)],
          ["Races finished", pct(d.finishRate * 100, 0)],
          ["Places gained", num(d.placesGained, 0)],
        ], d.team);
      },
    });
    const chart = trackChart(createChart(box, rankingChartSpec()));
    card.setChart(chart, rankingChartSpec);
    card.setNote("It measures results, not talent in isolation: the car weighs heavily on this scale.");
    return el("div", head("Driver ranking", "A form rating worked out from the season's results."), card.node);
  }, { steps: ["Downloading the season's results", "Working out the rating"] });
}

/* ========================================================================== */
/* Season summary                                                              */
/* ========================================================================== */
export async function renderSeasonSummary(target, { trackChart }) {
  return withState(target, async () => {
    const data = await api.season(state.year);
    const card = chartCard({
      id: "season-progression",
      title: "Championship progression",
      filename: "championship-progression",
      methodology: {
        source: "Race and sprint results from each round (Ergast).",
        filtering: "Only rounds already run.",
        calculation: "Points accumulated round by round, sprint points included, so the totals match the official standings.",
        assumptions: "The eight drivers with the most points at the end of the available period are shown.",
        limitations: "It does not reflect penalties applied outside the published result.",
      },
      context: seasonContext,
      csv: () => data.progression.flatMap((s) => s.points.map((p, i) => ({
        driver: s.driver, round: data.labels[i], points: p,
      }))),
    });
    const box = el("div.chart");
    card.setBody(box);
    card.setMeta([`${data.rounds.length} rounds`, "cumulative points"]);
    const progressionChartSpec = () =>linesSpec({
      series: data.progression.map((s) => ({
        id: s.driver, label: s.driver, color: s.color, styleIndex: s.dash ? 1 : 0, highlight: true,
        points: s.points.map((p, i) => ({ x: data.labels[i], y: p })),
      })),
      yLabel: "Cumulative points",
      xLabel: "Round",
      yFormat: (v) => String(Math.round(v)),
      xFormat: (v) => String(Math.round(v)),
      labelEnds: true,
      tooltip: ({ x }) => {
        const index = data.labels.indexOf(x);
        return tipHtml(`Round ${x}`, "#46d5c8",
          data.progression.map((s) => [s.driver, index >= 0 ? num(s.points[index], 0) : DASH]));
      },
    });
    const chart = trackChart(createChart(box, progressionChartSpec()));
    card.setChart(chart, progressionChartSpec);

    const roundsHead = [
      { label: "R", sticky: true },
      { label: "Grand Prix", align: "left" },
      { label: "Winner", align: "left" },
      { label: "Team", align: "left" },
      { label: "Podium", align: "left" },
      { label: "Fastest lap" }, { label: "Sprint" },
    ];
    const roundsRows = data.rounds.map((r) => [
      el("td.col-driver", {}, r.round),
      textCell(r.name), textCell(r.winner), textCell(r.team),
      textCell((r.podium || []).join(" · ")),
      r.fastestLap || el("td.none", {}, DASH),
      el("td", { class: r.sprint ? "" : "none" }, r.sprint ? "Yes" : "—"),
    ]);

    return el("div",
      head("Season overview", "How the championship was built, round by round."),
      card.node,
      tableCard({
        id: "season-rounds",
        title: "Round by round",
        filename: "season-rounds",
        methodology: {
          source: "Results from each round (Ergast).",
          filtering: "Only rounds already run.",
          calculation: "No calculation: winner, team, podium, fastest lap and whether the weekend had a sprint.",
          assumptions: "None.",
          limitations: "The fastest lap only appears when Ergast publishes it.",
        },
        context: seasonContext,
        head: roundsHead,
        rows: roundsRows,
        meta: [`${data.rounds.length} races run`],
        csv: () => data.rounds.map((r) => ({
          round: r.round, gp: r.name, winner: r.winner, team: r.team,
          podium: (r.podium || []).join(" "), fastestLap: r.fastestLap, sprint: r.sprint,
        })),
      }).node);
  }, { steps: ["Downloading the season", "Working out the progression"] });
}

/* ========================================================================== */
/* Title simulator                                                             */
/* ========================================================================== */
export async function renderSimulator(target, { trackChart }) {
  return withState(target, async () => {
    const data = await api.championship(state.year);
    if (!data.calendar?.length) {
      return el("div", head("Title simulator", "Replay the rest of the championship."),
        emptyState("Nothing left to simulate", `The ${data.year} season has no races left to run.`));
    }
    const contenders = data.drivers.filter((d) => d.alive).map((d) => ({
      code: d.code, name: d.name, points: d.points, color: d.color, team: d.team,
    }));
    const byCode = Object.fromEntries(contenders.map((d) => [d.code, d]));
    const calendar = data.calendar;
    const results = {};                 // {round: {race: {CODE: pos}, sprint: {...}}}
    const selects = [];                 // every input, so a preset can set them all
    let chart = null;

    const POSITIONS = [
      el("option", { value: "" }, "No result"),
      ...Array.from({ length: 10 }, (_, i) => el("option", { value: String(i + 1) }, `P${i + 1}`)),
      el("option", { value: "11" }, "P11 or out"),
    ];
    const setEntry = (round, kind, code, value) => {
      const slot = ((results[round] ||= {})[kind] ||= {});
      if (value === "" || value == null) delete slot[code]; else slot[code] = Number(value);
    };
    const pick = (round, kind, code) => {
      const select = el("select", {
        "aria-label": `${code}, ${kind === "sprint" ? "sprint" : "race"}, round ${round.round}`,
        onchange: (event) => { setEntry(round.round, kind, code, event.target.value); refresh(); },
      }, POSITIONS.map((o) => o.cloneNode(true)));
      select.dataset.round = round.round; select.dataset.kind = kind; select.dataset.code = code;
      selects.push(select);
      return select;
    };

    const roundCard = (round) => {
      const heads = ["Driver", "Race", ...(round.sprint ? ["Sprint"] : [])];
      return el("section.card.sim-round",
        el("header.card-head", el("div.head-text",
          el("h3", {}, `Round ${round.round} · ${round.name}`),
          round.sprint ? el("span.micro", {}, "Sprint weekend") : null)),
        el("div.card-body",
          el("div.sim-grid", { style: { gridTemplateColumns: `minmax(0,1.4fr) ${round.sprint ? "1fr 1fr" : "1fr"}` } },
            ...heads.map((h) => el("span.micro", {}, h)),
            ...contenders.flatMap((d) => [
              el("span.sim-driver", { style: { borderLeftColor: readable(d.color) } }, d.code),
              pick(round, "race", d.code),
              ...(round.sprint ? [pick(round, "sprint", d.code)] : []),
            ])),
          el("div.sim-warn", { "data-warn": round.round })));
    };

    const preset = (label, fill) => el("button.btn", { type: "button", onclick: () => {
      for (const k of Object.keys(results)) delete results[k];
      fill();
      selects.forEach((s) => { s.value = String(results[s.dataset.round]?.[s.dataset.kind]?.[s.dataset.code] ?? ""); });
      refresh();
    } }, label);
    const winsAll = (code) => () => calendar.forEach((r) => {
      setEntry(r.round, "race", code, 1);
      if (r.sprint) setEntry(r.round, "sprint", code, 1);
    });

    const out = el("div.sim-out");
    const rounds = el("div.sim-rounds", calendar.map(roundCard));
    const root = el("div",
      head("Title simulator", "Pick finishing positions for the races still to run and see who can win the championship, and when."),
      el("div.sim-presets",
        el("span.micro", {}, "Quick scenarios"),
        ...contenders.slice(0, 4).map((d) => preset(`${d.code} wins every race`, winsAll(d.code))),
        preset("Clear all", () => {})),
      out, rounds);
    refresh();
    return root;

    function refresh() {
      for (const round of calendar) {
        const warn = rounds.querySelector(`[data-warn="${round.round}"]`);
        const clash = [...duplicates(results[round.round]?.race), ...duplicates(results[round.round]?.sprint)];
        warn.textContent = clash.length ? `Two drivers can't both finish ${clash.map((p) => `P${p}`).join(", ")}.` : "";
      }
      const sim = simulate({ drivers: contenders, calendar, results });
      chart?.destroy?.();
      chart = null;
      mount(out, ...resultBlocks(sim));
    }

    function resultBlocks(sim) {
      const last = sim.final;
      const nameOf = (code) => byCode[code]?.name || code;
      const verdict = sim.played === 0
        ? el("div.notice", el("span.dot"), el("div", {},
            `No results entered yet. ${nameOf(last.table[0].code)} leads with ${num(last.table[0].points, 0)} points and needs ${last.toClinch} more ${last.toClinch === 1 ? "point" : "points"} to be uncatchable, with ${last.remaining} points on offer in the ${sim.roundsLeft} races left.`))
        : sim.decided
          ? el("div.notice.info", el("span.dot"), el("div", {},
              `${nameOf(sim.decided.code)} is champion after round ${sim.decided.round} (${sim.decided.name}): nobody can catch them with the ${last.remaining} points still available.`))
          : el("div.notice", el("span.dot"), el("div", {},
              `The title is still open after round ${last.round}. ${nameOf(last.table[0].code)} leads and needs ${last.toClinch} more ${last.toClinch === 1 ? "point" : "points"}; ${last.table.filter((r) => r.alive).length} can still win it with ${last.remaining} points left.`));

      const kpis = el("div.kpi-grid",
        kpi("Rounds simulated", `${sim.played} / ${calendar.length}`),
        kpi("Leader", nameOf(last.table[0].code), `${num(last.table[0].points, 0)} points`, byCode[last.table[0].code]?.color),
        kpi("Points still available", String(last.remaining), "max. per driver"),
        kpi("Can still win", String(last.table.filter((r) => r.alive).length), "drivers alive"));

      const blocks = [verdict, kpis];

      if (sim.played > 0) {
        const box = el("div.chart");
        const series = contenders.map((d, i) => {
          const sameColour = contenders.slice(0, i).some((x) => x.color === d.color);
          return {
            id: d.code, label: d.code, color: d.color, styleIndex: sameColour ? 1 : 0, highlight: true,
            points: [
              { x: data.completed, y: d.points },
              ...sim.steps.map((s) => ({ x: s.round, y: s.table.find((r) => r.code === d.code).points })),
            ],
          };
        });
        const spec = () => linesSpec({
          series, yLabel: "Points", xLabel: "Round",
          yFormat: (v) => String(Math.round(v)), xFormat: (v) => String(Math.round(v)),
          labelEnds: true,
          tooltip: ({ x }) => tipHtml(`After round ${x}`, "#46d5c8", series
            .map((s) => [s.label, num(s.points.find((p) => p.x === x)?.y, 0)])),
        });
        blocks.push(el("section.card",
          el("header.card-head", el("div.head-text", el("h3", {}, "Points as the scenario unfolds"))),
          el("div.card-body", box)));
        chart = trackChart(createChart(box, spec()));

        blocks.push(dataTableCard("Title race, round by round", [
          { label: "Round", sticky: true, align: "left" }, { label: "Leader", align: "left" },
          { label: "Lead" }, { label: "Points left" }, { label: "Still alive" }, { label: "Status", align: "left" },
        ], sim.steps.map((s) => [
          textCell(`R${s.round} · ${s.name}`, { sticky: true }),
          textCell(nameOf(s.table[0].code)),
          numCell(s.table[0].points - (s.table[1]?.points ?? 0), { format: (v) => num(v, 0) }),
          numCell(s.remaining, { format: (v) => num(v, 0) }),
          numCell(s.table.filter((r) => r.alive).length, { format: (v) => num(v, 0) }),
          textCell(s.champion ? `${nameOf(s.champion)} champion` : "Open"),
        ])));

        blocks.push(dataTableCard(`Standings after round ${last.round}`, [
          { label: "Pos", sticky: true }, { label: "Driver", align: "left" },
          { label: "Points" }, { label: "Gap" }, { label: "Can still win?" },
        ], last.table.map((r, i) => [
          el("td.col-driver", {}, i + 1),
          textCell(r.name),
          numCell(r.points, { format: (v) => num(v, 0) }),
          r.gap ? `−${num(r.gap, 0)}` : el("td.none", {}, DASH),
          el("td", { class: r.alive ? "" : "none" }, sim.decided?.code === r.code ? "Champion" : r.alive ? "Yes" : "No"),
        ])));
      }

      const best = earliestTitles({ drivers: contenders, calendar });
      blocks.push(dataTableCard("Who can win it, and the earliest they could", [
        { label: "Driver", sticky: true, align: "left" }, { label: "Points now" },
        { label: "Earliest title", align: "left" },
      ], contenders.map((d) => [
        driverCell(d.name, { color: d.color }),
        numCell(d.points, { format: (v) => num(v, 0) }),
        textCell(best[d.code] ? `Round ${best[d.code].round} · ${best[d.code].name}` : "Cannot win it"),
      ])));
      blocks.push(el("section.card", el("div.card-note", { style: { borderTop: 0 } },
        "Earliest title assumes the driver wins every race (and sprint) from the next round and every rival scores nothing. Drivers with no result in a round score nothing there. A tie on points is treated as still open.")));
      return blocks;
    }
  }, { steps: ["Downloading the standings", "Loading the remaining calendar"] });
}

function dataTableCard(title, headCells, rows) {
  return el("section.card",
    el("header.card-head", el("div.head-text", el("h3", {}, title))),
    el("div.card-body", dataTable({ head: headCells, rows })));
}

/* ---------------- shared bits ---------------- */
function head(title, lede) {
  return el("div.section-head",
    el("div", el("h2", {}, title), lede ? el("p.lede", {}, lede) : null),
    el("div.rule"));
}

function kpi(label, value, note, color) {
  return el("div.kpi", { style: color ? { borderLeftColor: readable(color) } : null },
    el("div.label", {}, label),
    el("div.value", {}, value ?? DASH),
    note ? el("div.note", {}, note) : null);
}

function shortTeam(name) {
  return String(name || "").replace(/ F1 Team$/i, "").replace(/^Scuderia /i, "").slice(0, 14);
}
