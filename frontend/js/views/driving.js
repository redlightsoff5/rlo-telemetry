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
import { exportContext } from "../state.js";
import { withState, emptyState } from "../ui/states.js";
import { chartCard } from "../ui/card.js";
import { tableCard, driverCell, textCell } from "../ui/table.js";
import { segmented } from "../ui/controls.js";
import { createChart } from "../charts/engine.js";
import { stackedSpec, DRIVING_SEGMENTS, SEGMENT_COLOR, SEGMENT_LABEL } from "../charts/stacked.js";
import { rankingSpec } from "../charts/ranking.js";
import { trackMapSpec, NEUTRAL } from "../charts/trackmap.js";
import { tipHtml } from "./pace.js";
import { availabilityFor, drivingShares } from "../analysisModel.js";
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

  /* Both halves of this tab now read the same resolved series. Driving state
     used to fetch the whole session's field from /throttle and pick its own
     laps, so the top of the tab answered about drivers nobody had selected
     while the bottom answered about the laps that were. */
  renderDrivingState(stateSlot, rankSlot, trackChart, analysis);
  renderLiftCoast(lcSlot, analysis, trackChart, compare);
  return root;
}

/* ========================================================================== */
/* Driving state — one bar per SELECTED SERIES, four parts, 100 %              */
/* ========================================================================== */
function renderDrivingState(stateSlot, rankSlot, trackChart, analysis) {
  /* One control. Which lap each series is was decided by its LapRef long
     before this card existed, so the "vuelta rápida / representativa" toggle
     that used to live here is gone: it asked the session a second question and
     answered it for laps nobody had selected. The basis is a genuine choice
     about how to read the same lap, and both weightings already travelled with
     the series, so switching is a redraw and not a request. */
  const ui = { basis: "time" };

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

  /** The series that can be classified, and the reason for each that cannot. */
  function verdict() {
    return availabilityFor(analysis, "drivingState");
  }

  /* ---------------- the stacked bar ---------------- */
  function buildStateCard() {
    const card = chartCard({
      id: "driving-state",
      title: "Estado de conducción",
      filename: "estado-conduccion",
      methodology: analysis?.methodology || null,
      context: () => exportContext(),
      csv: () => rows().map((r) => ({
        serie_id: r.id,
        piloto: r.abbr,
        temporada: r.year ?? "",
        sesion: r.session || "",
        equipo: r.team || "",
        vuelta_usada: r.lap ?? "",
        regla_de_vuelta: r.selectionRule || "",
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
        label: "Base",
        options: [
          { value: "time", label: "Por tiempo", title: "Ponderado por el tiempo real entre muestras" },
          { value: "distance", label: "Por distancia", title: "Ponderado por la distancia recorrida" },
        ],
        value: ui.basis,
        onChange: (v) => { ui.basis = v; redraw(); ranksCard.redraw(); },
      }),
    ]);

    function redraw() { chart.update(spec()); }
    card.redraw = redraw;
    return card;

    function spec() {
      const list = rows();
      const missing = list.filter((r) => !r.available);
      card.setMeta([
        `${list.length - missing.length} ${list.length - missing.length === 1 ? "vuelta" : "vueltas"}`,
        ui.basis === "distance" ? "% de distancia" : "% de tiempo",
        seasonsLabel(list),
      ].filter(Boolean));
      card.setNote(missing.length
        ? `${missing.map((r) => `${r.label}: ${r.reason}`).join(" · ")}. Eso es un dato que falta, no un 0 %.`
        : "Los cuatro estados son excluyentes y suman exactamente el 100 % de la vuelta.");

      return stackedSpec({
        rows: list,
        segments: DRIVING_SEGMENTS,
        valueLabel: ui.basis === "distance" ? "% de la distancia de vuelta" : "% del tiempo de vuelta",
        format: (v) => `${v.toFixed(1)}`,
        tooltip: (payload) => stateTooltip(payload.row, payload.key),
      });
    }
  }

  function stateTooltip(row, key) {
    if (!row.available) {
      return tipHtml(row.label, row.color, [["Acelerador", NO_THROTTLE]], row.reason);
    }
    const unit = ui.basis === "distance" ? "% de distancia" : "% de tiempo";
    return tipHtml(row.label, row.color,
      DRIVING_SEGMENTS.map((seg) => [
        seg.label + (seg.key === key ? " ◂" : ""),
        `${row.shares[seg.key].toFixed(1)} %`,
      ]),
      `${unit} · ${row.lap != null ? `V${row.lap}` : ""} ${row.lapTime || ""}`.trim());
  }

  /**
   * One row per selected series, keyed by its stable series ID.
   *
   * Never by driver: three Alonso laps from three seasons are three rows that
   * share an abbreviation and nothing else, and keying by "ALO" collapsed them
   * into one. The visible name is a label; the identity is the ID.
   */
  function rows() {
    const { unavailable } = verdict();
    const reasons = new Map(unavailable.map((item) => [item.id, item.reason]));
    return (analysis?.series || []).map((series) => {
      const shares = drivingShares(series, ui.basis);
      return withParts({
        id: series.id,
        label: series.fullLabel || series.label || series.driver,
        abbr: series.driver,
        sublabel: series.lap != null ? `V${series.lap} · ${series.lapTime || DASH}` : null,
        color: series.color,
        team: series.team,
        year: series.year,
        session: series.session,
        lap: series.lap,
        lapTime: series.lapTime,
        selectionRule: series.selectionRule,
        available: !!shares,
        reason: reasons.get(series.id) || NO_THROTTLE,
        missingLabel: NO_THROTTLE,
        parts: shares
          ? { full: shares.full, partial: shares.partial, coast: shares.coast, brake: shares.brake }
          : null,
      });
    });
  }

  /** "3 temporadas" only when the selection actually spans more than one. */
  function seasonsLabel(list) {
    const years = new Set(list.map((r) => r.year).filter((y) => y != null));
    return years.size > 1 ? `${years.size} temporadas` : null;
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
      methodology: analysis?.methodology || null,
      context: () => exportContext(),
      csv: () => rankRows().map((r) => ({
        serie_id: r.id,
        piloto: r.payload.abbr,
        temporada: r.payload.year ?? "",
        equipo: r.team || "",
        estado: SEGMENT_LABEL[tab],
        base: ui.basis === "distance" ? "distancia" : "tiempo",
        porcentaje: isNum(r.value) ? r.value : "",
        vuelta: r.payload.lap ?? "",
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
      return rows()
        .map((r) => ({
          id: r.id, label: r.label, team: r.team, color: r.color,
          value: r.available ? r.shares[tab] : null,
          payload: r,
        }))
        .sort((a, b) => (a.value == null) - (b.value == null) || (b.value ?? 0) - (a.value ?? 0));
    }

    function spec() {
      const list = rankRows();
      card.setMeta([
        SEGMENT_LABEL[tab],
        ui.basis === "distance" ? "% de distancia" : "% de tiempo",
        `${list.length} ${list.length === 1 ? "vuelta" : "vueltas"}`,
      ]);
      card.setNote(tab === "coast"
        ? "Coast es un estado observado del pedal: acelerador al 5 % o menos, sin freno. No implica gestión de energía — eso se estima aparte, más abajo."
        : null);
      return rankingSpec({
        rows: list.map((r) => ({ ...r, emptyLabel: NO_THROTTLE })),
        zeroBased: true,
        axisLabel: `${SEGMENT_LABEL[tab]} — % de la vuelta`,
        format: (v) => `${v.toFixed(1)} %`,
        tooltip: (row) => {
          const r = row.payload;
          if (!r.available) return tipHtml(r.label, r.color, [["Acelerador", NO_THROTTLE]], r.reason);
          return tipHtml(r.label, r.color,
            DRIVING_SEGMENTS.map((seg) => [seg.label, pct(r.shares[seg.key])]),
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
      /* The "Derivado" badge sat in the title saying what the sentence below it
         already says at length. "estimado" is in the title and the lede states
         outright that this is inferred from the pedal — the honesty is intact
         and the heading stops carrying a chip that repeats it. */
      el("h2", {}, "Lift & coast estimado"),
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
