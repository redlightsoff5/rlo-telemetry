/* ==========================================================================
   CONDUCCIÓN & ENERGÍA
   --------------------------------------------------------------------------
   How a lap was driven, rather than how fast it was. Four mutually exclusive
   states — full throttle, partial throttle, coast, brake — that add up to the
   whole lap, then the same four as individual rankings, then the part that is
   inferred rather than observed: lift & coast.

   The line between the two is the point of this section. Coast is a fact about
   the pedal. Lift & coast is a guess about an intention, and it is labelled
   DERIVADO everywhere it appears, because the public feed carries no energy or
   fuel-management flag at all.
   ========================================================================== */

import { el, mount } from "../dom.js";
import { api } from "../api.js";
import { state, exportContext } from "../state.js";
import { withState, emptyState } from "../ui/states.js";
import { chartCard } from "../ui/card.js";
import { tableCard, driverCell, textCell } from "../ui/table.js";
import { segmented } from "../ui/controls.js";
import { createChart } from "../charts/engine.js";
import { stackedSpec, DRIVING_SEGMENTS, SEGMENT_COLOR, SEGMENT_LABEL } from "../charts/stacked.js";
import { rankingSpec } from "../charts/ranking.js";
import { trackMapSpec, NEUTRAL } from "../charts/trackmap.js";
import { tipHtml } from "./pace.js";
import { availabilityFor } from "../analysisModel.js";
import { DASH, num, pct, isNum, lapTime, readable } from "../format.js";

const NO_THROTTLE = "Sin dato de acelerador";

/**
 * The whole Conducción & energía tab.
 * @param {object} analysis  the normalized analysis model: one entry per
 *                            selected series, historical ones included
 */
export function drivingBlock({ trackChart, compare, analysis }) {
  const root = el("div");
  const stateSlot = el("div");
  const rankSlot = el("div");
  const lcSlot = el("div");
  root.append(stateSlot, rankSlot, lcSlot);

  loadDrivingState(stateSlot, rankSlot, trackChart);
  // Lift & coast arrives already resolved for every selected series, historical
  // ones included. Nothing here picks a lap or issues a request.
  renderLiftCoast(lcSlot, analysis, trackChart, compare);
  return root;
}

