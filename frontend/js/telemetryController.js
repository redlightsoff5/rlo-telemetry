/* Telemetry selection and request orchestration.
 *
 * Current-session interaction stays on the fast GET path.  The moment a
 * different SessionRef is present, one canonical POST supplies the exact same
 * workspace through telemetryModel's adapter.
 */

import { el, mount, clear } from "./dom.js";
import { api } from "./api.js";
import {
  state, writeUrl, exportContext, SESSION_LABELS, SESSION_DISPLAY,
} from "./state.js";
import { chartCard } from "./ui/card.js";
import { searchableMulti, groupByTeam } from "./ui/controls.js";
import { emptyState } from "./ui/states.js";
import { driverCardImage, MAX_DRIVER_CARDS } from "./export/driverCards.js";
import {
  adaptLapAnalysis, analysisRequest, selectionIsCrossSession,
} from "./analysisModel.js";
import { quickComparisons } from "./telemetryStory.js";
import { drivingBlock } from "./views/driving.js";
import { dynamicsBlock } from "./views/dynamics.js";
import { telemetryWorkspace } from "./telemetryWorkspace.js";
import {
  adaptCrossSessionPayload, adaptSameSessionDominance, adaptSameSessionLift,
  adaptSameSessionPayload, analysisSubject, comparisonRequest, createRequestGate,
  formatSeriesLabel, lapForRule, lapRefFor, resolvedSeriesId,
  selectionUsesComparisonService, sessionKey, sourceKey,
} from "./telemetryModel.js";
import {
  canonicalEventKey, canonicalSessionCode, MAX_TELEMETRY_SERIES,
} from "./telemetryState.js";
import {
  DASH, lapTime, isNum, readable, compoundColor, compoundLabel, compoundShort,
} from "./format.js";

const LAP_MODES = [
  { value: "fastest", label: "Fastest lap" },
  { value: "representative", label: "Best representative" },
  { value: "manual", label: "Manual" },
];

function eventKeyForCurrent() {
  return canonicalEventKey(state.event?.location || state.meta?.location || state.event?.name || state.meta?.event);
}

function currentSessionRef() {
  return {
    year: state.year,
    eventKey: eventKeyForCurrent(),
    round: state.round,
    session: canonicalSessionCode(state.session),
  };
}

function labelForSource(source, lap = null) {
  return formatSeriesLabel({
    driver: source.driver,
    year: source.sessionRef.year,
    session: source.sessionRef.session,
    lap: lap?.lap,
  }, { currentYear: state.year, currentSession: state.session, includeLap: !!lap });
}

function sessionBase(ref) {
  return `year=${ref.year}&round=${ref.round}&session=${ref.session}`;
}

