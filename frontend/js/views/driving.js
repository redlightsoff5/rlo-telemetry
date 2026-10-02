/* ==========================================================================
   DRIVING & ENERGY
   --------------------------------------------------------------------------
   How a lap was driven, rather than how fast it was. Four mutually exclusive
   states — full throttle, partial throttle, coast, brake — that add up to the
   whole lap, then the same four as individual rankings, then the part that is
   inferred rather than observed: lift & coast.

   The line between the two is the point of this section. Coast is a fact about
   the pedal. Lift & coast is a guess about an intention, and it is labelled
   DERIVED everywhere it appears, because the public feed carries no energy or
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

const NO_THROTTLE = "No throttle data";

/**
 * The whole Driving & energy tab.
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
     before this card existed, so the "fastest / representative lap" toggle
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
        el("h2", {}, "Driving"),
        el("p.lede", {}, "How a lap splits between throttle, coasting and brake.")),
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
      title: "Driving state",
      filename: "driving-state",
      methodology: analysis?.methodology || null,
      context: () => exportContext(),
      csv: () => rows().map((r) => ({
        series_id: r.id,
        driver: r.abbr,
        season: r.year ?? "",
        session: r.session || "",
        team: r.team || "",
        lap_used: r.lap ?? "",
        lap_rule: r.selectionRule || "",
        basis: ui.basis === "distance" ? "distance" : "time",
        full_throttle_pct: r.available ? r.shares.full : "",
        partial_throttle_pct: r.available ? r.shares.partial : "",
        coast_pct: r.available ? r.shares.coast : "",
        brake_pct: r.available ? r.shares.brake : "",
        throttle_valid: r.available,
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
          { value: "time", label: "By time", title: "Weighted by the real time between samples" },
          { value: "distance", label: "By distance", title: "Weighted by the distance covered" },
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
        `${list.length - missing.length} ${list.length - missing.length === 1 ? "lap" : "laps"}`,
        ui.basis === "distance" ? "% of distance" : "% of time",
        seasonsLabel(list),
      ].filter(Boolean));
      card.setNote(missing.length
        ? `${missing.map((r) => `${r.label}: ${r.reason}`).join(" · ")}. That is missing data, not a 0 %.`
        : "The four states are mutually exclusive and add up to exactly 100 % of the lap.");

      return stackedSpec({
        rows: list,
        segments: DRIVING_SEGMENTS,
        valueLabel: ui.basis === "distance" ? "% of the lap distance" : "% of the lap time",
        format: (v) => `${v.toFixed(1)}`,
        tooltip: (payload) => stateTooltip(payload.row, payload.key),
      });
    }
  }

  function stateTooltip(row, key) {
    if (!row.available) {
      return tipHtml(row.label, row.color, [["Throttle", NO_THROTTLE]], row.reason);
    }
    const unit = ui.basis === "distance" ? "% of distance" : "% of time";
    return tipHtml(row.label, row.color,
      DRIVING_SEGMENTS.map((seg) => [
        seg.label + (seg.key === key ? " ◂" : ""),
        `${row.shares[seg.key].toFixed(1)} %`,
      ]),
      `${unit} · ${row.lap != null ? `L${row.lap}` : ""} ${row.lapTime || ""}`.trim());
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
        sublabel: series.lap != null ? `L${series.lap} · ${series.lapTime || DASH}` : null,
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

  /** "3 seasons" only when the selection actually spans more than one. */
  function seasonsLabel(list) {
    const years = new Set(list.map((r) => r.year).filter((y) => y != null));
    return years.size > 1 ? `${years.size} seasons` : null;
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
      title: "The lap split, state by state",
      filename: "driving-ranking",
      methodology: analysis?.methodology || null,
      context: () => exportContext(),
      csv: () => rankRows().map((r) => ({
        series_id: r.id,
        driver: r.payload.abbr,
        season: r.payload.year ?? "",
        team: r.team || "",
        state: SEGMENT_LABEL[tab],
        basis: ui.basis === "distance" ? "distance" : "time",
        percentage: isNum(r.value) ? r.value : "",
        lap: r.payload.lap ?? "",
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
        ui.basis === "distance" ? "% of distance" : "% of time",
        `${list.length} ${list.length === 1 ? "lap" : "laps"}`,
      ]);
      card.setNote(tab === "coast"
        ? "Coast is an observed pedal state: throttle at 5 % or less, no brake. It does not imply energy management \u2014 that is estimated separately, below."
        : null);
      return rankingSpec({
        rows: list.map((r) => ({ ...r, emptyLabel: NO_THROTTLE })),
        zeroBased: true,
        axisLabel: `${SEGMENT_LABEL[tab]} \u2014 % of the lap`,
        format: (v) => `${v.toFixed(1)} %`,
        tooltip: (row) => {
          const r = row.payload;
          if (!r.available) return tipHtml(r.label, r.color, [["Throttle", NO_THROTTLE]], r.reason);
          return tipHtml(r.label, r.color,
            DRIVING_SEGMENTS.map((seg) => [seg.label, pct(r.shares[seg.key])]),
            `${r.lap != null ? `L${r.lap}` : ""} ${r.lapTime || ""}`.trim());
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
      el("h2", {}, "Estimated lift & coast"),
      el("p.lede", {}, "Lifting before braking. The public feed publishes no energy-management call at all, so this is inferred from the pedal, not measured.")),
    el("div.rule"));

  if (!drivers.length) {
    mount(slot, head, el("section.card", el("div.card-body",
      emptyState("No usable telemetry",
        unavailable.map((item) => `${item.label}: ${item.reason}`).join(" · ")
          || "None of the selected laps has the channels needed (throttle, brake, speed and distance)."))));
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
    title: "Lift & coast per lap",
    filename: "lift-coast",
    methodology: data.methodology,
    context: () => exportContext(),
    csv: () => drivers.map((d) => ({
      driver: d.driver, team: d.team || "", lap: d.lap, lap_time: d.lapTime,
      events: d.liftCoast.count,
      total_distance_m: d.liftCoast.totalDistance,
      total_time_s: d.liftCoast.totalTime,
    })),
  });
  const totalsBox = el("div.chart");
  totalsCard.setBody(totalsBox);
  const totalsSpec = () => rankingSpec({
    rows: totalRows,
    zeroBased: true,
    axisLabel: "Total distance in lift & coast (m)",
    format: (v) => `${Math.round(v)} m`,
    tooltip: (row) => {
      const lc = row.payload.liftCoast;
      return tipHtml(row.payload.driver, row.payload.color, [
        ["Events", lc.count],
        ["Distance", `${Math.round(lc.totalDistance)} m`],
        ["Time", `${num(lc.totalTime, 2)} s`],
        ["Lap", `L${row.payload.lap} · ${row.payload.lapTime}`],
      ], "An estimate derived from the pedal");
    },
  });
  totalsCard.setChart(trackChart(createChart(totalsBox, totalsSpec())), totalsSpec);
  // The ranking says how much; the circuit says where. Shared as one image
  // they answer the question people actually ask about lift & coast.
  const mapFactory = liftCoastMapFactory(compare, drivers);
  if (mapFactory) totalsCard.setCompanion(mapFactory);
  totalsCard.setMeta([
    `${drivers.length} drivers`,
    `${drivers.reduce((a, d) => a + d.liftCoast.count, 0)} events detected`,
    "estimate",
  ]);
  totalsCard.setNote(drivers.every((d) => d.liftCoast.count === 0)
    ? "No stretch of these laps meets the lift & coast criteria. On a push lap that is what you would expect: the move from throttle to brake is direct."
    : "An event only counts when the driver was flat out, lifts without braking, the car loses speed and a real braking event starts right afterwards.");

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
    title: "Lift & coast per corner",
    filename: "lift-coast-corners",
    methodology: data.methodology,
    context: () => exportContext(),
    head: [
      { label: "Corner", sticky: true, align: "left" },
      { label: "Driver", align: "left" },
      { label: "Lift before braking" },
      { label: "Coast distance" },
      { label: "Coast time" },
      { label: "Speed" },
    ],
    rows: rows.map(({ driver, event }) => [
      el("td.col-driver", {}, event.corner ? `T${event.corner}` : DASH),
      driverCell(driver.driver, { color: driver.color, sticky: false }),
      `${Math.round(event.liftBeforeBrake)} m`,
      `${Math.round(event.coastDistance)} m`,
      `${num(event.coastTime, 2)} s`,
      `${Math.round(event.speedIn)} → ${Math.round(event.speedOut)} km/h`,
    ]),
    meta: [`${rows.length} events`, "a derived estimate"],
    note: "Distances measured on the trace of each driver's selected lap.",
    csv: () => rows.map(({ driver, event }) => ({
      corner: event.corner ? `T${event.corner}` : "",
      driver: driver.driver,
      lap: driver.lap,
      lift_before_braking_m: event.liftBeforeBrake,
      coast_distance_m: event.coastDistance,
      coast_time_s: event.coastTime,
      entry_speed_kmh: event.speedIn,
      exit_speed_kmh: event.speedOut,
      lift_distance_m: event.liftDistance,
      braking_distance_m: event.brakeDistance,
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
    title: "Estimated lift & coast",
    filename: "lift-coast",
    methodology: data.methodology,
    context: () => exportContext(),
    csv: () => drivers.map((d) => ({
      driver: d.driver, team: d.team || "", lap: d.lap, lap_time: d.lapTime,
      events: 0, total_distance_m: 0, total_time_s: 0,
    })),
  });
  card.setMeta([`${drivers.length} laps analysed`, "0 events", "estimate"]);
  card.setBody(
    el("div.state",
      el("div.headline", {}, "No valid lift & coast events were detected"),
      el("div.detail", {},
        "In the selected laps there is no stretch where the driver lifts off high "
        + "throttle, the car loses speed and a real braking event starts right "
        + "afterwards. On a push lap that is what you would expect: the move from "
        + "throttle to brake is direct.")),
    el("div.analysed",
      el("div.micro", {}, "Laps analysed"),
      el("div.rows", drivers.map((d) => el("div.row",
        el("span.bar", { style: { background: readable(d.color) } }),
        el("span.name", {}, d.driver),
        el("span.val", {}, `L${d.lap} · ${d.lapTime}`))))),
  );
  card.setNote("The detector's thresholds are documented under \u201cMethod\u201d. No bar is drawn "
    + "because there is no quantity to represent.");

  // The image says the same thing: what was examined, and that the answer was
  // none. A table of the laps analysed, with no bars anywhere — an exported
  // chart of four zero-length bars would be the very thing this card exists to
  // avoid.
  card.opts.exportTitle = "Lift & coast · no events detected";
  card.opts.socialNote = "A derived estimate · Data: FastF1";
  card.setTableExport(() => ({
    message: "No stretch meets the criteria: lifting off high throttle, losing speed and "
      + "braking right afterwards. On a push lap that is what you would expect.",
    head: [
      { label: "Driver", align: "left" },
      { label: "Team", align: "left" },
      { label: "Lap" },
      { label: "Time" },
      { label: "Events" },
    ],
    rows: drivers.map((d) => ({
      accent: d.color,
      cells: [
        { text: d.driver, bold: true },
        { text: d.team || DASH, mono: false, dim: true },
        { text: d.lap != null ? `L${d.lap}` : DASH },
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
      el("div.meta", el("span", {}, "loading telemetry\u2026")))),
    el("div.card-body", el("div.skeleton", { style: { height: "260px" } })));
}

export { SEGMENT_COLOR, loadingCard };