/* ========================================================================== */
/* Driving state — one bar per driver, four parts, 100 %                       */
/* ========================================================================== */
async function loadDrivingState(stateSlot, rankSlot, trackChart) {
  const ui = { mode: "fastest", basis: "time", view: "drivers" };
  let data = null;

  mount(stateSlot, loadingCard("Estado de conducción"));

  async function fetchData() {
    data = await api.throttle(state.base, ui.mode, ui.basis);
  }

  try {
    await fetchData();
  } catch (error) {
    mount(stateSlot, el("section.card",
      el("header.card-head", el("div.head-text", el("h3", {}, "Estado de conducción"))),
      el("div.card-body", emptyState("No disponible", error.message))));
    return;
  }

  const stateCard = buildStateCard();
  const ranksCard = buildRankCard();
  mount(stateSlot,
    el("div.section-head",
      el("div",
        el("h2", {}, "Conducción"),
        el("p.lede", {}, "Cómo se reparte una vuelta entre acelerador, inercia y freno.")),
      el("div.rule")),
    stateCard.node);
  mount(rankSlot, ranksCard.node);

  /* ---------------- the stacked bar ---------------- */
  function buildStateCard() {
    const card = chartCard({
      id: "driving-state",
      title: "Estado de conducción",
      filename: "estado-conduccion",
      methodology: data.methodology,
      context: () => exportContext(),
      csv: () => visibleRows().map((r) => ({
        piloto: r.label,
        equipo: r.team || "",
        vuelta_usada: r.lap ?? "",
        base: ui.basis === "distance" ? "distancia" : "tiempo",
        a_fondo_pct: r.available ? r.shares.full : "",
        gas_parcial_pct: r.available ? r.shares.partial : "",
        coast_pct: r.available ? r.shares.coast : "",
        freno_pct: r.available ? r.shares.brake : "",
        acelerador_valido: r.available,
      })),
    });
    const box = el("div.chart");
    card.setBody(box, legendRow());
    const chart = trackChart(createChart(box, spec()));
    card.setChart(chart, spec);

    card.setControls([
      segmented({
        label: "Vuelta",
        options: [
          { value: "fastest", label: "Vuelta rápida", title: "La vuelta limpia más rápida de cada piloto" },
          { value: "median", label: "Mejor representativa", title: "La vuelta limpia más cercana a su mediana" },
        ],
        value: ui.mode,
        onChange: async (v) => { ui.mode = v; await refresh(); },
      }),
      segmented({
        label: "Base",
        options: [
          { value: "time", label: "Por tiempo", title: "Ponderado por el tiempo real entre muestras" },
          { value: "distance", label: "Por distancia", title: "Ponderado por la distancia recorrida" },
        ],
        value: ui.basis,
        onChange: async (v) => { ui.basis = v; await refresh(); },
      }),
      segmented({
        label: "Vista",
        options: [{ value: "drivers", label: "Pilotos" }, { value: "teams", label: "Equipos" }],
        value: ui.view,
        onChange: (v) => { ui.view = v; redraw(); },
      }),
    ]);

    async function refresh() {
      card.setMeta(["actualizando…"]);
      try {
        await fetchData();
        redraw();
        ranksCard.redraw();
      } catch (error) {
        card.setBody(emptyState("No disponible", error.message));
      }
    }

    function redraw() {
      chart.update(spec());
    }

    card.redraw = redraw;
    return card;

    function spec() {
      const rows = visibleRows();
      const missing = rows.filter((r) => !r.available).length;
      card.setMeta([
        ui.mode === "fastest" ? "vuelta rápida limpia" : "vuelta representativa",
        ui.basis === "distance" ? "% de distancia" : "% de tiempo",
        `${rows.length - missing} pilotos con dato`,
      ]);
      card.setNote(missing
        ? `${missing} ${missing === 1 ? "piloto queda" : "pilotos quedan"} sin clasificar: su canal de acelerador viene plano en esta sesión, y eso es un dato que falta, no un 0 %.`
        : "Los cuatro estados son excluyentes y suman exactamente el 100 % de la vuelta.");

      return stackedSpec({
        rows,
        segments: DRIVING_SEGMENTS,
        valueLabel: ui.basis === "distance" ? "% de la distancia de vuelta" : "% del tiempo de vuelta",
        format: (v) => `${v.toFixed(1)}`,
        tooltip: (payload) => stateTooltip(payload.row, payload.key),
      });
    }
  }

  function stateTooltip(row, key) {
    if (!row.available) {
      return tipHtml(row.label, row.color, [["Acelerador", NO_THROTTLE]],
        "El canal viene plano: no se puede clasificar la vuelta.");
    }
    const unit = ui.basis === "distance" ? "% de distancia" : "% de tiempo";
    return tipHtml(row.label, row.color,
      DRIVING_SEGMENTS.map((seg) => [
        seg.label + (seg.key === key ? " ◂" : ""),
        `${row.shares[seg.key].toFixed(1)} %`,
      ]),
      `${unit} · ${row.lap != null ? `V${row.lap}` : ""} ${row.lapTime || ""}`.trim());
  }

  function visibleRows() {
    if (ui.view === "teams") return teamRows();
    return (data.rows || []).map((r) => ({
      id: r.driver,
      label: r.driver,
      sublabel: r.lap != null ? `V${r.lap} · ${r.lapTime}` : null,
      color: r.color,
      team: r.team,
      lap: r.lap,
      lapTime: r.lapTime,
      available: !!r.available,
      missingLabel: NO_THROTTLE,
      parts: r.available
        ? { full: r.full, partial: r.partial, coast: r.coast, brake: r.brake }
        : null,
    })).map(withParts);
  }

  /** Team view averages the two cars' shares — both are single-lap samples of
   *  the same car, so a mean is the honest aggregate here. */
  function teamRows() {
    const byTeam = new Map();
    for (const r of data.rows || []) {
      if (!r.team) continue;
      const bucket = byTeam.get(r.team) || { team: r.team, color: r.color, drivers: [], rows: [] };
      bucket.drivers.push(r.driver);
      if (r.available) bucket.rows.push(r);
      byTeam.set(r.team, bucket);
    }
    return [...byTeam.values()].map((b) => {
      const n = b.rows.length;
      const mean = (key) => (n ? b.rows.reduce((a, r) => a + r[key], 0) / n : null);
      return withParts({
        id: b.team,
        label: b.team,
        sublabel: `${b.drivers.join(" / ")}${n < b.drivers.length ? " · dato parcial" : ""}`,
        color: b.color,
        team: b.team,
        available: n > 0,
        missingLabel: NO_THROTTLE,
        parts: n ? { full: mean("full"), partial: mean("partial"), coast: mean("coast"), brake: mean("brake") } : null,
      });
    });
  }

  /** The chart wants an ordered list of segments; the tooltip wants a lookup
   *  by state. Build both from the same numbers rather than picking one. */
  function withParts(row) {
    if (!row.parts) return { ...row, shares: null };
    return {
      ...row,
      shares: row.parts,
      parts: DRIVING_SEGMENTS.map((seg) => ({ key: seg.key, value: row.parts[seg.key] })),
    };
  }

  /* ---------------- the four rankings ---------------- */
  function buildRankCard() {
    let tab = "full";
    const card = chartCard({
      id: "driving-rankings",
      title: "Reparto de la vuelta, estado por estado",
      filename: "ranking-conduccion",
      methodology: data.methodology,
      context: () => exportContext(),
      csv: () => rankRows().map((r) => ({
        piloto: r.label,
        equipo: r.team || "",
        estado: SEGMENT_LABEL[tab],
        base: ui.basis === "distance" ? "distancia" : "tiempo",
        porcentaje: isNum(r.value) ? r.value : "",
        vuelta: r.payload?.lap ?? "",
      })),
    });

    const box = el("div.chart");
    card.setBody(box);
    const chart = trackChart(createChart(box, spec()));
    card.setChart(chart, spec);
    card.setControls([
      segmented({
        label: "Estado",
        options: DRIVING_SEGMENTS.map((seg) => ({ value: seg.key, label: seg.label })),
        value: tab,
        onChange: (v) => { tab = v; chart.update(spec()); },
      }),
    ]);
    card.redraw = () => chart.update(spec());
    return card;

    function rankRows() {
      return (data.rows || [])
        .map((r) => ({
          id: r.driver, label: r.driver, team: r.team, color: r.color, styleIndex: r.styleIndex,
          value: r.available ? r[tab] : null,
          payload: r,
        }))
        .sort((a, b) => (a.value == null) - (b.value == null) || (b.value ?? 0) - (a.value ?? 0));
    }

    function spec() {
      const rows = rankRows();
      card.setMeta([
        SEGMENT_LABEL[tab],
        ui.basis === "distance" ? "% de distancia" : "% de tiempo",
        ui.mode === "fastest" ? "vuelta rápida limpia" : "vuelta representativa",
      ]);
      card.setNote(tab === "coast"
        ? "Coast es un estado observado del pedal: acelerador al 5 % o menos, sin freno. No implica gestión de energía — eso se estima aparte, más abajo."
        : null);
      return rankingSpec({
        rows: rows.map((r) => ({ ...r, emptyLabel: NO_THROTTLE })),
        zeroBased: true,
        axisLabel: `${SEGMENT_LABEL[tab]} — % de la vuelta`,
        format: (v) => `${v.toFixed(1)} %`,
        tooltip: (row) => {
          const r = row.payload;
          if (!r.available) return tipHtml(r.driver, r.color, [["Acelerador", NO_THROTTLE]]);
          return tipHtml(r.driver, r.color,
            DRIVING_SEGMENTS.map((seg) => [seg.label, pct(r[seg.key])]),
            `${r.lap != null ? `V${r.lap}` : ""} ${r.lapTime || ""}`.trim());
        },
      });
    }
  }

  function legendRow() {
    return el("div.legend", DRIVING_SEGMENTS.map((seg) => el("span.item",
      el("span.swatch", { style: { background: seg.color } }), seg.label)));
  }
}

