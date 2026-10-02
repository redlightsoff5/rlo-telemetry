/* ==========================================================================
   VUELTAS — lap discovery.
   --------------------------------------------------------------------------
   The session before the analysis. A grid of every driver's laps, coloured by
   pace and marked by status, from which one exact lap is selected and handed
   to whichever tool can analyse it.

   The unit of selection is a canonical LapRef, never a driver. "ALO" is not a
   thing you can analyse; "ALO, Silverstone 2026, Q, lap 8" is. Everything on
   this page — the grid, the selected panel, the ideal-lap sectors — produces
   the same identity, and the Open-in control decides where it can go.
   ========================================================================== */

import { el, mount } from "../dom.js";
import { api } from "../api.js";
import { state, exportContext } from "../state.js";
import { withState, emptyState } from "../ui/states.js";
import { chartCard } from "../ui/card.js";
import { segmented } from "../ui/controls.js";
import { canonicalLapRef } from "../telemetryState.js";
import { openInControl, addToComparison, openInTelemetry, lapLabel } from "../ui/openIn.js";
import { DASH, lapTime, readable } from "../format.js";

export async function renderLaps(target, { navigate }) {
  return withState(target, async () => {
    /* Only the lap grid is awaited. It arrives in about half a second; the
       ideal lap and the energy roster both need the session's TELEMETRY layer
       and take four and a half, and awaiting all three together made the page
       four seconds slower than its own primary content. They now fill in
       where they belong, and the grid is usable immediately. */
    const catalogue = await api.lapsCatalogue(state.base);
    return build(catalogue, navigate);
  }, { steps: ["Loading the lap catalogue"] });
}

function currentSessionRef() {
  return { year: state.year, eventKey: state.meta?.location || state.event?.name || "",
           round: state.round, session: state.session };
}

