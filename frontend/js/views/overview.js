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
import { tipHtml } from "./pace.js";
import { dataTable, tableCard, driverCell } from "../ui/table.js";
import { toggle } from "../ui/controls.js";
import { openMethodology } from "../ui/card.js";
import { DASH, lapTime, delta, num, readable, isNum, compoundColor, compoundLabel, compoundShort } from "../format.js";

export async function renderOverview(target, { navigate, trackChart }) {
  return withState(target, async () => {
    const data = await api.overview(state.base);
    state.meta = data;
    return build(data, navigate, trackChart);
  }, { steps: ["Descargando el timing de la sesión", "Procesando vueltas", "Calculando indicadores"] });
}

function build(data, navigate, trackChart) {
  const root = el("div");

  root.append(
    el("div.section-head",
      el("div",
        el("h2", {}, "Resumen de sesión"),
        el("p.lede", {}, "Qué ha ocurrido en esta sesión, en seis números y unas pocas conclusiones calculadas.")),
      el("div.rule")),
    kpiGrid(data.kpis),
  );

  if (data.provisional) {
    root.append(el("div.notice.info",
      el("span.dot"),
      el("div", {}, "Sesión reciente: F1 sigue publicando datos, así que algunas cifras pueden cambiar. Recarga en unos minutos para la versión definitiva.")));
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

  // Conditions and event history are context rather than analysis, so they
  // load after the page is usable and simply do not appear when absent.
  const weatherSlot = el("div");
  const briefingSlot = el("div");
  root.append(weatherSlot, briefingSlot);
  loadWeather(weatherSlot, trackChart);
  loadBriefing(briefingSlot);

  return root;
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
      kpi.kind === "derived" ? el("span.badge-derived", { title: "Métrica derivada, no una medición directa" }, "derivado") : null);
  }));
}

function formatKpiNumber(kpi) {
  if (!isNum(kpi.value)) return DASH;
  return kpi.unit === "km/h" || kpi.unit === "vueltas"
    ? String(Math.round(kpi.value))
    : kpi.value.toFixed(1);
}

/* ---------------- Insights ---------------- */
function insightsBlock(data) {
  const card = el("section.card");
  const head = el("header.card-head",
    el("div.head-text",
      el("h3", {}, "Conclusiones de la sesión"),
      el("div.meta", el("span", {}, "reglas deterministas"), el("span", {}, "sin interpretación automática"))),
    el("div.tools",
      el("button.tool-btn", {
        type: "button",
        onclick: () => openMethodology("Conclusiones de la sesión", data.methodology),
      }, "ⓘ Método")));
  card.append(head);

  const body = el("div.card-body");
  if (!data.insights?.length) {
    body.append(emptyState("Sin conclusiones", "Esta sesión no tiene vueltas representativas suficientes para extraer conclusiones fiables."));
  } else {
    const list = el("div.insights");
    data.insights.forEach((insight, i) => {
      const node = el("div.insight",
        el("div.idx", {}, String(i + 1).padStart(2, "0")),
        el("div.body",
          el("div.text", {}, insight.text),
          el("button.how-toggle", {
            type: "button",
            onclick: () => node.classList.toggle("open"),
          }, "Cómo se calcula"),
          el("div.how", {}, insight.how)));
      list.append(node);
    });
    body.append(list);
  }
  card.append(body);
  return card;
}