/* ========================================================================== */
/* Lift & coast — inferred, and labelled as such                               */
/* ========================================================================== */
function renderLiftCoast(slot, analysis, trackChart, compare) {
  const { available, unavailable } = availabilityFor(analysis, "liftCoast");
  const data = {
    methodology: analysis?.methodology || null,
    thresholds: analysis?.thresholds || null,
  };
  // Keyed by STABLE SERIES ID and labelled with the lap, so three Alonso laps
  // stay three rows instead of collapsing onto one "ALO".
  const drivers = available.map((series) => ({
    id: series.id,
    driver: series.fullLabel || series.label || series.driver,
    abbr: series.driver,
    team: series.team,
    color: series.color,
    styleIndex: series.styleIndex,
    dashIndex: series.dashIndex,
    lap: series.lap,
    lapTime: series.lapTime,
    liftCoast: series.liftCoast,
  }));
  const head = el("div.section-head",
    el("div",
      el("h2", {}, ["Lift & coast estimado ", el("span.badge-derived", {}, "Derivado")]),
      el("p.lede", {}, "Levantar antes de frenar. El feed público no publica ninguna orden de gestión de energía, así que esto se infiere del pedal, no se mide.")),
    el("div.rule"));

  if (!drivers.length) {
    mount(slot, head, el("section.card", el("div.card-body",
      emptyState("Sin telemetría utilizable",
        unavailable.map((item) => `${item.label}: ${item.reason}`).join(" · ")
          || "Ninguna de las vueltas seleccionadas tiene los canales necesarios (acelerador, freno, velocidad y distancia)."))));
    return;
  }

  // Nothing detected is a real, common and correct outcome on a push lap —
  // and it must not be drawn as a chart of zeros. A row of empty bars reads as
  // "measured, and the answer was none"; what actually happened is that the
  // pattern never occurred, and the honest way to say that is in words.
  const anyEvents = drivers.some((d) => d.liftCoast.count > 0 && d.liftCoast.totalDistance > 0);
  if (!anyEvents) {
    mount(slot, head, zeroStateCard(data, drivers));
    return;
  }

  const totalRows = drivers.map((d) => ({
    id: d.driver, label: d.driver, team: d.team, color: d.color, styleIndex: d.styleIndex,
    value: d.liftCoast.totalDistance,
    payload: d,
  })).sort((a, b) => b.value - a.value);

  const totalsCard = chartCard({
    id: "lift-coast-total",
    title: "Lift & coast por vuelta",
    filename: "lift-coast",
    methodology: data.methodology,
    context: () => exportContext(),
    csv: () => drivers.map((d) => ({
      piloto: d.driver, equipo: d.team || "", vuelta: d.lap, tiempo_vuelta: d.lapTime,
      eventos: d.liftCoast.count,
      distancia_total_m: d.liftCoast.totalDistance,
      tiempo_total_s: d.liftCoast.totalTime,
    })),
  });
  const totalsBox = el("div.chart");
  totalsCard.setBody(totalsBox);
  const totalsSpec = () => rankingSpec({
    rows: totalRows,
    zeroBased: true,
    axisLabel: "Distancia total en lift & coast (m)",
    format: (v) => `${Math.round(v)} m`,
    tooltip: (row) => {
      const lc = row.payload.liftCoast;
      return tipHtml(row.payload.driver, row.payload.color, [
        ["Eventos", lc.count],
        ["Distancia", `${Math.round(lc.totalDistance)} m`],
        ["Tiempo", `${num(lc.totalTime, 2)} s`],
        ["Vuelta", `V${row.payload.lap} · ${row.payload.lapTime}`],
      ], "Estimación derivada del pedal");
    },
  });
  totalsCard.setChart(trackChart(createChart(totalsBox, totalsSpec())), totalsSpec);
  // The ranking says how much; the circuit says where. Shared as one image
  // they answer the question people actually ask about lift & coast.
  const mapFactory = liftCoastMapFactory(compare, drivers);
  if (mapFactory) totalsCard.setCompanion(mapFactory);
  totalsCard.setMeta([
    `${drivers.length} pilotos`,
    `${drivers.reduce((a, d) => a + d.liftCoast.count, 0)} eventos detectados`,
    "estimación",
  ]);
  totalsCard.setNote(drivers.every((d) => d.liftCoast.count === 0)
    ? "Ningún tramo de estas vueltas cumple los criterios de lift & coast. En una vuelta lanzada es lo esperable: el paso del acelerador al freno es directo."
    : "Un evento cuenta sólo si el piloto venía a fondo, levanta sin frenar, el coche pierde velocidad y una frenada real empieza justo después.");

  const detail = cornerTable(data, drivers);
  mount(slot, head, totalsCard.node, detail);
}

