/* ==========================================================================
   TRAZA DE CARRERA
   --------------------------------------------------------------------------
   How the race actually went, lap by lap: the gap to whoever was leading, the
   order, and the events that moved both. One chart, one selector, small event
   toggles — and every point on it is an exact lap you can open in Telemetría.

   Everything here is lap-domain. The timing feed says a lap was run under a
   safety car; it does not say for which metres of it. So a flag is drawn as a
   band of WHOLE LAPS and a retirement as a mark on the last lap recorded, never
   as a position inside one. That is the same rule the telemetry race context
   already follows, for the same reason.
   ========================================================================== */

import { el, mount } from "../dom.js";
import { state, exportContext } from "../state.js";
import { emptyState } from "../ui/states.js";
import { chartCard } from "../ui/card.js";
import { segmented } from "../ui/controls.js";
import { createChart } from "../charts/engine.js";
import { linesSpec } from "../charts/lines.js";
import { canonicalLapRef } from "../telemetryState.js";
import { openInControl, lapLabel } from "../ui/openIn.js";
import { tipHtml } from "./pace.js";
import { DASH, lapTime, isNum, readable, compoundLabel } from "../format.js";

/* How many cars the chart opens with. Twenty lines is a texture; the rest of
   the field is one click away in the selector. */
const DEFAULT_DRIVERS = 6;