export async function buildTelemetryController({
  catalogue, trackChart, lapExplorerCard, sync, onRankRange,
}) {
  sync.listeners.clear();
  sync.index = null;

  const currentRef = currentSessionRef();
  const currentSessionKey = sessionKey(currentRef);
  const root = el("div.telemetry-view");

  // One driver with a usable lap is enough to analyse a session.
  if (!(catalogue.drivers || []).length) {
    root.append(emptyState("Telemetry not available", "This session has no laps with usable telemetry."));
    return root;
  }

  /* What the backend actually resolved for each source, keyed by source key.
     The client can predict "fastest" from the lap catalogue, but the server
     resolves it through FastF1's pick_fastest, which prefers an ACCURATE lap
     and so can legitimately land on a different lap than the raw quickest.
     Displaying the prediction would promise a lap the analysis never used, and
     would build series IDs that no longer match the ones focus/hide hold. */
  const resolvedLaps = new Map();
  const sources = new Map();
  const currentKeys = new Map();
  for (const driver of catalogue.drivers) {
    const lapRef = lapRefFor({ sessionRef: currentRef, driver: driver.driver }, "fastest");
    const key = sourceKey(lapRef);
    currentKeys.set(driver.driver, key);
    sources.set(key, {
      key, origin: "current", sessionRef: currentRef,
      driver: driver.driver, driverData: driver, catalogue,
    });
  }

  /* Opens on the two quickest: a lap on its own shows what a car did, and it
     takes a second one to show whether that was any good. A link or a parked
     selection still decides for itself, one lap included. */
  const opening = quickComparisons(catalogue.drivers)[0]?.drivers || [catalogue.drivers[0].driver];
  const sel = {
    referenceKey: currentKeys.get(opening[0]),
    compareKeys: opening.slice(1).map((driver) => currentKeys.get(driver)),
    lapMode: new Map(),
    manualLap: new Map(),
    focus: new Set(),
    hidden: new Set(),
  };
  for (const key of sources.keys()) sel.lapMode.set(key, "fastest");

  await restoreState();

  const selectorSlot = el("div");
  const requestStatus = el("div.telemetry-request-status", { role: "status", "aria-live": "polite" });
  const workspaceSlot = el("div");
  const explorerSlot = el("div");
  const tabPane = el("div");
  const comparePane = el("div", requestStatus, workspaceSlot, explorerSlot);
  /* Which analytical tab is open. It survives leaving the section and coming
     back, and it survives a reload, because it is part of where the user is —
     the same reason the selected laps are. It is also what "Abrir en
     Braking/Corners/Dynamics" sets before navigating here. */
  const requestedTab = state.telemetryTab;
  let activeTab = ["compare", "driving", "dynamics"].includes(requestedTab)
    ? requestedTab : "compare";
  state.telemetryTab = activeTab;
  const tabs = [
    { id: "compare", label: "Comparison" },
    { id: "driving", label: "Driving & energy" },
    { id: "dynamics", label: "Dynamics" },
  ];
  const tabsNav = el("div.subtabs", { role: "tablist" }, tabs.map((tab) => el("button", {
    type: "button", role: "tab", dataset: { tab: tab.id },
    "aria-selected": String(tab.id === activeTab),
    onclick: () => selectTab(tab.id),
  }, tab.label)));
  /* What is being analysed, in one line. Derived from the canonical selection
     and the lap each LapRef resolved to — never a control, so it adds no way
     to change anything and no second place to look for the current subject. */
  const subjectLine = el("div.analysis-subject", { role: "status", "aria-live": "polite" });
  function updateSubject() {
    const text = analysisSubject(
      resolvedSelections().map((item) => ({ lapRef: item.lapRef, lap: item.lap?.lap })),
      // The circuit, not the Grand Prix: "Silverstone" is what the corner
      // numbers and the distance axis are about, and it is shorter.
      { event: state.meta?.location || state.event?.location || state.meta?.event || "" });
    subjectLine.textContent = text || "";
    subjectLine.classList.toggle("hidden", !text);
  }
  /* The pane the restored tab implies, applied before the first paint. Only
     selectTab used to set this, so arriving straight on an analytical tab —
     from "Abrir en Frenada", or from a reload — showed the comparison workspace
     underneath it as well. */
  comparePane.classList.toggle("hidden", activeTab !== "compare");
  root.append(
    el("div.telemetry-head",
      el("div.telemetry-title",
        el("h2", {
          title: "One synchronised workspace: laps, channels and circuit all share the same point of the lap.",
        }, "Telemetry"),
        subjectLine),
      tabsNav),
    selectorSlot, comparePane, tabPane);

  const explorer = lapExplorerCard(catalogue, {
    // A driver can now hold several laps at once, so "is this driver on
    // screen?" is a question about any of their series, not about one slot.
    isSelected: (abbr) => keysForDriver(abbr).some((key) => activeKeys().includes(key)),
    referenceOf: () => sources.get(sel.referenceKey)?.driver,
    lapOf: (abbr) => {
      const active = keysForDriver(abbr).filter((key) => activeKeys().includes(key));
      return selectedLap(active[0] || currentKeys.get(abbr))?.lap;
    },
    assign: (abbr, lapNumber, { asReference = false } = {}) => {
      /* Picking a lap out of the grid ADDS that lap. It used to overwrite the
         driver's single slot, which is what made choosing ALO's lap 5 and then
         ALO's lap 8 leave one series instead of two. */
      const source = sources.get(currentKeys.get(abbr));
      if (!source) return;
      const lapRef = lapRefFor(source, "manual", lapNumber);
      const key = sourceKey(lapRef);
      if (!sources.has(key)) {
        sources.set(key, { ...source, key, origin: source.origin });
        sel.lapMode.set(key, "manual");
        sel.manualLap.set(key, lapNumber);
      }
      addKey(key, { asReference });
    },
  });
  mount(explorerSlot, explorer.node);

  const selector = selectorCard();
  mount(selectorSlot, selector.node);

  let lastCompare = null;
  let lastRequestWasHistorical = false;
  const gate = createRequestGate();
  let debounce = null;
  let delayedStatus = null;

  function rebuild({ immediate = false } = {}) {
    pruneVisibility();
    persistState();
    updateSubject();
    selector.render();
    explorer.refreshSelection();
    clearTimeout(debounce);
    debounce = setTimeout(refresh, immediate ? 0 : 300);
  }

  async function refresh() {
    const selection = resolvedSelections();
    if (!selection.length) {
      mount(workspaceSlot, el("section.card", el("div.card-body",
        emptyState("Pick a lap", "Select a driver and a lap to analyse it."))));
      return;
    }
    const unresolved = selection.find((item) => !item.lap);
    if (unresolved) {
      mount(workspaceSlot, el("section.card", el("div.card-body",
        emptyState("Invalid lap", `${labelForSource(unresolved.source)} has no valid lap for the selected rule.`))));
      return;
    }

    const refs = selection.map((item) => item.lapRef);
    const historical = selectionUsesComparisonService(refs, currentRef);
    const token = gate.begin();
    lastRequestWasHistorical = historical;
    setBusy(true);
    showRequestStatus(selection, historical, !lastCompare);
    try {
      let next;
      if (historical) {
        const body = comparisonRequest(refs[0], refs.slice(1));
        const payload = await api.telemetryComparison(body);
        if (!gate.isCurrent(token)) return;
        next = adaptCrossSessionPayload(payload, { currentYear: state.year, currentSession: state.session });
      } else {
        const spec = selection.map((item) => `${item.source.driver}:${item.lap.lap}`).join(",");
        const compare = await api.lapCompare(state.base, spec);
        if (!gate.isCurrent(token)) return;
        // Dominance compares laps against each other, so with one lap there is
        // no question to ask and the request is not made at all.
        const dominanceRaw = selection.length > 1
          ? await api.dominance(state.base, spec).catch(() => null)
          : null;
        if (!gate.isCurrent(token)) return;
        const liftRaw = await api.liftCoast(state.base, spec).catch(() => null);
        if (!gate.isCurrent(token)) return;
        const data = adaptSameSessionPayload(compare, {
          sessionRef: currentRef,
          event: state.meta?.event || state.event?.name || "",
          selections: selection,
          currentYear: state.year,
        });
        next = {
          data,
          dominance: adaptSameSessionDominance(dominanceRaw, data),
          lift: adaptSameSessionLift(liftRaw, data),
        };
      }
      if (!gate.isCurrent(token)) return;
      recordResolvedLaps(next.data);
      // A "fastest" rule only has a lap number once the server has resolved it.
      updateSubject();
      selector.setExcluded(next.data.excluded || []);
      lastCompare = next.data;
      clearRequestStatus();
      sync.listeners.clear();
      mount(workspaceSlot, telemetryWorkspace(next.data, next.dominance, next.lift, sel, trackChart, { sync, onRankRange }));
      renderTab();
    } catch (error) {
      if (!gate.isCurrent(token)) return;
      clearRequestStatus();
      mount(workspaceSlot, el("section.card", el("div.card-body",
        emptyState("Not available", error.message))));
    } finally {
      if (gate.isCurrent(token)) setBusy(false);
    }
  }

  function showRequestStatus(selection, historical, empty) {
    clearTimeout(delayedStatus);
    const paint = () => {
      const sessions = [...new Set(selection.map((item) => `${item.source.sessionRef.year} ${item.source.sessionRef.session}`))];
      const message = historical
        ? `Loading historical telemetry · ${sessions.join(" / ")}`
        : `Loading telemetry · ${selection.length} laps`;
      mount(requestStatus, el("div.request-banner", el("span.spinner", { "aria-hidden": "true" }), message));
      if (empty) mount(workspaceSlot, el("section.card", el("div.card-body", el("div.skeleton", { style: { height: "460px" } }))));
    };
    if (historical && !empty) delayedStatus = setTimeout(paint, 180); else paint();
  }

  function clearRequestStatus() {
    clearTimeout(delayedStatus);
    clear(requestStatus);
  }

  function setBusy(busy) {
    selector.setBusy(busy && lastRequestWasHistorical);
  }

  function selectTab(id) {
    activeTab = id;
    // Refines where the user is rather than moving them, so it replaces the
    // history entry instead of adding one.
    state.telemetryTab = id;
    writeUrl();
    for (const button of tabsNav.children) {
      button.setAttribute("aria-selected", String(button.dataset.tab === id));
    }
    comparePane.classList.toggle("hidden", id !== "compare");
    renderTab();
  }

  /* The analytical tabs are fed from the SAME canonical selection as the
     workspace, and now from the same SERVICE whatever season the laps are from.

     They used to branch: a cross-season selection went to LapAnalysisService,
     a same-session one to /braking plus /liftcoast. That branch cost two
     requests instead of one and, more to the point, it could only ever offer
     what those two legacy endpoints happened to return — so the corner windows
     existed for three Alonso seasons and not for one lap of the session on
     screen. The compare pane below keeps its own same-session fast path
     untouched; this is the analytical half only. */
  const analysisGate = createRequestGate();

  async function renderTab() {
    if (activeTab === "compare") { clear(tabPane); return; }
    if (!lastCompare) {
      mount(tabPane, el("section.card", el("div.card-body", el("div.skeleton", { style: { height: "280px" } }))));
      return;
    }
    const selection = resolvedSelections().filter((item) => item.lapRef && item.lap);
    if (!selection.length) { clear(tabPane); return; }

    const refs = selection.map((item) => item.lapRef);
    const cross = selectionIsCrossSession(refs, currentRef);
    const token = analysisGate.begin();
    mount(tabPane, el("section.card", el("div.card-body",
      el("div.skeleton", { style: { height: "280px" } }))));

    let model;
    try {
      const payload = await api.lapAnalysis(analysisRequest(refs[0], refs.slice(1)));
      if (!analysisGate.isCurrent(token)) return;
      model = adaptLapAnalysis(payload, { currentYear: state.year, currentSession: state.session });
    } catch (error) {
      if (!analysisGate.isCurrent(token)) return;
      mount(tabPane, el("section.card", el("div.card-body",
        emptyState("Analysis not available", error.message))));
      return;
    }
    if (!analysisGate.isCurrent(token)) return;

    const warning = cross && model.compatibility?.status === "warning"
      ? el("div.compatibility-note.caution",
        el("strong", {}, "Normalised comparison"),
        el("span", {}, "The layout differs between seasons; the geometry shown is the "
          + "reference series’."))
      : null;
    if (activeTab === "driving") {
      mount(tabPane, warning, drivingBlock({ trackChart, compare: lastCompare, analysis: model }));
    } else {
      mount(tabPane, warning, dynamicsBlock({
        trackChart, compare: lastCompare, analysis: model, sync,
        // Picking a corner points the shared telemetry range at it; this is how
        // the user gets to see that, without the table doing the navigating.
        onShowTelemetry: () => selectTab("compare"),
      }));
    }
  }

  /** Every source currently standing for this driver, in selection order. */
  function keysForDriver(abbr) {
    return [...sources.entries()]
      .filter(([, source]) => source.driver === abbr && source.origin === "current")
      .map(([key]) => key);
  }

  function activeKeys() {
    return [sel.referenceKey, ...sel.compareKeys.filter((key) => key !== sel.referenceKey)]
      .filter((key, index, list) => sources.has(key) && list.indexOf(key) === index)
      .slice(0, MAX_TELEMETRY_SERIES);
  }

  function selectedLap(key) {
    const source = sources.get(key);
    if (!source) return null;
    const rule = sel.lapMode.get(key) || "fastest";
    // A manual lap is already explicit, so nothing can override it.
    if (rule !== "manual") {
      const resolved = resolvedLaps.get(key);
      const hit = resolved != null && (source.driverData.laps || []).find((lap) => lap.lap === resolved);
      if (hit) return hit;
    }
    return lapForRule(source.driverData, rule, sel.manualLap.get(key));
  }

  /** Map each rendered series back to its source so the selector tells the truth. */
  function recordResolvedLaps(data) {
    for (const series of data.drivers || []) {
      const ref = series.source?.sessionRef;
      const rule = series.selectionRule || "fastest";
      // A manual lap is already the lap that was asked for; only a rule the
      // server resolves can come back as a different lap than the client
      // predicted. (session, driver, rule) is unique for those.
      if (!ref || rule === "manual" || !Number.isInteger(Number(series.lap))) continue;
      try {
        resolvedLaps.set(
          sourceKey({ sessionRef: ref, driver: series.driver, selectionRule: rule }),
          Number(series.lap));
      } catch { /* a series we cannot key is simply not corrected */ }
    }
  }

  function resolvedSelections() {
    return activeKeys().map((key) => {
      const source = sources.get(key);
      const rule = sel.lapMode.get(key) || "fastest";
      const lap = selectedLap(key);
      let lapRef = null;
      try { lapRef = lapRefFor(source, rule, rule === "manual" ? sel.manualLap.get(key) : null); } catch { /* surfaced below */ }
      return {
        key, source, driver: source.driverData, rule, lap,
        lapRef,
        seriesId: lapRef && lap ? resolvedSeriesId(lapRef, lap.lap) : null,
      };
    });
  }

  /**
   * Move a source to a new LapRef.
   *
   * The source key IS the LapRef, so choosing a different lap is not an edit to
   * a source — it is a different source. Everything held against the old key
   * moves with it, and the selection keeps its place in the order so the
   * reference does not jump when a lap is changed.
   *
   * Returns false when the destination already exists: two selections of the
   * exact same lap are one selection, and silently merging them would drop a
   * row the user is looking at.
   */
  function rekeySource(oldKey, nextRef) {
    const nextKey = sourceKey(nextRef);
    if (nextKey === oldKey) return true;
    if (sources.has(nextKey) && activeKeys().includes(nextKey)) return false;
    const source = sources.get(oldKey);
    if (!source) return false;
    sources.set(nextKey, { ...source, key: nextKey });
    sel.lapMode.set(nextKey, nextRef.selectionRule);
    if (nextRef.selectionRule === "manual") sel.manualLap.set(nextKey, nextRef.lapNumber);
    else sel.manualLap.delete(nextKey);
    if (sel.referenceKey === oldKey) sel.referenceKey = nextKey;
    sel.compareKeys = sel.compareKeys.map((key) => (key === oldKey ? nextKey : key));
    // The driver's default slot keeps pointing at whatever is selected for it,
    // so the lap explorer and the driver picker stay in step.
    for (const [abbr, key] of currentKeys) if (key === oldKey) currentKeys.set(abbr, nextKey);
    if (oldKey !== nextKey) {
      sources.delete(oldKey);
      sel.lapMode.delete(oldKey);
      sel.manualLap.delete(oldKey);
      resolvedLaps.delete(oldKey);
    }
    return true;
  }

  /** The LapRef a source currently stands for. */
  function refOf(key) {
    const source = sources.get(key);
    if (!source) return null;
    const rule = sel.lapMode.get(key) || "fastest";
    return lapRefFor(source, rule, rule === "manual" ? sel.manualLap.get(key) : null);
  }

  /** The key of a driver's quickest lap, making the source again if picking a
   *  different lap replaced it. */
  function fastestKey(abbr) {
    const driverData = catalogue.drivers.find((driver) => driver.driver === abbr);
    if (!driverData) return null;
    const source = { origin: "current", sessionRef: currentRef, driver: abbr, driverData, catalogue };
    const key = sourceKey(lapRefFor(source, "fastest"));
    if (!sources.has(key)) {
      sources.set(key, { ...source, key });
      sel.lapMode.set(key, "fastest");
    }
    currentKeys.set(abbr, key);
    return key;
  }

  function applyQuick(names) {
    const keys = names.map(fastestKey).filter(Boolean);
    if (!keys.length) return;
    [sel.referenceKey, ...sel.compareKeys] = keys;
    sel.focus.clear();
    sel.hidden.clear();
    rebuild({ immediate: true });
  }

  function addKey(key, { asReference = false } = {}) {
    if (!sources.has(key)) return;
    if (asReference) setReference(key);
    else if (key !== sel.referenceKey && !sel.compareKeys.includes(key)) {
      if (activeKeys().length >= MAX_TELEMETRY_SERIES) return;
      sel.compareKeys.push(key);
    }
    rebuild();
  }

  function removeKey(key) {
    if (key === sel.referenceKey) return;
    sel.compareKeys = sel.compareKeys.filter((item) => item !== key);
    const source = sources.get(key);
    // The driver's own slot in the picker survives; an extra lap of theirs, or
    // a historical one, was created by being selected and goes with it.
    const isDefaultSlot = source && currentKeys.get(source.driver) === key;
    if (source && !isDefaultSlot) {
      sources.delete(key);
      sel.lapMode.delete(key);
      sel.manualLap.delete(key);
      resolvedLaps.delete(key);
    }
    rebuild();
  }

  function setReference(key) {
    if (!sources.has(key) || !activeKeys().includes(key)) return;
    const old = sel.referenceKey;
    sel.referenceKey = key;
    sel.compareKeys = [old, ...sel.compareKeys].filter((item, index, list) => item !== key && list.indexOf(item) === index);
    rebuild({ immediate: true });
  }

  function pruneVisibility() {
    const ids = new Set(resolvedSelections().map((item) => item.seriesId).filter(Boolean));
    sel.focus = new Set([...sel.focus].filter((id) => ids.has(id)));
    sel.hidden = new Set([...sel.hidden].filter((id) => ids.has(id)));
  }

  function persistState() {
    const resolved = resolvedSelections();
    if (!resolved.length || resolved.some((item) => !item.lapRef)) return;
    state.telemetryComparison = comparisonRequest(resolved[0].lapRef, resolved.slice(1).map((item) => item.lapRef));
    writeUrl();
  }

  async function restoreState() {
    const saved = state.telemetryComparison;
    if (!saved) return;
    const refs = [saved.reference, ...(saved.comparisons || [])];
    const restored = [];
    const catalogues = new Map([[currentSessionKey, catalogue]]);
    for (const lapRef of refs) {
      const key = sessionKey(lapRef.sessionRef);
      let sourceCatalogue = catalogues.get(key);
      if (!sourceCatalogue) {
        if (!lapRef.sessionRef.round) continue;
        sourceCatalogue = await api.lapsCatalogue(sessionBase(lapRef.sessionRef));
        catalogues.set(key, sourceCatalogue);
      }
      const driverData = sourceCatalogue.drivers?.find((driver) => driver.driver === lapRef.driver);
      if (!driverData) continue;
      const id = sourceKey(lapRef);
      if (!sources.has(id)) sources.set(id, {
        key: id, origin: key === currentSessionKey ? "current" : "historical",
        sessionRef: lapRef.sessionRef, driver: lapRef.driver, driverData, catalogue: sourceCatalogue,
      });
      sel.lapMode.set(id, lapRef.selectionRule);
      if (lapRef.selectionRule === "manual") sel.manualLap.set(id, lapRef.lapNumber);
      restored.push(id);
    }
    if (restored.length) {
      sel.referenceKey = restored[0];
      sel.compareKeys = restored.slice(1);
    }
  }

  function selectorCard() {
    const picks = el("div.lap-picks");
    const historyHost = el("div.historical-host");
    let excluded = [];
    let busy = false;
    // A one-shot line for a refusal the user just caused, cleared once shown.
    let notice = null;

    const quick = el("div.quick-compare", { role: "group", "aria-label": "Ready-made comparisons" });
    // Picker values are the quickest-lap keys, which outlive any single source.
    const driverOfKey = new Map([...currentKeys].map(([driver, key]) => [key, driver]));
    const groups = groupByTeam(catalogue.drivers).map((group) => ({
      ...group,
      items: group.items.map((item) => ({ ...item, value: currentKeys.get(item.value) })),
    }));
    const comparePicker = searchableMulti({
      label: "Drivers",
      groups,
      selected: sel.compareKeys.filter((key) => sources.get(key)?.origin === "current"),
      addLabel: "Add driver",
      onChange: (keys) => {
        const historical = sel.compareKeys.filter((key) => sources.get(key)?.origin === "historical");
        const current = keys
          .map((key) => (sources.has(key) ? key : fastestKey(driverOfKey.get(key))))
          .filter((key) => key && key !== sel.referenceKey);
        sel.compareKeys = [...current, ...historical];
        rebuild();
      },
    });
    const historyButton = el("button.token-add.history-add", {
      type: "button", onclick: () => toggleHistoryForm(),
    }, "+ Lap from another season");
    const card = chartCard({
      id: "telemetry-selection",
      title: "Laps compared",
      filename: "telemetry-selection",
      context: () => exportContext(),
      methodology: {
        source: "Lap catalogues from the selected sessions plus FastF1 telemetry.",
        filtering: "The fastest, representative and manual rules are preserved. An invalid manual lap is never silently replaced.",
        calculation: "The reference is explicit. Historical seasons are sent together to the canonical comparison service.",
        assumptions: "A historical event stays tied to the current workspace’s circuit. Changing \u201cReference\u201d recalculates delta and dominance without reordering the series by pace.",
        limitations: "A first historical load can take a while while the uncached sessions are prepared.",
      },
      csv: () => resolvedSelections().map((item, index) => ({
        series_id: item.seriesId || "", year: item.source.sessionRef.year,
        event: item.source.sessionRef.eventKey, session: item.source.sessionRef.session,
        driver: item.source.driver, lap: item.lap?.lap ?? "", selection_rule: item.rule,
        role: index === 0 ? "reference" : "comparison",
      })),
    });
    /* Measured, and left alone. Folding the picks into the control row to get
       one compact region took the selection from 169px to 237px: a pick is not
       a chip, it carries a rule selector, a manual lap selector and a remove
       button, so a row of them wraps rather than sitting beside the reference.
       The framing around these rows is what got lighter instead. */
    card.setControls([quick, comparePicker, historyButton]);
    card.setBody(picks, historyHost);
    card.setSocialLayout((format, frame) => {
      const list = resolvedSelections();
      if (format === "16:9" || !list.length || list.length > MAX_DRIVER_CARDS) return null;
      return driverCardImage({
        ...frame,
        drivers: list.map((item, index) => ({
          driver: labelForSource(item.source), team: item.driver.team, color: item.driver.color,
          role: index === 0 ? "Reference" : "Comparison", lap: item.lap?.lap,
          lapTime: lapTime(item.lap?.seconds), compound: item.lap?.compound ? compoundLabel(item.lap.compound) : null,
          rule: LAP_MODES.find((mode) => mode.value === item.rule)?.label,
        })),
      });
    });

    function render() {
      const selections = resolvedSelections();
      const chosen = selections.every((item) => item.rule === "fastest" && item.source.origin === "current")
        ? selections.map((item) => item.source.driver).join() : null;
      mount(quick, quickComparisons(catalogue.drivers, sources.get(sel.referenceKey)?.driver)
        .map((option) => el("button.chip", {
          type: "button", "aria-pressed": String(option.drivers.join() === chosen),
          title: option.drivers.join(" v "),
          onclick: () => applyQuick(option.drivers),
        }, option.label)));
      comparePicker.setSelected(sel.compareKeys.filter((key) => sources.get(key)?.origin === "current"));
      card.setMeta([`${selections.length} of ${MAX_TELEMETRY_SERIES}`]);
      card.setNote(notice || (excluded.length
        ? `${excluded.length} lap(s) with no usable telemetry. The reference keeps the zero of the delta.`
        : null));
      notice = null;
      mount(picks, selections.map((item, index) => lapPick(item, index === 0)));
      historyButton.disabled = busy || selections.length >= MAX_TELEMETRY_SERIES;
    }

    function lapPick(item, isReference) {
      const mode = item.rule;
      const source = item.source;
      const select = el("select", {
        "aria-label": `Lap rule for ${labelForSource(source)}`,
        onchange: (event) => {
          const next = event.target.value;
          const lap = next === "manual"
            ? (sel.manualLap.get(item.key) ?? lapForRule(source.driverData, "fastest")?.lap)
            : null;
          let nextRef = null;
          try { nextRef = lapRefFor(source, next, lap); } catch { nextRef = null; }
          if (!nextRef || !rekeySource(item.key, nextRef)) {
            event.target.value = item.rule;
            selector.setNote("That exact lap is already in the comparison.");
            return;
          }
          rebuild();
        },
      }, LAP_MODES.map((rule) => el("option", { value: rule.value, selected: rule.value === mode }, rule.label)));
      const manual = mode === "manual" ? el("select", {
        "aria-label": `Manual lap for ${labelForSource(source)}`,
        onchange: (event) => {
          const lap = Number(event.target.value);
          let nextRef = null;
          try { nextRef = lapRefFor(source, "manual", lap); } catch { nextRef = null; }
          if (!nextRef || !rekeySource(item.key, nextRef)) {
            event.target.value = item.lap?.lap ?? "";
            selector.setNote("That exact lap is already in the comparison.");
            return;
          }
          rebuild();
        },
      }, source.driverData.laps.filter((lap) => isNum(lap.seconds)).map((lap) => el("option", {
        value: lap.lap, selected: lap.lap === item.lap?.lap,
      }, `L${lap.lap} · ${lapTime(lap.seconds)}${lap.compound ? ` · ${compoundShort(lap.compound)}` : ""}${lap.clean ? "" : " · excluded"}`))) : null;
      return el("div.lap-pick.series-pick", { class: isReference ? "is-reference" : "", dataset: { series: item.seriesId || item.key } },
        el("span.bar", { style: { background: readable(source.driverData.color) } }),
        // With two laps of one driver on screen, "ALO · 2026" names both. The
        // lap is part of the identity here, so it is part of the label.
        el("span.who", {}, labelForSource(source, item.lap)),
        isReference ? el("span.ref-tag", {}, "Reference") : el("button.tool-btn.make-ref", {
          type: "button", onclick: () => setReference(item.key), title: "Measure the others against this lap",
        }, "Make reference"),
        select, manual,
        el("span.lap-value", {}, item.lap ? lapTime(item.lap.seconds) : "no valid lap"),
        // Every comparison can be removed, not just historical ones. Now that
        // comparison is optional rather than the price of entry, getting back
        // to a single lap has to be one click from the lap that added it.
        isReference ? null : el("button.token-x", {
          type: "button", "aria-label": `Remove ${labelForSource(source)}`, onclick: () => removeKey(item.key),
        }, "×"));
    }

    async function toggleHistoryForm() {
      if (historyHost.firstChild) { clear(historyHost); return; }
      const form = historicalForm({ onAdded: (source, rule, manualLap) => {
        sources.set(source.key, source);
        sel.lapMode.set(source.key, rule);
        if (rule === "manual") sel.manualLap.set(source.key, manualLap);
        if (!sel.compareKeys.includes(source.key)) sel.compareKeys.push(source.key);
        clear(historyHost);
        rebuild({ immediate: true });
      } });
      mount(historyHost, form);
    }

    return {
      node: card.node,
      render,
      setExcluded(value) { excluded = value || []; render(); },
      setBusy(value) { busy = value; render(); },
      setNote(value) { notice = value; render(); },
    };
  }

  function historicalForm({ onAdded }) {
    const years = [...new Set([...(state.seasons || []), state.year])]
      .map(Number).filter(Number.isFinite).sort((a, b) => b - a);
    const season = el("select", { "aria-label": "Historical season" }, years.map((year) => el("option", {
      value: year, selected: year === state.year - 1,
    }, String(year))));
    const session = el("select", { "aria-label": "Historical session", disabled: true });
    const driver = el("select", { "aria-label": "Historical driver", disabled: true });
    const rule = el("select", { "aria-label": "Historical lap rule", disabled: true },
      LAP_MODES.map((mode) => el("option", { value: mode.value }, mode.label)));
    const manual = el("select", { "aria-label": "Historical manual lap", class: "hidden" });
    const status = el("span.history-status", { role: "status" });
    const add = el("button.btn.btn-primary", { type: "button", disabled: true }, "Add to the comparison");
    let prepared = null;
    let token = 0;

    const field = (label, control) => el("label.history-field", el("span.micro", {}, label), control);
    const form = el("div.historical-form",
      el("div.historical-form-head",
        el("div", el("strong", {}, "A lap from another season"),
          el("span", {}, `Same Grand Prix: ${state.meta?.event || state.event?.name || currentRef.eventKey}`)),
        el("button.token-x", { type: "button", "aria-label": "Close", onclick: () => clear(form.parentElement) }, "×")),
      el("div.history-fields",
        field("Season", season), field("Session", session), field("Driver", driver),
        field("Lap", rule), field("Number", manual)),
      el("div.history-actions", status, add));

    season.addEventListener("change", prepareSeason);
    session.addEventListener("change", prepareCatalogue);
    driver.addEventListener("change", renderManual);
    rule.addEventListener("change", () => {
      manual.classList.toggle("hidden", rule.value !== "manual");
      renderManual();
    });
    add.addEventListener("click", () => {
      if (!prepared) return;
      const driverData = prepared.catalogue.drivers.find((item) => item.driver === driver.value);
      if (!driverData) return;
      const lapRef = lapRefFor({ sessionRef: prepared.sessionRef, driver: driver.value }, rule.value,
        rule.value === "manual" ? Number(manual.value) : null);
      const key = sourceKey(lapRef);
      if (sources.has(key) && activeKeys().includes(key)) {
        status.textContent = "That session and driver are already in the comparison.";
        return;
      }
      onAdded({
        key, origin: "historical", sessionRef: prepared.sessionRef,
        driver: driver.value, driverData, catalogue: prepared.catalogue,
      }, rule.value, rule.value === "manual" ? Number(manual.value) : null);
    });

    prepareSeason();
    return form;

    async function prepareSeason() {
      const own = ++token;
      prepared = null;
      add.disabled = true;
      session.disabled = true;
      driver.disabled = true;
      rule.disabled = true;
      status.textContent = `Preparing the ${season.value} calendar\u2026`;
      try {
        const schedule = await api.schedule(Number(season.value));
        if (own !== token) return;
        const event = schedule.events.find((item) => canonicalEventKey(item.location || item.name) === currentRef.eventKey);
        if (!event) throw new Error("The current event does not exist in that season.");
        const options = event.sessions.map((name) => ({ name, code: SESSION_LABELS[name] || name }))
          .filter((item) => SESSION_DISPLAY[item.code]);
        mount(session, options.map((item) => el("option", {
          value: item.code,
          selected: item.code === state.session || (state.session === "Q" && item.code === "Q"),
        }, SESSION_DISPLAY[item.code] || item.name)));
        session.disabled = false;
        session.dataset.round = event.round;
        await prepareCatalogue();
      } catch (error) {
        if (own === token) status.textContent = error.message;
      }
    }

    async function prepareCatalogue() {
      const own = ++token;
      prepared = null;
      add.disabled = true;
      driver.disabled = true;
      rule.disabled = true;
      status.textContent = `Loading laps · ${season.value} ${session.value}\u2026`;
      try {
        const ref = {
          year: Number(season.value), eventKey: currentRef.eventKey,
          round: Number(session.dataset.round), session: session.value,
        };
        const sourceCatalogue = await api.lapsCatalogue(sessionBase(ref));
        if (own !== token) return;
        mount(driver, sourceCatalogue.drivers.map((item) => el("option", { value: item.driver },
          `${item.driver}${item.name ? ` · ${item.name}` : ""}`)));
        prepared = { sessionRef: ref, catalogue: sourceCatalogue };
        driver.disabled = false;
        rule.disabled = false;
        add.disabled = false;
        status.textContent = `${sourceCatalogue.drivers.length} drivers available`;
        renderManual();
      } catch (error) {
        if (own === token) status.textContent = error.message;
      }
    }

    function renderManual() {
      if (!prepared || rule.value !== "manual") return;
      const data = prepared.catalogue.drivers.find((item) => item.driver === driver.value);
      mount(manual, (data?.laps || []).filter((lap) => isNum(lap.seconds)).map((lap) => el("option", {
        value: lap.lap,
      }, `L${lap.lap} · ${lapTime(lap.seconds)}${lap.compound ? ` · ${compoundShort(lap.compound)}` : ""}${lap.clean ? "" : " · excluded"}`)));
    }
  }

  rebuild({ immediate: true });
  return root;
}