function build(catalogue, navigate) {
  const root = el("div.laps-view");
  const drivers = catalogue.drivers || [];
  if (!drivers.length) {
    root.append(emptyState("No laps", "This session published no timed laps."));
    return root;
  }

  // Filled in by the deferred loads below; until then Energy is simply not
  // offered, which is the same thing the roster says when it fails.
  let roster = null;

  const ui = { validOnly: false, selected: null };
  const detailSlot = el("div");
  const gridSlot = el("div");

  const energyAvailable = (driver) => {
    const entry = (roster?.drivers || []).find((d) => d.driver === driver);
    return entry ? { available: entry.available, reason: entry.reason } : null;
  };

  /* One place builds the identity, so every action on this page agrees. */
  const lapRefFor = (driver, lap) => canonicalLapRef({
    sessionRef: currentSessionRef(),
    driver: driver.driver,
    selectionRule: "manual",
    lapNumber: lap.lap,
  });

  const select = (driver, lap) => {
    ui.selected = { driver, lap, lapRef: lapRefFor(driver, lap) };
    renderDetail();
    renderGrid();
  };

  root.append(
    el("div.section-head",
      el("div",
        el("h2", {}, "Laps"),
        el("p.lede", {}, "Every lap of the session, with its status. Pick one and open it "
          + "in the tool that can analyse it \u2014 the exact lap travels with you.")),
      el("div.rule")),
    detailSlot, gridSlot);
  /* The ideal lap is part of this view, so it keeps its place in the order —
     it just does not hold the grid up while it loads. */
  const idealSlot = el("div");
  root.append(idealSlot);
  api.idealLap(state.base)
    .then((ideal) => {
      if (ideal) mount(idealSlot, idealLapCard(ideal, navigate, energyAvailable, select, drivers));
    })
    .catch(() => { /* no ideal lap for this session; the card simply is absent */ });

  // Decides only whether "abrir en Energía" is offered, so it must never be
  // something the page waits for.
  api.energyRoster(state.base)
    .then((data) => { roster = data; })
    .catch(() => { /* Energy stays unoffered */ });

  renderDetail();
  renderGrid();
  return root;

  /* ---- the selected lap, and where it can go ---- */
  function renderDetail() {
    if (!ui.selected) {
      mount(detailSlot, el("div.lap-detail.empty",
        el("span.micro", {}, "Select a lap from the grid to analyse it.")));
      return;
    }
    const { driver, lap, lapRef } = ui.selected;
    const sectors = lap.sectorTimes || {};
    mount(detailSlot, el("div.lap-detail",
      el("div.lap-detail-head",
        el("span.bar", { style: { background: readable(driver.color) } }),
        el("strong", {}, driver.name || driver.driver),
        el("span.mono.lap-no", {}, `L${lap.lap}`),
        el("span.mono.lap-time", {}, lapTime(lap.seconds)),
        lap.compound ? el("span.compound", {
          style: { borderColor: lap.compoundColor || "var(--border)" },
        }, lap.compoundShort || lap.compound) : null,
        ...statusTags(lap)),
      el("div.lap-detail-sectors",
        ...["s1", "s2", "s3"].map((key) => el("span.sector",
          el("span.k", {}, key.toUpperCase()),
          el("span.v.mono", {}, Number.isFinite(sectors[key]) ? sectors[key].toFixed(3) : DASH)))),
      el("div.lap-detail-actions",
        el("button.btn.btn-primary", {
          type: "button",
          // The primary action opens ONE series. Comparison stays optional.
          onclick: () => openInTelemetry(lapRef, navigate),
        }, "Analyse telemetry"),
        el("button.btn", {
          type: "button",
          title: state.telemetryComparison
            ? "Add this lap to the active comparison, without changing the reference"
            : "There is no active comparison yet: this lap will open on its own",
          onclick: () => addToComparison(lapRef, navigate),
        }, "+ Add to the comparison")),
      openInControl(lapRef, {
        navigate, currentSession: currentSessionRef(), energyAvailable,
      })));
  }

  /* ---- the grid ---- */
  function renderGrid() {
    const shown = drivers;
    const maxLap = Math.max(...shown.flatMap((d) => (d.laps || []).map((l) => l.lap)), 0);
    const timed = shown.flatMap((d) => (d.laps || []).map((l) => l.seconds)).filter(Number.isFinite);
    const best = timed.length ? Math.min(...timed) : null;
    const worst = timed.length ? Math.max(...timed) : null;

    const card = chartCard({
      id: "lap-heatmap",
      title: "Lap grid",
      filename: "session-laps",
      context: () => exportContext(),
      methodology: {
        source: "The session's canonical lap catalogue (FastF1).",
        filtering: "The \u201cvalid only\u201d filter hides deleted laps, pit laps and laps with no time.",
        calculation: "The colour compares each lap with the fastest of the session.",
        assumptions: "Each cell is one timed lap by one driver.",
        limitations: "The SC/VSC status is a PER-LAP fact; it does not say where in the lap it happened.",
      },
      csv: () => shown.flatMap((d) => (d.laps || []).map((l) => ({
        year: state.year, round: state.round, session: state.session,
        driver: d.driver, lap: l.lap, seconds: l.seconds ?? "",
        compound: l.compound || "", deleted: l.deleted, pit: l.pit,
        clean: l.clean, personal_best: l.personalBest,
      }))),
    });
    card.setControls([
      segmented({
        label: "Show",
        options: [{ value: "all", label: "All" }, { value: "valid", label: "Valid only" }],
        value: ui.validOnly ? "valid" : "all",
        onChange: (value) => { ui.validOnly = value === "valid"; renderGrid(); },
      }),
    ]);
    card.setMeta([`${shown.length} drivers`, `${maxLap} laps`]);
    card.setNote("Click a cell to select that exact lap.");

    const header = el("tr", el("th.corner", {}, "L"),
      ...shown.map((d) => el("th", { title: d.name || d.driver },
        el("span.bar", { style: { background: readable(d.color) } }), d.driver)));

    const rows = [];
    for (let n = 1; n <= maxLap; n++) {
      const cells = shown.map((driver) => {
        const lap = (driver.laps || []).find((l) => l.lap === n);
        if (!lap || (ui.validOnly && !isValid(lap))) return el("td.cell.blank", {}, "");
        return el("td", {}, lapCell(driver, lap, best, worst));
      });
      rows.push(el("tr", el("th.lapno", {}, String(n)), ...cells));
    }

    card.setBody(el("div.lap-grid-wrap",
      el("table.lap-grid", el("thead", header), el("tbody", rows))));
    mount(gridSlot, card.node);
  }

  function lapCell(driver, lap, best, worst) {
    const selected = ui.selected
      && ui.selected.driver.driver === driver.driver && ui.selected.lap.lap === lap.lap;
    const status = cellStatus(lap);
    return el("button.lap-cell", {
      type: "button",
      dataset: { status, selected: String(!!selected) },
      style: status === "timed" ? { background: paceColour(lap.seconds, best, worst) } : {},
      title: cellTitle(driver, lap),
      "aria-label": `${driver.driver} vuelta ${lap.lap}: ${cellTitle(driver, lap)}`,
      "aria-pressed": String(!!selected),
      onclick: () => select(driver, lap),
    },
    status === "timed" ? lapTime(lap.seconds) : statusShort(status),
    lap.personalBest && status === "timed" ? el("span.pb", {}, "") : null);
  }
}

/* ---- status vocabulary, shared by the cell, the tooltip and the tags ---- */

function isValid(lap) {
  return Number.isFinite(lap.seconds) && !lap.deleted && !lap.pit;
}

function cellStatus(lap) {
  if (lap.deleted) return "deleted";
  if (!Number.isFinite(lap.seconds)) return "notime";
  if (lap.pit) return "pit";
  return "timed";
}

function statusShort(status) {
  return { deleted: "DEL", pit: "PIT", notime: "—" }[status] || "—";
}

function statusTags(lap) {
  const tags = [];
  if (lap.deleted) tags.push(["deleted", "DELETED"]);
  if (lap.pit) tags.push(["pit", "PIT"]);
  if (lap.personalBest) tags.push(["pb", "PERSONAL BEST"]);
  if (lap.clean) tags.push(["clean", "REPRESENTATIVE"]);
  // Lap-level race control. Deliberately not placed anywhere within the lap.
  if (lap.neutral) tags.push(["neutral", "SC/VSC"]);
  if (lap.yellow) tags.push(["yellow", "YELLOW"]);
  return tags.map(([kind, label]) => el("span.lap-tag", { dataset: { kind } }, label));
}