export function raceTraceCard(trace, { navigate, energyAvailable } = {}) {
  const root = el("div");
  if (!trace?.available || !(trace.drivers || []).length) {
    mount(root, el("section.card", el("div.card-body",
      emptyState("Sin traza de carrera",
        trace?.reason || "Esta sesión no publicó tiempos acumulados utilizables."))));
    return root;
  }

  const byId = new Map(trace.drivers.map((item) => [item.id, item]));
  const ui = {
    mode: "gap",
    referenceId: null,                 // null == the leader of each lap
    selected: new Set(trace.drivers.slice(0, DEFAULT_DRIVERS).map((item) => item.id)),
    events: new Set(["pit", "sc", "vsc", "red"]),
    picked: null,                      // {seriesId, lap} frozen by a click
  };
  /* The lap under the pointer right now. Declared with the rest of the state
     because the first render reads it before any pointer has moved. */
  let hover = null;

  const detail = el("div.race-lap-detail");
  const legendSlot = el("div");
  const box = el("div.chart");

  const card = chartCard({
    id: "race-trace",
    title: "Traza de carrera",
    filename: "traza-carrera",
    context: () => exportContext(),
    methodology: trace.methodology,
    csv: () => selected().flatMap((item) => item.laps.map((row) => ({
      serie_id: item.id,
      temporada: trace.year,
      evento: trace.event || "",
      sesion: trace.session,
      piloto: item.driver,
      equipo: item.team || "",
      vuelta: row.lap,
      posicion: row.position ?? "",
      tiempo_acumulado_s: row.elapsed ?? "",
      tiempo_vuelta_s: row.lapSeconds ?? "",
      gap_lider_s: row.gapToLeader ?? "",
      gap_referencia_s: gapToReference(item, row) ?? "",
      vueltas_de_retraso: row.lapsDown ?? "",
      stint: row.stint ?? "",
      compuesto: row.compound || "",
      vida_neumatico_vueltas: row.tyreLife ?? "",
      pit_in: row.pitIn,
      pit_out: row.pitOut,
      estado_pista: row.trackStatus || "",
      sc: row.sc, vsc: row.vsc, bandera_roja: row.red,
      abandono: item.retiredOnLap === row.lap,
    }))),
  });

  const chart = createChart(box, spec());
  card.setChart(chart, spec);
  card.setBody(box, legendSlot, detail);
  mount(legendSlot, legend());
  buildControls();
  /* Pressing a point pins it. Registered here rather than after the return
     below, where it is a statement in unreachable code and the whole
     click-to-select interaction silently does not exist. */
  box.addEventListener("pointerup", () => {
    if (!hover) return;
    ui.picked = { seriesId: hover.item.id, lap: hover.row.lap };
    chart.update(spec());
    renderDetail();
  });
  renderDetail();
  mount(root, card.node);
  return root;

  /* ---------------- selection ---------------- */
  function selected() {
    return trace.drivers.filter((item) => ui.selected.has(item.id));
  }

  function reference() {
    return ui.referenceId ? byId.get(ui.referenceId) : null;
  }

  /**
   * Gap on this lap against the chosen reference.
   *
   * Against the leader it is already computed by the service from the session
   * clock. Against a driver it is the difference of the two cumulative times at
   * the SAME lap — and it is only defined when that driver actually ran the lap,
   * because a reference that has retired has no time to be behind.
   */
  function gapToReference(item, row) {
    const ref = reference();
    if (!ref) return row.gapToLeader;
    if (ref.id === item.id) return 0;
    const mine = row.elapsed;
    const theirs = ref.laps.find((other) => other.lap === row.lap)?.elapsed;
    if (!isNum(mine) || !isNum(theirs)) return null;
    return Number((mine - theirs).toFixed(3));
  }

  /* ---------------- chart ---------------- */
  function spec() {
    const list = selected();
    const gapMode = ui.mode === "gap";
    const series = list.map((item) => ({
      id: item.id,
      label: item.driver,
      color: item.color,
      styleIndex: item.styleIndex,
      highlight: ui.picked ? item.id === ui.picked.seriesId : false,
      points: item.laps
        .map((row) => ({
          x: row.lap,
          y: gapMode ? gapToReference(item, row) : row.position,
          payload: { item, row },
        }))
        .filter((point) => isNum(point.y)),
      markers: ui.events.has("pit")
        ? item.laps.filter((row) => row.pitIn || row.pitOut).map((row) => ({
          x: row.lap,
          y: gapMode ? gapToReference(item, row) : row.position,
          shape: "square",
          color: readable(item.color),
        })).filter((marker) => isNum(marker.y))
        : [],
    }));

    card.setMeta([
      gapMode ? (reference() ? `Gap a ${reference().driver}` : "Gap al líder") : "Posición",
      `${list.length} de ${trace.drivers.length} pilotos`,
      `${trace.totalLaps} vueltas`,
    ]);
    card.setNote(noteText());

    return linesSpec({
      series,
      pointHits: true,
      invertY: !gapMode,
      xLabel: "Vuelta",
      yLabel: gapMode ? "Diferencia (s)" : "Posición",
      yFormat: gapMode ? (v) => `${v > 0 ? "+" : ""}${v.toFixed(0)}` : (v) => String(Math.round(v)),
      yTicks: gapMode ? undefined : positionTicks(list),
      zeroLine: gapMode,
      labelEnds: true,
      bands: bands(),
      tooltip: (hit) => (hit?.point ? lapTip(hit.point.payload) : null),
      onActive: (hit) => {
        if (hit?.point) hover = hit.point.payload;
        else hover = null;
        renderDetail();
      },
    });
  }

  /** Whole-lap bands. Never a position inside a lap: the feed does not say. */
  function bands() {
    const out = [];
    const add = (laps, type) => {
      let run = null;
      for (const lap of laps) {
        if (run && lap === run.to + 1) run.to = lap;
        else { run = { from: lap, to: lap, type }; out.push(run); }
      }
    };
    if (ui.events.has("red")) add(trace.events.redFlag || [], "red");
    if (ui.events.has("sc")) add(trace.events.safetyCar || [], "sc");
    if (ui.events.has("vsc")) add(trace.events.virtualSafetyCar || [], "vsc");
    return out;
  }

  function positionTicks(list) {
    const values = list.flatMap((item) => item.laps.map((row) => row.position)).filter(isNum);
    if (!values.length) return undefined;
    const top = Math.min(...values);
    const bottom = Math.max(...values);
    const out = [];
    for (let p = top; p <= bottom; p += 1) out.push(p);
    return out.length <= 12 ? out : undefined;
  }

  function legend() {
    return el("div.legend", selected().map((item) => el("span.item",
      el("span.swatch.round", { style: { background: readable(item.color) } }),
      item.driver)));
  }

  function noteText() {
    const bits = [];
    if (ui.mode === "gap") {
      bits.push(reference()
        ? `Diferencia de tiempo acumulado contra ${reference().driver} en la misma vuelta.`
        : "Diferencia de tiempo acumulado contra el líder de cada vuelta.");
    } else {
      bits.push("Posición publicada por el timing. P1 arriba.");
    }
    const flags = [];
    if (ui.events.has("sc") && trace.events.safetyCar?.length) flags.push("SC");
    if (ui.events.has("vsc") && trace.events.virtualSafetyCar?.length) flags.push("VSC");
    if (ui.events.has("red") && trace.events.redFlag?.length) flags.push("bandera roja");
    if (flags.length) {
      bits.push(`Las bandas marcan vueltas COMPLETAS bajo ${flags.join(" / ")}: `
        + "el timing dice que la vuelta se corrió así, no en qué metros.");
    }
    if (trace.events.segments?.length) {
      bits.push("El tiempo acumulado no se re-basa tras una bandera roja: el reloj corre con "
        + "los coches parados.");
    }
    return bits.join(" ");
  }

  /* ---------------- controls ---------------- */
  function buildControls() {
    const modeControl = segmented({
      label: "Vista",
      options: [{ value: "gap", label: "Gap" }, { value: "position", label: "Posición" }],
      value: ui.mode,
      onChange: (value) => { ui.mode = value; refresh(); },
    });
    const referenceSelect = el("select", {
      "aria-label": "Referencia de la traza",
      onchange: (event) => { ui.referenceId = event.target.value || null; refresh(); },
    },
    el("option", { value: "" }, "Líder"),
    trace.drivers.map((item) => el("option", {
      value: item.id, selected: item.id === ui.referenceId,
    }, `${item.driver}${item.team ? ` · ${item.team}` : ""}`)));
    const referenceControl = el("div.control-group",
      el("span.micro", {}, "Referencia"), referenceSelect);

    const eventControl = el("div.control-group",
      el("span.micro", {}, "Eventos"),
      el("div.event-toggles", [
        ["pit", "PIT"], ["sc", "SC"], ["vsc", "VSC"], ["red", "ROJA"],
      ].map(([key, label]) => el("button.tool-btn.event-toggle", {
        type: "button",
        "aria-pressed": String(ui.events.has(key)),
        onclick: (event) => {
          if (ui.events.has(key)) ui.events.delete(key); else ui.events.add(key);
          event.currentTarget.setAttribute("aria-pressed", String(ui.events.has(key)));
          refresh();
        },
      }, label))));

    card.setControls([modeControl, referenceControl, eventControl, driverPicker()]);
  }

  /** Compact: a row of abbreviations, pressed when shown. */
  function driverPicker() {
    return el("div.control-group",
      el("span.micro", {}, "Pilotos"),
      el("div.driver-toggles", trace.drivers.map((item) => el("button.tool-btn.driver-toggle", {
        type: "button",
        "aria-pressed": String(ui.selected.has(item.id)),
        title: `${item.name}${item.finishPosition ? ` · P${item.finishPosition}` : ""}`,
        style: { borderColor: ui.selected.has(item.id) ? readable(item.color) : "" },
        onclick: (event) => {
          if (ui.selected.has(item.id)) ui.selected.delete(item.id);
          else ui.selected.add(item.id);
          event.currentTarget.setAttribute("aria-pressed", String(ui.selected.has(item.id)));
          if (ui.picked && !ui.selected.has(ui.picked.seriesId)) ui.picked = null;
          refresh();
        },
      }, item.driver))));
  }

  /* Only the parts that changed. Re-mounting the card body would tear the
     canvas out of the layout its ResizeObserver is watching. */
  function refresh() {
    chart.update(spec());
    mount(legendSlot, legend());
    renderDetail();
  }

  function renderDetail() {
    const shown = hover || (ui.picked
      ? pointFor(ui.picked.seriesId, ui.picked.lap)
      : null);
    if (!shown) {
      mount(detail, el("span.micro", {},
        "Pasa por encima de una vuelta para verla; pulsa para fijarla y abrirla en otra herramienta."));
      return;
    }
    const { item, row } = shown;
    const frozen = ui.picked && ui.picked.seriesId === item.id && ui.picked.lap === row.lap;
    const ref = canonicalLapRef({
      sessionRef: {
        year: trace.year, eventKey: trace.eventKey,
        round: trace.round, session: trace.session,
      },
      driver: item.driver,
      selectionRule: "manual",
      lapNumber: row.lap,
    });
    mount(detail,
      el("div.race-lap-head",
        el("span.bar", { style: { background: readable(item.color) } }),
        el("strong", {}, `${item.driver} · V${row.lap}`),
        ...factChips(item, row)),
      frozen
        ? openInControl(ref, {
          navigate,
          currentSession: {
            year: state.year,
            eventKey: state.meta?.location || state.event?.name || "",
            round: state.round,
            session: state.session,
          },
          energyAvailable,
          compact: true,
        })
        : el("span.micro", {}, `Pulsa para fijar ${lapLabel(ref)}`));
  }

  function pointFor(seriesId, lap) {
    const item = byId.get(seriesId);
    const row = item?.laps.find((entry) => entry.lap === lap);
    return item && row ? { item, row } : null;
  }

  /** Only the facts that exist for this lap. Nothing is filled in. */
  function factChips(item, row) {
    const chips = [];
    if (isNum(row.position)) chips.push(chip(`P${row.position}`));
    const gap = gapToReference(item, row);
    if (isNum(gap) && gap !== 0) {
      chips.push(chip(`${gap > 0 ? "+" : ""}${gap.toFixed(3)} s ${reference() ? reference().driver : "líder"}`));
    } else if (gap === 0) {
      chips.push(chip(reference() ? "referencia" : "líder"));
    }
    if (isNum(row.lapsDown) && row.lapsDown > 0) {
      chips.push(chip(`${row.lapsDown} ${row.lapsDown === 1 ? "vuelta" : "vueltas"} abajo`, "warn"));
    }
    if (isNum(row.lapSeconds)) chips.push(chip(lapTime(row.lapSeconds)));
    if (row.compound) {
      chips.push(chip(`${compoundLabel(row.compound)}${isNum(row.tyreLife) ? ` · ${row.tyreLife} v` : ""}`));
    }
    if (isNum(row.stint)) chips.push(chip(`Stint ${row.stint}`));
    if (row.pitIn) chips.push(chip("PIT IN", "pit"));
    if (row.pitOut) chips.push(chip("PIT OUT", "pit"));
    if (row.red) chips.push(chip("BANDERA ROJA", "warn"));
    else if (row.sc) chips.push(chip("SC", "warn"));
    else if (row.vsc) chips.push(chip("VSC", "warn"));
    else if (row.yellow) chips.push(chip("AMARILLA", "warn"));
    if (item.retiredOnLap === row.lap) {
      chips.push(chip(`ABANDONO${item.status ? ` · ${item.status}` : ""}`, "warn"));
    }
    return chips;
  }

  function chip(text, kind = "") {
    return el("span.race-chip", { class: kind }, text);
  }

  function lapTip({ item, row }) {
    const rows = [];
    if (isNum(row.position)) rows.push(["Posición", `P${row.position}`]);
    const gap = gapToReference(item, row);
    if (isNum(gap)) {
      rows.push([reference() ? `Gap a ${reference().driver}` : "Gap al líder",
        `${gap > 0 ? "+" : ""}${gap.toFixed(3)} s`]);
    }
    if (isNum(row.lapsDown) && row.lapsDown > 0) rows.push(["Vueltas abajo", String(row.lapsDown)]);
    if (isNum(row.lapSeconds)) rows.push(["Vuelta", lapTime(row.lapSeconds)]);
    if (row.compound) {
      rows.push(["Neumático",
        `${compoundLabel(row.compound)}${isNum(row.tyreLife) ? ` · ${row.tyreLife} vueltas` : ""}`]);
    }
    if (isNum(row.stint)) rows.push(["Stint", String(row.stint)]);
    const flags = [row.pitIn && "PIT IN", row.pitOut && "PIT OUT",
      row.red && "BANDERA ROJA", row.sc && "SC", row.vsc && "VSC"].filter(Boolean);
    if (flags.length) rows.push(["Estado", flags.join(" · ")]);
    if (item.retiredOnLap === row.lap) rows.push(["Fin", item.status || "Abandono"]);
    return tipHtml(`${item.driver} · V${row.lap}`, item.color, rows.length ? rows : [["Vuelta", DASH]]);
  }
}