/**
 * A circuit painted with only the detected lift & coast stretches. Built from
 * the geometry the comparison already loaded, so this costs a render rather
 * than a request. Returns null when there is no geometry or nothing to paint —
 * an empty circuit is not worth half a shared image.
 */
function liftCoastMapFactory(compare, drivers) {
  const ref = compare?.drivers?.[0];
  if (!ref?.x?.length || !compare?.distance?.length) return null;

  const zones = drivers.flatMap((d) => {
    const meta = compare.drivers.find((x) => x.driver === d.driver);
    return (d.liftCoast?.events || []).map((e) => ({
      color: meta?.color || d.color,
      from: e.liftDistance,
      to: e.brakeDistance,
    }));
  });
  if (!zones.length) return null;

  return () => trackMapSpec({
    x: ref.x,
    y: ref.y,
    corners: compare.corners,
    colorAt: (i) => {
      const distance = compare.distance[i];
      const zone = zones.find((z) => distance >= z.from && distance <= z.to);
      return zone ? readable(zone.color) : NEUTRAL;
    },
    caption: "Lift & coast estimado",
  });
}

/** Every detected event, corner by corner. */
function cornerTable(data, drivers) {
  const rows = [];
  for (const d of drivers) {
    for (const e of d.liftCoast.events) {
      rows.push({ driver: d, event: e });
    }
  }
  if (!rows.length) return el("div");

  rows.sort((a, b) => (a.event.brakeDistance - b.event.brakeDistance)
    || a.driver.driver.localeCompare(b.driver.driver));

  return tableCard({
    id: "lift-coast-corners",
    title: "Lift & coast por curva",
    filename: "lift-coast-curvas",
    methodology: data.methodology,
    context: () => exportContext(),
    head: [
      { label: "Curva", sticky: true, align: "left" },
      { label: "Piloto", align: "left" },
      { label: "Levanta antes de frenar" },
      { label: "Distancia en coast" },
      { label: "Tiempo en coast" },
      { label: "Velocidad" },
    ],
    rows: rows.map(({ driver, event }) => [
      el("td.col-driver", {}, event.corner ? `T${event.corner}` : DASH),
      driverCell(driver.driver, { color: driver.color, sticky: false }),
      `${Math.round(event.liftBeforeBrake)} m`,
      `${Math.round(event.coastDistance)} m`,
      `${num(event.coastTime, 2)} s`,
      `${Math.round(event.speedIn)} → ${Math.round(event.speedOut)} km/h`,
    ]),
    meta: [`${rows.length} eventos`, "estimación derivada"],
    note: "Distancias medidas sobre la traza de la vuelta seleccionada de cada piloto.",
    csv: () => rows.map(({ driver, event }) => ({
      curva: event.corner ? `T${event.corner}` : "",
      piloto: driver.driver,
      vuelta: driver.lap,
      levanta_antes_de_frenar_m: event.liftBeforeBrake,
      distancia_coast_m: event.coastDistance,
      tiempo_coast_s: event.coastTime,
      velocidad_entrada_kmh: event.speedIn,
      velocidad_salida_kmh: event.speedOut,
      distancia_lift_m: event.liftDistance,
      distancia_frenada_m: event.brakeDistance,
    })),
    exportRows: () => rows.map(({ driver, event }) => ({
      accent: driver.color,
      cells: [
        { text: event.corner ? `T${event.corner}` : DASH },
        { text: driver.driver, bold: true },
        { text: `${Math.round(event.liftBeforeBrake)} m` },
        { text: `${Math.round(event.coastDistance)} m` },
        { text: `${num(event.coastTime, 2)} s` },
        { text: `${Math.round(event.speedIn)}→${Math.round(event.speedOut)}` },
      ],
    })),
  }).node;
}