function cellTitle(driver, lap) {
  const parts = [`${driver.name || driver.driver} · L${lap.lap}`];
  parts.push(Number.isFinite(lap.seconds) ? lapTime(lap.seconds) : "no time");
  if (lap.compound) parts.push(lap.compound);
  if (lap.deleted) parts.push("deleted");
  if (lap.pit) parts.push("pit in/out lap");
  if (lap.neutral) parts.push("SC/VSC on this lap");
  if (lap.clean) parts.push("eligible as representative");
  return parts.join(" · ");
}

/** Green at the session best, fading out towards the slowest lap shown. */
function paceColour(seconds, best, worst) {
  if (!Number.isFinite(seconds) || best === null || worst === null || worst <= best) return "";
  const t = Math.min(1, Math.max(0, (seconds - best) / (worst - best)));
  // A short, deliberately low-saturation ramp: the grid is a reading surface,
  // not a heat picture, so the colour only has to order laps at a glance.
  const alpha = 0.34 * (1 - t) + 0.03;
  return `rgba(70, 213, 200, ${alpha.toFixed(3)})`;
}

/* ========================================================================== */
/* Ideal lap — the backend's arithmetic, surfaced. Nothing is recomputed here. */
/* ========================================================================== */

function idealLapCard(ideal, navigate, energyAvailable, select, drivers) {
  const rows = ideal.drivers || [];
  const card = chartCard({
    id: "ideal-lap",
    title: "Ideal lap",
    filename: "ideal-lap",
    context: () => exportContext(),
    methodology: ideal.methodology,
    csv: () => rows.map((r) => ({
      year: ideal.year, round: ideal.round, session: ideal.session,
      driver: r.driver, best: r.fastest ?? "", ideal: r.ideal ?? "",
      // Published as the backend computes it: ideal - best, i.e. <= 0.
      potential_signed: r.potential ?? "",
      s1_lap: r.sectors[0].lap ?? "", s2_lap: r.sectors[1].lap ?? "", s3_lap: r.sectors[2].lap ?? "",
    })),
  });
  card.setMeta([`${rows.length} drivers`,
    ideal.deletedLapsExcluded ? `${ideal.deletedLapsExcluded} deleted lap(s) excluded` : "no deleted laps"]);
  // The backend returns ideal - best, which is <= 0. The table shows the time
  // available as a positive magnitude, because "0.056 s there for the taking" is what
  // the number means to a reader. The sign convention is stated, and the CSV
  // keeps the backend's signed value untouched.
  card.setNote("Potential = the time available if the three best sectors came together on one lap. "
    + "It is sector arithmetic: no ideal lap exists on the wire and none is synthesised. "
    + "Click a sector to select the lap it came from.");

  const body = el("div.ideal-wrap",
    el("table.data.compact.ideal-table",
      el("thead", el("tr",
        el("th", {}, "Driver"), el("th", {}, "Best"), el("th", {}, "Ideal"),
        el("th", {}, "Potential"), el("th", {}, "S1"), el("th", {}, "S2"), el("th", {}, "S3"))),
      el("tbody", rows.map((row) => {
        const driver = (drivers || []).find((d) => d.driver === row.driver);
        const sectorCell = (index) => {
          const sector = row.sectors[index];
          if (!Number.isInteger(sector?.lap)) return el("td", {}, DASH);
          const lapRef = canonicalLapRef({
            sessionRef: currentSessionRef(), driver: row.driver,
            selectionRule: "manual", lapNumber: sector.lap,
          });
          return el("td", {}, el("button.sector-source", {
            type: "button",
            title: `${row.driver} · L${sector.lap} \u2014 the lap this ${sector.sector} came from. `
              + "It is added to the comparison, so it can sit beside their best lap.",
            "aria-label": `Add ${lapLabel(lapRef)} to the comparison`,
            onclick: () => {
              // Selecting first keeps the page coherent if the user stays.
              const lap = driver && (driver.laps || []).find((l) => l.lap === sector.lap);
              if (driver && lap) select(driver, lap);
              /* ADDS rather than replaces. The question the ideal lap raises is
                 "where did this sector come from, and how does that lap differ
                 from his best one" — which needs both laps on screen, and used
                 to be impossible because they were the same driver. */
              addToComparison(lapRef, navigate);
            },
          }, `L${sector.lap}`));
        };
        return el("tr",
          el("th", {}, el("span.summary-series",
            el("span.bar", { style: { background: readable(row.color) } }), row.driver)),
          el("td.mono", {}, row.fastestText || DASH),
          el("td.mono", {}, row.idealText || DASH),
          el("td.mono.potential", {},
            Number.isFinite(row.potential) && row.potential !== 0
              ? `${Math.abs(row.potential).toFixed(3)} s`
              : (Number.isFinite(row.potential) ? "0.000 s" : DASH)),
          sectorCell(0), sectorCell(1), sectorCell(2));
      }))));
  card.setBody(body);
  return card.node;
}
