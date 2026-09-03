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
import { tableCard, driverCell, textCell, numCell } from "../ui/table.js";
import { tipHtml } from "./pace.js";
import { DASH, num, pct, isNum, readable } from "../format.js";

const seasonContext = () => ({ event: `Temporada ${state.year}`, session: "" });

/* ========================================================================== */
/* Standings                                                                   */
/* ========================================================================== */
export async function renderStandings(target) {
  return withState(target, async () => {
    const data = await api.standings(state.year);
    return el("div",
      head("Clasificación del campeonato", `Situación oficial del campeonato ${data.year}.`),
      el("div.grid-2",
        standingsTable("Pilotos", data.drivers, true),
        standingsTable("Constructores", data.constructors, false)));
  }, { steps: ["Descargando clasificación"] });
}

function standingsTable(title, rows, showTeam) {
  if (!rows?.length) {
    return el("section.card",
      el("header.card-head", el("div.head-text", el("h3", {}, title))),
      el("div.card-body", emptyState("Sin datos", "Todavía no hay clasificación para esta temporada.")));
  }
  const head = [
    { label: "Pos", sticky: true },
    { label: "Nombre", align: "left" },
    ...(showTeam ? [{ label: "Equipo", align: "left" }] : []),
    { label: "Puntos" }, { label: "Victorias" },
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
    filename: `clasificacion-${showTeam ? "pilotos" : "constructores"}`,
    methodology: {
      source: "Clasificación oficial del campeonato (Ergast).",
      filtering: "Todas las rondas puntuadas hasta la fecha.",
      calculation: "Sin cálculo: son los puntos publicados, sprints incluidos.",
      assumptions: "Ninguno.",
      limitations: "Una penalización aplicada después de la publicación puede tardar en reflejarse.",
    },
    context: seasonContext,
    head,
    rows: body,
    meta: [`${rows.length} ${showTeam ? "pilotos" : "equipos"}`],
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
      head("Calculadora de campeonato", "Quién puede ser campeón todavía y cuánto falta para cerrarlo."),
      el("div.kpi-grid",
        kpi("Rondas disputadas", `${data.completed} / ${data.totalRounds}`),
        kpi("Rondas restantes", String(data.remaining)),
        kpi("Puntos en juego", String(data.maxRemaining), "máx. por piloto"),
        kpi("Líder", leader?.name || DASH, leader ? `${num(leader.points, 0)} puntos` : null),
        kpi("Todavía en juego", String(data.drivers.filter((d) => d.alive).length), "pilotos matemáticamente vivos")));

    if (leader?.clinched) {
      root.append(el("div.notice.info", el("span.dot"),
        el("div", {}, `${leader.name} ya es matemáticamente campeón: nadie puede alcanzarle con los puntos que quedan.`)));
    } else if (leader && isNum(leader.needToClinch)) {
      root.append(el("div.notice", el("span.dot"),
        el("div", {}, `${leader.name} necesita ${leader.needToClinch} puntos más que su perseguidor para cerrar el título.`)));
    }

    root.append(champTable("Pilotos", data.drivers), champTable("Constructores", data.constructors));
    root.append(el("section.card", el("div.card-note", { style: { borderTop: 0 } },
      "Se asume un máximo de 25 puntos por carrera restante. No se cuentan sprints ni vuelta rápida, así que el máximo alcanzable es conservador.")));
    return root;
  }, { steps: ["Descargando clasificación", "Calculando escenarios"] });
}