/**
 * What we looked at, and what we did not find. The list of laps is the point:
 * it turns "no events" from a shrug into a statement about specific laps.
 */
function zeroStateCard(data, drivers) {
  const card = chartCard({
    id: "lift-coast-empty",
    title: "Lift & coast estimado",
    filename: "lift-coast",
    methodology: data.methodology,
    context: () => exportContext(),
    csv: () => drivers.map((d) => ({
      piloto: d.driver, equipo: d.team || "", vuelta: d.lap, tiempo_vuelta: d.lapTime,
      eventos: 0, distancia_total_m: 0, tiempo_total_s: 0,
    })),
  });
  card.setMeta([`${drivers.length} vueltas analizadas`, "0 eventos", "estimación"]);
  card.setBody(
    el("div.state",
      el("div.headline", {}, "No se detectaron eventos de lift & coast válidos"),
      el("div.detail", {},
        "En las vueltas seleccionadas no hay ningún tramo en el que el piloto levante "
        + "viniendo de acelerador alto, el coche pierda velocidad y una frenada real "
        + "empiece justo después. En una vuelta lanzada es lo esperable: el paso del "
        + "acelerador al freno es directo.")),
    el("div.analysed",
      el("div.micro", {}, "Vueltas analizadas"),
      el("div.rows", drivers.map((d) => el("div.row",
        el("span.bar", { style: { background: readable(d.color) } }),
        el("span.name", {}, d.driver),
        el("span.val", {}, `V${d.lap} · ${d.lapTime}`))))),
  );
  card.setNote("Los umbrales del detector se documentan en «Método». No se dibuja ninguna barra "
    + "porque no hay ninguna magnitud que representar.");

  // The image says the same thing: what was examined, and that the answer was
  // none. A table of the laps analysed, with no bars anywhere — an exported
  // chart of four zero-length bars would be the very thing this card exists to
  // avoid.
  card.opts.exportTitle = "Lift & coast · sin eventos detectados";
  card.opts.socialNote = "Estimación derivada · Datos: FastF1";
  card.setTableExport(() => ({
    message: "Ningún tramo cumple los criterios: levantar viniendo de acelerador alto, "
      + "perder velocidad y frenar justo después. En una vuelta lanzada es lo esperable.",
    head: [
      { label: "Piloto", align: "left" },
      { label: "Equipo", align: "left" },
      { label: "Vuelta" },
      { label: "Tiempo" },
      { label: "Eventos" },
    ],
    rows: drivers.map((d) => ({
      accent: d.color,
      cells: [
        { text: d.driver, bold: true },
        { text: d.team || DASH, mono: false, dim: true },
        { text: d.lap != null ? `V${d.lap}` : DASH },
        { text: d.lapTime || DASH },
        { text: "0", dim: true },
      ],
    })),
  }));
  return card.node;
}

function loadingCard(title) {
  return el("section.card",
    el("header.card-head", el("div.head-text",
      el("h3", {}, title),
      el("div.meta", el("span", {}, "cargando telemetría…")))),
    el("div.card-body", el("div.skeleton", { style: { height: "260px" } })));
}

export { SEGMENT_COLOR, loadingCard };