/* ---------------- Snapshot ---------------- */
function snapshotBlock(data, navigate) {
  const snap = data.snapshot || {};
  const cards = [];

  if (snap.pace?.length) {
    cards.push(snapCard({
      title: "Ritmo",
      subtitle: "Mediana de vueltas representativas",
      rows: snap.pace.map((r) => ({
        color: r.color,
        name: r.driver,
        value: lapTime(r.median),
        aux: r.delta ? delta(r.delta) : null,
      })),
      go: "Ver distribución de ritmo",
      onClick: () => navigate("pace"),
    }));
  }

  if (snap.sectors?.length) {
    cards.push(snapCard({
      title: "Sectores",
      subtitle: "Mejor tiempo absoluto de cada sector",
      rows: snap.sectors.map((s) => ({
        color: s.color,
        name: `S${s.sector}`,
        value: num(s.seconds, 3),
        aux: s.driver,
      })),
      go: "Ver matriz de sectores",
      onClick: () => navigate("sectors"),
    }));
  }

  if (snap.speed?.length) {
    cards.push(snapCard({
      title: "Velocidad",
      subtitle: "Speed trap máxima por piloto",
      rows: snap.speed.map((s) => ({
        color: s.color,
        name: s.driver,
        value: `${Math.round(s.speed)} km/h`,
        aux: s.delta ? num(s.delta, 0) : null,
      })),
      go: "Ver distribución de velocidad",
      onClick: () => navigate("sectors"),
    }));
  }

  if (!cards.length) return el("div");
  return el("div",
    el("div.section-head",
      el("div", el("h2", {}, "Por dónde empezar")),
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
    title: "Condiciones de la sesión",
    filename: "clima",
    methodology: {
      source: "Estación meteorológica del circuito, publicada con el timing de la sesión (FastF1).",
      filtering: "Se muestran todas las lecturas registradas durante la sesión.",
      calculation: "Sin cálculo derivado: son las lecturas tal cual, situadas en el minuto de sesión en que se tomaron.",
      assumptions: "La estación está en el circuito, así que puede no reflejar lluvia localizada en un solo sector.",
      limitations: "La temperatura de pista es un punto de medición, no un mapa del trazado.",
    },
    context: () => exportContext(),
    csv: () => data.minutes.map((m, i) => ({
      minuto: m, tempAire: data.airTemp[i], tempPista: data.trackTemp[i],
      humedad: data.humidity[i], viento: data.windSpeed[i], lluvia: data.rainfall[i],
    })),
  });

  const box = el("div.chart");
  card.setBody(box);
  card.setMeta([
    `${data.minutes.length} lecturas`,
    data.raining ? "lluvia registrada" : "sin lluvia",
  ]);
  if (data.raining) {
    card.setNote("Se registró lluvia durante la sesión: los tiempos por vuelta de esos tramos no son comparables con los de pista seca.");
  }

  const weatherSpec = () =>linesSpec({
    series: [
      {
        id: "track", label: "Pista", color: "#e8a33b", highlight: true,
        points: data.minutes.map((m, i) => ({ x: m, y: data.trackTemp[i] })).filter((d) => isNum(d.y)),
      },
      {
        id: "air", label: "Aire", color: "#46d5c8", highlight: true, styleIndex: 1,
        points: data.minutes.map((m, i) => ({ x: m, y: data.airTemp[i] })).filter((d) => isNum(d.y)),
      },
    ],
    yLabel: "Temperatura (°C)",
    xLabel: "Minuto de sesión",
    yFormat: (v) => `${v.toFixed(0)}°`,
    xFormat: (v) => String(Math.round(v)),
    labelEnds: true,
    tooltip: ({ x }) => {
      const i = data.minutes.findIndex((m) => m >= x);
      const idx = i < 0 ? data.minutes.length - 1 : i;
      return tipHtml(`Minuto ${Math.round(x)}`, "#e8a33b", [
        ["Pista", isNum(data.trackTemp[idx]) ? `${data.trackTemp[idx].toFixed(1)} °C` : DASH],
        ["Aire", isNum(data.airTemp[idx]) ? `${data.airTemp[idx].toFixed(1)} °C` : DASH],
        ["Humedad", isNum(data.humidity[idx]) ? `${Math.round(data.humidity[idx])} %` : DASH],
        ["Viento", isNum(data.windSpeed[idx]) ? `${data.windSpeed[idx].toFixed(1)} m/s` : DASH],
        ["Lluvia", data.rainfall[idx] ? "Sí" : "No"],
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
    stats.push(["La pole gana", `${Math.round(data.summary.poleWinPct)} %`, `${data.editions.length} ediciones`]);
  }
  if (isNum(data.summary?.avgAbsChange)) {
    stats.push(["Cambio medio parrilla → meta", `${data.summary.avgAbsChange.toFixed(1)}`, "posiciones"]);
  }
  if (deep) {
    if (isNum(deep.medianStops)) stats.push(["Paradas típicas", String(deep.medianStops), `edición ${deep.year}`]);
    if (isNum(deep.pitLoss)) stats.push(["Coste de parar", `${deep.pitLoss.toFixed(1)} s`, "pérdida neta estimada"]);
    stats.push(["Safety Car", deep.hadSC ? `Sí · ${deep.scLaps} vueltas` : "No", `edición ${deep.year}`]);
  }

  mount(slot,
    el("div.section-head", el("div", el("h2", {}, "Ficha del Gran Premio")), el("div.rule")),
    stats.length ? el("div.kpi-grid", stats.map(([label, value, note]) =>
      el("div.kpi", el("div.label", {}, label), el("div.value", {}, value),
        note ? el("div.note", {}, note) : null))) : null,
    tableCard({
      id: "gp-history",
      title: "Últimas ediciones",
      filename: "ficha-gp",
      methodology: {
        source: "Resultados históricos del mismo Gran Premio (Ergast) y datos de la última edición vía FastF1.",
        filtering: "Hasta cinco temporadas anteriores en las que el evento se disputó.",
        calculation: "Sin cálculo en la tabla. Los indicadores de arriba son porcentajes y medianas sobre esas ediciones.",
        assumptions: "Se identifica el mismo Gran Premio por nombre o localidad.",
        limitations: "Un cambio de trazado o de fecha hace que las ediciones no sean estrictamente comparables.",
      },
      context: () => exportContext(),
      head: [
        { label: "Año", sticky: true },
        { label: "Ganador", align: "left" },
        { label: "Equipo", align: "left" },
        { label: "Desde" },
        { label: "Pole" },
        { label: "¿Ganó la pole?" },
      ],
      rows: data.editions.map((e) => [
        el("td.col-driver", {}, e.year),
        el("td", { style: { textAlign: "left", fontFamily: "var(--font)" } }, e.winner || DASH),
        el("td", { style: { textAlign: "left", fontFamily: "var(--font)" } }, e.winnerTeam || DASH),
        isNum(e.winnerGrid) ? `P${Math.round(e.winnerGrid)}` : null,
        e.pole || null,
        el("td", { class: e.poleWon ? "" : "none" }, e.poleWon ? "Sí" : "No"),
      ]),
      meta: [data.event || "", `${data.editions.length} ediciones`],
      csv: () => data.editions.map((e) => ({
        anio: e.year, ganador: e.winner, equipo: e.winnerTeam,
        desdeParrilla: e.winnerGrid, pole: e.pole, ganoLaPole: e.poleWon,
        cambioMedioPosiciones: e.avgAbsChange,
      })),
      note: "Histórico del mismo Gran Premio en temporadas anteriores. Sirve como contexto del circuito, no como predicción.",
    }).node);
}

/* ---------------- Live timing tower ---------------- */
async function loadLiveTower(slot) {
  let timer = null;
  let auto = false;

  const body = el("div.card-body.flush");
  const badge = el("span.session-tag.live-tag.hidden", {}, "● EN VIVO");
  const card = el("section.card",
    el("header.card-head",
      el("div.head-text",
        el("h3", {}, ["Torre de tiempos ", badge]),
        el("div.meta", el("span", {}, "última vuelta publicada por el timing"))),
      el("div.tools",
        toggle({
          label: "Auto 15 s",
          checked: false,
          title: "Actualizar cada 15 segundos",
          onChange: (on) => {
            auto = on;
            clearInterval(timer);
            if (on) timer = setInterval(refresh, 15000);
          },
        }),
        el("button.tool-btn", { type: "button", onclick: () => refresh() }, "Actualizar"))),
    body);
  mount(slot, card);
  // Stop polling when the card leaves the page.
  const observer = new MutationObserver(() => {
    if (!card.isConnected) { clearInterval(timer); observer.disconnect(); }
  });
  observer.observe(document.body, { childList: true, subtree: true });

  await refresh();

  async function refresh() {
    try {
      const data = await api.live(state.base);
      badge.classList.toggle("hidden", !data.live);
      if (!data.rows?.length) {
        mount(body, el("div.card-body", emptyState("Sin torre de tiempos todavía", data.message
          || "F1 aún no ha publicado datos para esta sesión.")));
        return;
      }
      mount(body, dataTable({
        head: [
          { label: "Pos", sticky: true },
          { label: "Piloto", align: "left" },
          { label: "Vuelta" }, { label: "Última" }, { label: "Mejor" },
          { label: "Comp." }, { label: "Vida" }, { label: "Paradas" },
        ],
        rows: data.rows.map((r) => [
          el("td.col-driver", {}, r.position ?? DASH),
          driverCell(r.driver, { color: r.color, team: r.team, sticky: false }),
          r.lap ?? null,
          r.lastLap ?? null,
          el("td", { class: r.isOverallBest ? "best" : "" }, r.bestLap || DASH),
          r.compound
            ? el("td", el("span.compound-pill", { style: { background: compoundColor(r.compound) },
                title: compoundLabel(r.compound) }, compoundShort(r.compound)))
            : null,
          isNum(r.tyreLife) ? Math.round(r.tyreLife) : null,
          r.stops ?? null,
        ]),
      }));
    } catch (error) {
      mount(body, el("div.card-body", emptyState("Torre no disponible", error.message)));
    }
  }
}

/* ---------------- Filtering transparency ---------------- */
const REMOVAL_LABELS = {
  noTime: "sin tiempo",
  pitLap: "entrada/salida de box",
  deleted: "anuladas",
  neutralised: "SC / VSC / roja",
  yellow: "bandera amarilla",
  offPace: "fuera de ritmo",
};

export function filteringSummary(filtering) {
  if (!filtering) return null;
  const removed = Object.entries(filtering.removed || {})
    .map(([key, value]) => `${REMOVAL_LABELS[key] || key}: ${value}`);
  return el("div.filter-summary",
    el("span", {}, ["n = ", el("b", {}, `${filtering.kept}`), " vueltas representativas de ", el("b", {}, `${filtering.total}`)]),
    ...removed.map((text) => el("span", {}, text)));
}

function filteringBlock(data) {
  const counts = data.counts || {};
  return el("section.card",
    el("header.card-head",
      el("div.head-text",
        el("h3", {}, "Datos de la sesión"),
        el("div.meta",
          el("span", {}, `${counts.drivers ?? DASH} pilotos`),
          el("span", {}, `${counts.laps ?? DASH} vueltas registradas`),
          el("span", {}, `${counts.cleanLaps ?? DASH} representativas`)))),
    el("div.card-body",
      filteringSummary(data.filtering),
      counts.compounds?.length
        ? el("div.filter-summary", { style: { marginTop: "8px" } },
            el("span", {}, ["compuestos usados: ", el("b", {}, counts.compounds.join(" · "))]))
        : null,
      conditionsRow(data.conditions)));
}

function conditionsRow(conditions) {
  if (!conditions) return null;
  const parts = [];
  if (isNum(conditions.airTemp)) parts.push(`aire ${conditions.airTemp.toFixed(1)} °C`);
  if (isNum(conditions.trackTemp)) parts.push(`pista ${conditions.trackTemp.toFixed(1)} °C`);
  if (isNum(conditions.humidity)) parts.push(`humedad ${Math.round(conditions.humidity)} %`);
  if (isNum(conditions.wind)) parts.push(`viento máx ${conditions.wind.toFixed(1)} m/s`);
  if (conditions.rain) parts.push("lluvia registrada");
  if (!parts.length) return null;
  return el("div.filter-summary", { style: { marginTop: "8px" } },
    ...parts.map((p) => el("span", {}, p)));
}