function champTable(title, rows) {
  if (!rows?.length) return el("div");
  const head = [
    { label: "Nombre", sticky: true, align: "left" },
    { label: "Puntos" }, { label: "Diferencia" },
    { label: "Máximo posible" }, { label: "¿Puede ganar?" },
  ];
  const body = rows.map((r) => [
    driverCell(r.name, { color: r.color }),
    numCell(r.points, { format: (v) => num(v, 0) }),
    r.gap ? `−${num(r.gap, 0)}` : el("td.none", {}, "—"),
    numCell(r.maxPoints, { format: (v) => num(v, 0) }),
    el("td", { class: r.alive ? "" : "none" }, r.alive ? "Sí" : "No"),
  ]);
  return tableCard({
    id: `championship-${title.toLowerCase()}`,
    title,
    filename: `campeonato-${title.toLowerCase()}`,
    methodology: {
      source: "Clasificación oficial y calendario de la temporada.",
      filtering: "Todas las rondas disputadas.",
      calculation: "Máximo posible = puntos actuales más 25 por cada carrera que queda. Un competidor sigue vivo si ese máximo alcanza al líder.",
      assumptions: "Se asume 25 puntos por carrera restante; no se cuentan sprints ni vuelta rápida.",
      limitations: "Es deliberadamente conservador: ignorar los sprints subestima los puntos realmente en juego.",
    },
    context: seasonContext,
    head,
    rows: body,
    meta: [`${rows.length} en la tabla`],
    csv: () => rows.map((r) => ({
      nombre: r.name, puntos: r.points, diferencia: r.gap,
      maximoPosible: r.maxPoints, puedeGanar: r.alive,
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
      title: "Carrera de desarrollo",
      filename: "desarrollo",
      methodology: {
        source: "Resultados de clasificación de cada Gran Premio (Ergast).",
        filtering: "Por ronda se toma el mejor tiempo de cada equipo entre Q1, Q2 y Q3.",
        calculation: "Diferencia porcentual respecto a la pole de esa ronda. El porcentaje neutraliza la longitud del circuito, así que las rondas son comparables entre sí.",
        assumptions: "El mejor tiempo del equipo representa el potencial del coche ese fin de semana.",
        limitations: "Una clasificación en mojado o una eliminación temprana distorsionan el punto de esa ronda; la tendencia importa más que un dato aislado.",
      },
      context: seasonContext,
      csv: () => data.teams.flatMap((t) => t.points.map((p) => ({
        equipo: t.team, ronda: p.round, gapPole: p.gap,
      }))),
    });
    const box = el("div.chart");
    card.setBody(box);
    card.setMeta([`${data.teams.length} equipos`, `${data.rounds.length} clasificaciones`]);
    const devSpec = () =>linesSpec({
      series: data.teams.map((t) => ({
        id: t.team, label: shortTeam(t.team), color: t.color, highlight: true,
        points: t.points.filter((p) => isNum(p.gap)).map((p) => ({ x: p.round, y: p.gap })),
      })),
      invertY: true,
      yLabel: "% respecto a la pole",
      xLabel: "Ronda",
      yFormat: (v) => `${v.toFixed(1)} %`,
      xFormat: (v) => String(Math.round(v)),
      labelEnds: true,
      tooltip: ({ x }) => tipHtml(`Ronda ${x}`, "#46d5c8",
        data.teams
          .map((t) => [shortTeam(t.team), fmtGap(t.points.find((p) => p.round === x)?.gap)])
          .filter(([, v]) => v !== DASH)
          .slice(0, 11)),
    });
    const chart = trackChart(createChart(box, devSpec()));
    card.setChart(chart, devSpec);
    card.setNote("Más abajo = más cerca de la pole. La curva muestra si un equipo mejora o pierde terreno a lo largo del año.");
    return el("div", head("Carrera de desarrollo", "Quién mejora el coche a lo largo de la temporada."), card.node);
  }, { steps: ["Descargando clasificaciones de la temporada", "Calculando diferencias a la pole"] });
}

const fmtGap = (v) => (isNum(v) ? `${v.toFixed(2)} %` : DASH);

/* ========================================================================== */
/* Head to head                                                                */
/* ========================================================================== */
export async function renderH2H(target, { trackChart }) {
  return withState(target, async () => {
    const list = await api.h2h(state.year);
    if (!list.drivers?.length) return emptyState("Sin datos", "Todavía no hay carreras disputadas en esta temporada.");
    const ui = { a: list.drivers[0].code, b: list.drivers[1]?.code };
    const slot = el("div");
    /* Two searchable combos rather than two native selects spanning the page.
       The combo carries the team colour and the driver's full name, is
       searchable across twenty-three drivers, and is the control the rest of
       the app already uses for picking a driver. */
    const groups = groupByTeam(list.drivers.map((d) => ({ ...d, driver: d.code })));
    const pickA = searchableSelect({
      label: "Piloto A", groups, value: ui.a,
      onChange: (v) => { ui.a = v; load(); },
    });
    const pickB = searchableSelect({
      label: "Piloto B", groups, value: ui.b,
      onChange: (v) => { ui.b = v; load(); },
    });
    const root = el("div",
      head("Cara a cara", "Duelo de temporada entre dos pilotos, con su percentil frente a toda la parrilla."),
      el("div.duel-picker", pickA, el("span.duel-vs", {}, "vs"), pickB),
      slot);
    load();
    return root;

    async function load() {
      if (!ui.a || !ui.b || ui.a === ui.b) {
        mount(slot, emptyState("Elige dos pilotos distintos", "El duelo compara dos pilotos de la misma temporada."));
        return;
      }
      mount(slot, el("div.skeleton", { style: { height: "320px" } }));
      try {
        const data = await api.h2h(state.year, ui.a, ui.b);
        mount(slot, duelBlock(data, trackChart));
      } catch (error) {
        mount(slot, emptyState("No disponible", error.message));
      }
    }
  }, { steps: ["Descargando temporada"] });
}

function duelBlock(data, trackChart) {
  const { d1, d2, duels } = data;
  const card = chartCard({
    id: "h2h-radar",
    title: "Perfil comparado",
    filename: `h2h-${d1.code}-${d2.code}`,
    methodology: {
      source: "Resultados de carrera, sprint y parrilla de toda la temporada (Ergast).",
      filtering: "Se usan todas las rondas disputadas en las que ambos pilotos tienen resultado.",
      calculation: "Cada eje es el percentil del piloto dentro de la parrilla en esa métrica. La consistencia usa la desviación absoluta mediana de sus posiciones finales, no la desviación típica, para que una sola carrera mala no la domine. Las remontadas solo cuentan carreras que empezaron desde P4 o peor, donde había sitio real para ganar posiciones.",
      assumptions: "Percentil 100 = mejor de la parrilla en esa métrica esta temporada.",
      limitations: "Compara resultados, no ritmo puro: la fiabilidad del coche y la estrategia del equipo influyen en varios ejes.",
    },
    context: seasonContext,
    csv: () => data.radarAxes.map((axis, i) => ({
      metrica: axis, [d1.code]: d1.radar[i], [d2.code]: d2.radar[i],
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
      [axis, `percentil ${Math.round(value)}`],
    ]),
  });
  const chart = trackChart(createChart(box, radarChartSpec()));
  card.setChart(chart, radarChartSpec);
  card.setMeta([`${d1.code} vs ${d2.code}`, `${data.rounds.length} rondas`]);

  return el("div",
    el("div.kpi-grid",
      kpi(`${d1.code} puntos`, num(d1.points, 0), d1.team, d1.color),
      kpi(`${d2.code} puntos`, num(d2.points, 0), d2.team, d2.color),
      kpi("Duelo en carrera", `${duels.race[0]} – ${duels.race[1]}`),
      kpi("Duelo en clasificación", `${duels.quali[0]} – ${duels.quali[1]}`),
      ...(data.hasSprints ? [kpi("Duelo en sprint", `${duels.sprint[0]} – ${duels.sprint[1]}`)] : [])),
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
    retired: ["DNF", "Abandono"],
    dns: ["DNS", "No tomó la salida"],
    dsq: ["DSQ", "Descalificado"],
  };
  const posCell = (value, outcome) => {
    const mark = OUTCOME[outcome];
    if (mark) return el("td.none", { title: mark[1] }, mark[0]);
    return isNum(value) ? el("td", {}, `P${value}`) : el("td.none", {}, DASH);
  };
  const head = [
    { label: "GP", sticky: true, align: "left" },
    { label: `${data.d1.code} parrilla` }, { label: `${data.d1.code} final` },
    { label: `${data.d2.code} parrilla` }, { label: `${data.d2.code} final` },
  ];
  const rows = data.rounds.map((r) => [
    textCell(r.name, { sticky: true }),
    posCell(r.g1), posCell(r.p1, r.outcome1),
    posCell(r.g2), posCell(r.p2, r.outcome2),
  ]);
  return tableCard({
    id: "h2h-rounds",
    title: "Ronda a ronda",
    filename: `h2h-${data.d1.code}-${data.d2.code}-rondas`,
    methodology: {
      source: "Resultados de carrera y parrilla de cada ronda (Ergast).",
      filtering: "Rondas en las que ambos pilotos tienen resultado.",
      calculation: "Sin cálculo: posiciones publicadas. Un coche doblado TERMINÓ la carrera; DNF marca un abandono, DNS no tomar la salida y DSQ una descalificación.",
      assumptions: "Ninguno.",
      limitations: "No refleja penalizaciones aplicadas fuera del resultado publicado.",
    },
    context: seasonContext,
    head,
    rows,
    meta: [`${data.rounds.length} carreras`],
    csv: () => data.rounds.map((r) => ({
      ronda: r.round, gp: r.name,
      [`${data.d1.code}_parrilla`]: r.g1, [`${data.d1.code}_final`]: r.p1, [`${data.d1.code}_resultado`]: r.outcome1,
      [`${data.d2.code}_parrilla`]: r.g2, [`${data.d2.code}_final`]: r.p2, [`${data.d2.code}_resultado`]: r.outcome2,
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
      title: "Valoración de forma",
      filename: "ranking-pilotos",
      methodology: {
        source: "Resultados de carrera y sprint de la temporada (Ergast).",
        filtering: "Todas las rondas disputadas.",
        calculation: "Índice compuesto: 50 % puntos por carrera, 20 % ratio de podios, 20 % posición media de llegada y 10 % ratio de carreras terminadas. El resultado se escala para que el líder sea 100.",
        assumptions: "Los puntos por carrera capturan el rendimiento combinado de piloto y coche.",
        limitations: "No separa al piloto del coche: un piloto excelente en un coche lento puntúa bajo. Es una medida de resultados, no de talento.",
      },
      context: seasonContext,
      csv: () => data.drivers.map((d) => ({
        piloto: d.driver, nombre: d.name, equipo: d.team, valoracion: d.rating,
        puntos: d.points, victorias: d.wins, podios: d.podiums,
        posicionMedia: d.avgFinish, ratioLlegadas: d.finishRate, posicionesGanadas: d.placesGained,
      })),
    });
    const box = el("div.chart");
    card.setBody(box);
    card.setMeta([`${data.drivers.length} pilotos`, "índice 0–100", "líder = 100"]);
    const rankingChartSpec = () =>rankingSpec({
      rows: data.drivers.map((d) => ({
        id: d.driver, label: d.driver, team: d.team, color: d.color,
        value: d.rating, payload: d,
      })),
      zeroBased: true,
      axisLabel: "Valoración (0–100)",
      format: (v) => v.toFixed(1),
      tooltip: (row) => {
        const d = row.payload;
        return tipHtml(d.name, row.color, [
          ["Valoración", num(d.rating, 1)],
          ["Puntos", num(d.points, 0)],
          ["Victorias / podios", `${d.wins} / ${d.podiums}`],
          ["Posición media", num(d.avgFinish, 1)],
          ["Carreras terminadas", pct(d.finishRate * 100, 0)],
          ["Posiciones ganadas", num(d.placesGained, 0)],
        ], d.team);
      },
    });
    const chart = trackChart(createChart(box, rankingChartSpec()));
    card.setChart(chart, rankingChartSpec);
    card.setNote("Mide resultados, no talento aislado: el coche pesa mucho en esta escala.");
    return el("div", head("Ranking de pilotos", "Una valoración de forma calculada con los resultados de la temporada."), card.node);
  }, { steps: ["Descargando resultados de la temporada", "Calculando valoración"] });
}

/* ========================================================================== */
/* Season summary                                                              */
/* ========================================================================== */
export async function renderSeasonSummary(target, { trackChart }) {
  return withState(target, async () => {
    const data = await api.season(state.year);
    const card = chartCard({
      id: "season-progression",
      title: "Progresión del campeonato",
      filename: "progresion-campeonato",
      methodology: {
        source: "Resultados de carrera y sprint de cada ronda (Ergast).",
        filtering: "Solo rondas ya disputadas.",
        calculation: "Puntos acumulados ronda a ronda, incluyendo los puntos de sprint, así que los totales coinciden con la clasificación oficial.",
        assumptions: "Se muestran los ocho pilotos con más puntos al final del periodo disponible.",
        limitations: "No refleja penalizaciones aplicadas fuera del resultado publicado.",
      },
      context: seasonContext,
      csv: () => data.progression.flatMap((s) => s.points.map((p, i) => ({
        piloto: s.driver, ronda: data.labels[i], puntos: p,
      }))),
    });
    const box = el("div.chart");
    card.setBody(box);
    card.setMeta([`${data.rounds.length} rondas`, "puntos acumulados"]);
    const progressionChartSpec = () =>linesSpec({
      series: data.progression.map((s) => ({
        id: s.driver, label: s.driver, color: s.color, styleIndex: s.dash ? 1 : 0, highlight: true,
        points: s.points.map((p, i) => ({ x: data.labels[i], y: p })),
      })),
      yLabel: "Puntos acumulados",
      xLabel: "Ronda",
      yFormat: (v) => String(Math.round(v)),
      xFormat: (v) => String(Math.round(v)),
      labelEnds: true,
      tooltip: ({ x }) => {
        const index = data.labels.indexOf(x);
        return tipHtml(`Ronda ${x}`, "#46d5c8",
          data.progression.map((s) => [s.driver, index >= 0 ? num(s.points[index], 0) : DASH]));
      },
    });
    const chart = trackChart(createChart(box, progressionChartSpec()));
    card.setChart(chart, progressionChartSpec);

    const roundsHead = [
      { label: "R", sticky: true },
      { label: "Gran Premio", align: "left" },
      { label: "Ganador", align: "left" },
      { label: "Equipo", align: "left" },
      { label: "Podio", align: "left" },
      { label: "V. rápida" }, { label: "Sprint" },
    ];
    const roundsRows = data.rounds.map((r) => [
      el("td.col-driver", {}, r.round),
      textCell(r.name), textCell(r.winner), textCell(r.team),
      textCell((r.podium || []).join(" · ")),
      r.fastestLap || el("td.none", {}, DASH),
      el("td", { class: r.sprint ? "" : "none" }, r.sprint ? "Sí" : "—"),
    ]);

    return el("div",
      head("Resumen de temporada", "Cómo se ha construido el campeonato, ronda a ronda."),
      card.node,
      tableCard({
        id: "season-rounds",
        title: "Ronda a ronda",
        filename: "temporada-rondas",
        methodology: {
          source: "Resultados de cada ronda (Ergast).",
          filtering: "Solo rondas ya disputadas.",
          calculation: "Sin cálculo: ganador, equipo, podio, vuelta rápida y si el fin de semana tuvo sprint.",
          assumptions: "Ninguno.",
          limitations: "La vuelta rápida solo aparece cuando Ergast la publica.",
        },
        context: seasonContext,
        head: roundsHead,
        rows: roundsRows,
        meta: [`${data.rounds.length} carreras disputadas`],
        csv: () => data.rounds.map((r) => ({
          ronda: r.round, gp: r.name, ganador: r.winner, equipo: r.team,
          podio: (r.podium || []).join(" "), vueltaRapida: r.fastestLap, sprint: r.sprint,
        })),
      }).node);
  }, { steps: ["Descargando temporada", "Calculando progresión"] });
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
