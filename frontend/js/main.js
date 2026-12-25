/* ==========================================================================
   RLO·TELEMETRY — application shell
   --------------------------------------------------------------------------
   Owns the two contexts (Session / Season), the session picker, the sticky
   context header, the contextual section navigation and the view router.
   View modules are imported on demand: opening Ritmo never downloads the
   telemetry code.
   ========================================================================== */

import { $, el, mount, clear, fillSelect, debounce } from "./dom.js";
import { api, getWithWake } from "./api.js";
import { state, SESSION_LABELS, SESSION_DISPLAY, SESSION_SHORT, currentSections, labelFor, sessionKind, readUrl, writeUrl } from "./state.js";
import { rememberComparison, recallComparison } from "./sessionMemory.js";
import { comparisonAnchoredToSession } from "./telemetryState.js";
import { errorState, emptyState, loadingState } from "./ui/states.js";
import { openPanel } from "./ui/card.js";
import { resetTheme } from "./charts/engine.js";
import { dateLabel, timeLabel } from "./format.js";
import { defaultEvent, defaultSession, findSession, seasonStatus } from "./calendarModel.js";
import { calendarView, upcomingView } from "./views/calendar.js";

const nodes = {
  picker: $("#picker"),
  seasonSel: $("#sel-season"),
  eventSel: $("#sel-event"),
  sessionSel: $("#sel-session"),
  loadBtn: $("#load-btn"),
  contextHeader: $("#context-header"),
  nav: $("#section-nav"),
  status: $("#status"),
  view: $("#view"),
  switch: $("#context-switch"),
  help: $("#help-btn"),
};

/* Lazily-loaded view modules. */
const VIEWS = {
  overview: () => import("./views/overview.js").then((m) => m.renderOverview),
  laps: () => import("./views/laps.js").then((m) => m.renderLaps),
  pace: () => import("./views/pace.js").then((m) => m.renderPace),
  sectors: () => import("./views/sectors.js").then((m) => m.renderSectors),
  telemetry: () => import("./views/telemetry.js").then((m) => m.renderTelemetry),
  energy: () => import("./views/energy.js").then((m) => m.renderEnergy),
  tyres: () => import("./views/strategy.js").then((m) => m.renderTyres),
  strategy: () => import("./views/strategy.js").then((m) => m.renderStrategy),
  race: () => import("./views/race.js").then((m) => m.renderRace),
  // Season
  standings: () => import("./views/season.js").then((m) => m.renderStandings),
  calendar: () => import("./views/calendar.js").then((m) => m.renderCalendar),
  championship: () => import("./views/season.js").then((m) => m.renderChampionship),
  simulator: () => import("./views/season.js").then((m) => m.renderSimulator),
  development: () => import("./views/season.js").then((m) => m.renderDevelopment),
  h2h: () => import("./views/season.js").then((m) => m.renderH2H),
  ranking: () => import("./views/season.js").then((m) => m.renderRanking),
  season: () => import("./views/season.js").then((m) => m.renderSeasonSummary),
};

let activeCharts = [];
/* Only the newest section render may mount. Section renders are async — a
   dynamic import plus the view's own fetches — so without this a slow view
   that was already on its way could paint itself over the view the user chose
   afterwards, leaving the nav and the address bar describing something else. */
let renderToken = 0;
/* The season of the open session, kept while the season context browses others. */
let sessionYear = null;

/** Views register their charts so a context switch can dispose of them. */
export function trackChart(chart) {
  activeCharts.push(chart);
  return chart;
}

function disposeCharts() {
  activeCharts.forEach((chart) => { try { chart.destroy(); } catch { /* already gone */ } });
  activeCharts = [];
}

/* A section render in flight. The outgoing view stays on screen while it runs,
   so this thin bar is the only thing that says the click was heard. */
function setViewBusy(busy) {
  nodes.nav.classList.toggle("is-busy", !!busy);
}

/* ---------------- Status line ---------------- */
function setStatus(message, kind = "info") {
  if (!message) { clear(nodes.status); return; }
  mount(nodes.status, el(`div.notice.${kind}`, el("span.dot"), el("div", {}, message)));
}

/* ---------------- Bootstrap ---------------- */
async function init() {
  wireControls();
  const url = readUrl();
  state.telemetryComparison = url.telemetryComparison;
  state.energyLapRef = url.energyLapRef;
  state.telemetryTab = url.telemetryTab;

  try {
    setStatus("Connecting to the server…");
    const { seasons, default: newest } = await getWithWake("/api/seasons", {
      onWait: (attempt, total) =>
        setStatus(`Waking the server… (attempt ${attempt}/${total}, this can take up to a minute)`),
    });
    state.seasons = seasons;
    fillSelect(nodes.seasonSel, seasons, { label: (y) => String(y) });
    const year = url.year && seasons.includes(url.year) ? url.year : (newest || seasons[0]);
    nodes.seasonSel.value = year;
    state.year = year;
    setStatus(null);
    await loadSchedule(year, url);
  } catch (error) {
    mount(nodes.status, errorState(
      "Could not connect to the server. It may still be starting up.",
      () => init()));
    return;
  }

  if (url.context === "season") {
    setContext("season", url.section);
  } else if (url.round && url.session) {
    nodes.eventSel.value = String(url.round);
    nodes.eventSel.dispatchEvent(new Event("change"));
    nodes.sessionSel.value = url.session;
    await loadSession(url.section);
  } else {
    showWelcome();
  }
}

function wireControls() {
  nodes.seasonSel.addEventListener("change", async () => {
    const year = Number(nodes.seasonSel.value);
    const browsing = state.context === "session" && state.loaded;
    /* With a session on screen the picker is only being browsed: the session
       stays what it is until another one is actually opened. */
    if (!browsing) state.year = year;
    await loadSchedule(year);
    if (Number(nodes.seasonSel.value) !== year || browsing) return;
    if (state.context === "season") {
      if (!currentSections().includes(state.section)) state.section = currentSections()[0];
      buildNav();
      renderSection();
    } else {
      state.section = null;
      nodes.contextHeader.classList.add("hidden");
      showWelcome();
    }
    writeUrl();
  });

  nodes.eventSel.addEventListener("change", () => {
    const event = state.events.find((e) => String(e.round) === nodes.eventSel.value);
    if (!event) return;
    state.event = event;
    const options = event.sessions
      .map((name) => ({ name, code: SESSION_LABELS[name] || name }))
      .filter((s) => SESSION_DISPLAY[s.code]);
    fillSelect(nodes.sessionSel, options, {
      value: (s) => s.code,
      label: (s) => SESSION_DISPLAY[s.code],
      placeholder: "Choose a session…",
    });
    const best = defaultSession(event)?.code;
    const preferred = options.find((o) => o.code === best) || options[0];
    if (preferred) nodes.sessionSel.value = preferred.code;
    nodes.sessionSel.disabled = false;
    nodes.loadBtn.disabled = false;
  });

  /* Choosing a session IS the request to open it. The button stays for the
     keyboard path and for re-opening the same session after a failure. */
  nodes.sessionSel.addEventListener("change", () => {
    if (nodes.sessionSel.value) loadSession();
  });
  nodes.loadBtn.addEventListener("click", () => loadSession());

  /* Back and Forward move between places in the app rather than leaving it.
     Nothing is re-fetched that the caches already hold, so a Back into a
     session that is still loaded is a re-render, not a reload. */
  window.addEventListener("popstate", () => { restoreFromUrl(); });

  nodes.switch.addEventListener("click", (event) => {
    const button = event.target.closest("button[data-context]");
    if (button) setContext(button.dataset.context);
  });

  nodes.help.addEventListener("click", openHelp);

  window.addEventListener("resize", debounce(() => {
    resetTheme();
    // The nav is a scrolling strip on narrow screens, so a rotation or a resize
    // can leave the section you are in off the edge of it.
    keepActiveNavVisible();
  }, 300));
}

/**
 * Put the app where the address bar says it is, after Back or Forward.
 *
 * Deliberately incremental: only the part that actually differs is rebuilt, so
 * stepping back from Telemetry to Laps inside one session never reloads the
 * session, and stepping back to a different session reuses everything both
 * caches already hold.
 */
async function restoreFromUrl() {
  const url = readUrl();
  state.telemetryComparison = url.telemetryComparison;
  state.energyLapRef = url.energyLapRef;
  state.telemetryTab = url.telemetryTab;

  if (url.context === "season") {
    if (url.year && url.year !== state.year) {
      nodes.seasonSel.value = url.year;
      state.year = url.year;
      await loadSchedule(url.year, url);
    }
    if (state.context !== "season" || url.section !== state.section) {
      setContext("season", url.section, { push: false });
    }
    return;
  }
  if (!url.round || !url.session) return;
  /* Coming back from the season context: the chips have to follow, or the app
     is in the session context while the toggle still says Temporada. */
  if (state.context !== "session") {
    state.context = "session";
    markContext();
    nodes.nav.classList.add("with-context");
    // The season context hid the header and re-opened the picker; put the
    // session chrome back rather than leaving half of each on screen.
    if (state.loaded) { renderContextHeader(); buildNav(); }
  }
  const sameSession = state.loaded && state.context === "session"
    && state.year === url.year && state.round === url.round && state.session === url.session;
  if (sameSession) {
    if (url.section && url.section !== state.section) await navigate(url.section, { push: false });
    return;
  }
  if (url.year && url.year !== Number(nodes.seasonSel.value)) {
    nodes.seasonSel.value = url.year;
    state.year = url.year;
    await loadSchedule(url.year, url);
  }
  nodes.eventSel.value = String(url.round);
  nodes.eventSel.dispatchEvent(new Event("change"));
  nodes.sessionSel.value = url.session;
  await loadSession(url.section, { push: false });
}

async function loadSchedule(year, url) {
  nodes.eventSel.disabled = true;
  nodes.sessionSel.disabled = true;
  nodes.loadBtn.disabled = true;
  if (!state.loaded) mount(nodes.view, loadingState([`Loading the ${year} calendar`]));
  try {
    const { events } = await api.schedule(year);
    // A slower answer for a season the user has already moved on from.
    if (Number(nodes.seasonSel.value) !== Number(year)) return;
    state.events = events;
    state.eventsYear = Number(year);
    state.seasonStatus = seasonStatus(events);
    fillSelect(nodes.eventSel, events, {
      value: (e) => e.round,
      label: (e) => `R${e.round} · ${e.name}`,
      placeholder: "Choose a Grand Prix…",
    });
    nodes.eventSel.disabled = false;
    // Default to the most recent event that has already happened.
    if (!url?.round) {
      const target = defaultEvent(events);
      if (target) {
        nodes.eventSel.value = String(target.round);
        nodes.eventSel.dispatchEvent(new Event("change"));
      }
    }
  } catch (error) {
    setStatus(`Could not load the ${year} calendar: ${error.message}`, "error");
  }
}

/* ---------------- Session loading ---------------- */
/** The session the picker is currently pointing at. */
function pickedSession() {
  return {
    year: Number(nodes.seasonSel.value),
    round: Number(nodes.eventSel.value),
    code: nodes.sessionSel.value,
  };
}

/** Which section to land on: the one asked for, else the one already open. */
function sectionToOpen(preferredSection) {
  const sections = currentSections();
  return [preferredSection, state.section].find((item) => sections.includes(item)) || sections[0];
}

async function loadSession(preferredSection, { push = true } = {}) {
  const { year, round, code } = pickedSession();
  if (!round || !code) return;

  /* Re-selecting the session already on screen is not a load. Tearing the page
     down to rebuild the identical thing is the single most expensive way to do
     nothing, and it is what "Load" used to do every time. */
  if (state.loaded && state.context === "session"
      && state.year === year && state.round === round && state.session === code) {
    nodes.picker.classList.add("hidden");
    const target = sectionToOpen(preferredSection);
    if (target !== state.section) await navigate(target, { push });
    return;
  }

  /* Leaving a session parks its lap selection instead of destroying it, so
     Q -> R -> Q comes back to the laps that were being compared. */
  rememberComparison(state, state.telemetryComparison);
  if (!comparisonAnchoredToSession(state.telemetryComparison, { year, round, session: code })) {
    state.telemetryComparison = recallComparison(year, round, code);
  }

  state.year = year;
  state.round = round;
  state.session = code;
  state.kind = sessionKind(code);
  state.base = `year=${year}&round=${round}&session=${code}`;
  state.event = state.events.find((e) => e.round === round) || state.event;
  state.context = "session";
  state.loaded = false;
  state.meta = null;
  renderToken++;          // a section still on its way belongs to the old session
  markContext();
  disposeCharts();

  const planned = findSession(state.event, code);
  if (planned?.status === "upcoming") {
    setStatus(null);
    nodes.nav.classList.add("hidden");
    state.section = preferredSection || state.section;
    renderContextHeader();
    mount(nodes.view, upcomingView(state.event, planned, {
      year, open: openFromCalendar, openPrevious: openSession,
    }));
    writeUrl({ push });
    return;
  }

  nodes.loadBtn.disabled = true;
  setStatus(null);
  renderContextHeader({ loading: true });

  /* Two steps, both true. The old third step advanced on a 2.6 s timer whether
     or not anything had happened, which is a progress bar that does not measure
     progress. */
  const steps = loadingState([
    "Loading the session data",
    "Building the analysis",
  ]);
  mount(nodes.view, steps);

  try {
    const base = state.base;
    const overview = await api.overview(base);
    if (state.base !== base) return;      // another session was opened meanwhile
    state.meta = overview;
    state.loaded = true;
    steps.setStep(1);
    renderContextHeader();
    buildNav();
    /* Start the session's energy calibration now, not when the Energy tab is
       clicked. It costs about 29 s, it does not depend on which lap is
       eventually selected, and the server coalesces: whoever opens the tab
       attaches to this run instead of starting a second one.

       Triggered HERE rather than from the Overview because a deep link opens
       whichever section the URL names — arriving straight at Telemetry or
       Ritmo must warm it too. Nothing awaits it. */
    warmEnergy();
    await navigate(sectionToOpen(preferredSection), { push });
  } catch (error) {
    state.loaded = false;
    nodes.nav.classList.add("hidden");
    renderContextHeader();
    mount(nodes.view, errorState(error.message, () => loadSession(preferredSection)));
  } finally {
    nodes.loadBtn.disabled = false;
  }
}

/** Open a session by its coordinates, moving the picker along with it. */
async function openSession({ year, round, code }) {
  if (Number(nodes.seasonSel.value) !== year || state.eventsYear !== year) {
    nodes.seasonSel.value = String(year);
    await loadSchedule(year, { round });
  }
  nodes.eventSel.value = String(round);
  nodes.eventSel.dispatchEvent(new Event("change"));
  nodes.sessionSel.value = code;
  await loadSession();
  window.scrollTo({ top: 0 });
}

const openFromCalendar = ({ event, code }) =>
  openSession({ year: state.eventsYear, round: event.round, code });

/* ---------------- Context header ---------------- */
function renderContextHeader({ loading = false } = {}) {
  const meta = state.meta;
  const event = state.event;
  const name = meta?.event || event?.name;
  if (!name) { nodes.contextHeader.classList.add("hidden"); return; }

  const place = [meta?.location || event?.location, meta?.country || event?.country]
    .filter(Boolean).join(", ");
  const when = meta?.date ? [dateLabel(meta.date), timeLabel(meta.date)].filter(Boolean).join(" · ") : null;

  mount(nodes.contextHeader,
    el("div.rail"),
    el("div.title",
      el("strong", {}, `${state.year} · ${name.replace(/ Grand Prix$/, "").toUpperCase()}`),
      el("div.sub",
        el("span.session-tag", { class: meta?.provisional ? "session-tag live-tag" : "session-tag" },
          SESSION_SHORT[state.session] || state.session),
        place ? el("span", {}, place) : null,
        when ? el("span", {}, when) : null,
        meta?.dataSource ? el("span", { title: "Where this session's laps and telemetry were downloaded from" }, `Data: ${meta.dataSource}`) : null,
        loading ? el("span", {}, "loading…") : null)),
    el("div.actions",
      el("button.btn.btn-ghost", {
        type: "button",
        onclick: () => {
          nodes.picker.classList.toggle("hidden");
          if (!nodes.picker.classList.contains("hidden")) nodes.picker.scrollIntoView({ block: "nearest" });
        },
      }, "Change session")));
  nodes.contextHeader.classList.remove("hidden");
  nodes.picker.classList.add("hidden");
  nodes.nav.classList.add("with-context");
}

/* ---------------- Navigation ---------------- */
function buildNav() {
  const sections = currentSections();
  if (!sections.length) { nodes.nav.classList.add("hidden"); return; }
  mount(nodes.nav, sections.map((section) => el("button", {
    type: "button",
    role: "tab",
    "aria-selected": String(section === state.section),
    dataset: { section },
    onclick: () => navigate(section),
  }, labelFor(section))));
  nodes.nav.classList.remove("hidden");
  keepActiveNavVisible();
}

function keepActiveNavVisible() {
  /* Deferred, then measured — buildNav calls this immediately after mounting the
     buttons, when the strip has not been laid out and both widths still read 0,
     so the old version's guard fired before there was anything to measure and
     the section you were in stayed off the edge of the scroller.

     A timeout rather than requestAnimationFrame: a tab that is not compositing
     never runs animation frames, and the nav still has to be pointing at the
     right section when that tab is brought back to the front. */
  setTimeout(() => {
    const active = nodes.nav.querySelector('[aria-selected="true"]');
    if (!active || nodes.nav.scrollWidth <= nodes.nav.clientWidth) return;
    /* Set the strip's own scroll rather than calling scrollIntoView, which also
       scrolls every scrollable ancestor — including the page — to satisfy one
       horizontal request. */
    const centred = active.offsetLeft - (nodes.nav.clientWidth - active.offsetWidth) / 2;
    nodes.nav.scrollLeft = Math.max(0, Math.round(centred));
  }, 0);
}

function markNav() {
  for (const button of nodes.nav.children) {
    button.setAttribute("aria-selected", String(button.dataset.section === state.section));
  }
  keepActiveNavVisible();
}

/**
 * Open a section.
 * @param {string} section
 * @param {object} options
 *   push  "auto" (default) adds a history entry only when the section really
 *         changes; true always adds one — a session load is a new place even
 *         when it keeps the section open; false never does, which is what a
 *         Back/Forward restore needs so it does not re-push what it just left.
 */
export async function navigate(section, { push = "auto" } = {}) {
  const changed = state.section !== section;
  state.section = section;
  markNav();
  writeUrl({ push: push === "auto" ? changed : push });
  await renderSection();
  window.scrollTo({ top: 0, behavior: "instant" in window ? "instant" : "auto" });
  // Again once the view is really on screen: the strip is laid out for certain
  // by now, which it is not at the moment the nav is first marked.
  keepActiveNavVisible();
}

async function renderSection() {
  const token = ++renderToken;
  const section = state.section;
  const loader = VIEWS[section];
  if (!loader) {
    disposeCharts();
    mount(nodes.view, emptyState("Section not available", "Pick another section in the navigation."));
    return;
  }
  setViewBusy(true);
  try {
    // The module is fetched BEFORE anything is torn down, so a section the
    // browser has already downloaded swaps in one frame instead of flashing an
    // empty page first. Each view then shows its own "loading…" step.
    const render = await loader();
    if (token !== renderToken) return;
    disposeCharts();
    const host = el("div");
    mount(nodes.view, host);
    await render(host, { navigate, trackChart, open: openFromCalendar });
  } catch (error) {
    if (token !== renderToken) return;
    disposeCharts();
    mount(nodes.view, errorState(error.message, () => renderSection()));
  } finally {
    if (token === renderToken) setViewBusy(false);
  }
}

/** Keep the Session / Season chips agreeing with where the app actually is. */
/* Fire-and-forget. Only for seasons the energy model actually covers, so a
   2024 session does not ask the server to prepare something it will refuse. */
function warmEnergy() {
  if (!currentSections().includes("energy")) return;
  api.energyPrepare(state.base).catch(() => { /* the tab asks for itself */ });
}

function markContext() {
  for (const button of nodes.switch.children) {
    button.setAttribute("aria-selected", String(button.dataset.context === state.context));
  }
}

function setContext(context, preferredSection, { push = true } = {}) {
  if (context === "season" && state.context === "session" && state.loaded) sessionYear = state.year;
  state.context = context;
  if (context === "session" && state.loaded && sessionYear && sessionYear !== state.year) {
    // The season context may have been browsing another year.
    state.year = sessionYear;
    nodes.seasonSel.value = String(sessionYear);
    loadSchedule(sessionYear, { round: state.round }).then(() => {
      nodes.eventSel.value = String(state.round);
      nodes.eventSel.dispatchEvent(new Event("change"));
      nodes.sessionSel.value = state.session;
    });
  } else if (context === "season") {
    state.year = Number(nodes.seasonSel.value) || state.year;
  }
  markContext();
  disposeCharts();
  if (context === "season") {
    nodes.contextHeader.classList.add("hidden");
    nodes.picker.classList.remove("hidden");
    nodes.nav.classList.remove("with-context");
    state.section = preferredSection && currentSections().includes(preferredSection)
      ? preferredSection : currentSections()[0];
    buildNav();
    renderSection();
  } else {
    nodes.nav.classList.add("with-context");
    if (state.loaded) {
      renderContextHeader();
      state.section = currentSections()[0];
      buildNav();
      renderSection();
    } else {
      nodes.picker.classList.remove("hidden");
      nodes.nav.classList.add("hidden");
      showWelcome();
    }
  }
  writeUrl({ push });
}

/* ---------------- Welcome ---------------- */
/** Nothing open yet: the season itself is the menu. */
function showWelcome() {
  mount(nodes.view, calendarView(state.events, { year: state.eventsYear || state.year, open: openFromCalendar }));
}

/* ---------------- Help ---------------- */
function openHelp() {
  const body = el("div.panel-body",
    el("h4", {}, "How it works"),
    el("p", {}, "The app has two contexts. Session analyses one specific session; Season analyses the whole championship. The switch is at the top left."),
    el("h4", {}, "Start in three steps"),
    el("p", {}, "1 · Pick a season. 2 · Press any session in its calendar, or use the menus above. 3 · Work through the sections: each answers a different question, from the general to the specific."),
    el("h4", {}, "The first load takes a while"),
    el("p", {}, "The first time a session is opened, the data is downloaded from F1's timing service or, when that refuses, from OpenF1 (about 10–60 s). The header says which one answered. After that it is cached and opens instantly."),
    el("h4", {}, "Contextual navigation"),
    el("p", {}, "The sections change with the kind of session: a practice session shows no race tools, and a race shows no pace projection from practice long runs."),
    el("h4", {}, "Method and export"),
    el("p", {}, "Every chart with derived calculations has an “ⓘ Method” button explaining source, filtering, calculation, assumptions and limitations. The “↓ Export” button offers PNG, CSV and social compositions in 16:9, 4:5 and 1:1."),
    el("h4", {}, "Missing data"),
    el("p", {}, "When a measurement does not exist it shows “—”. It is never replaced by a zero."));
  openPanel("How to use RLO·TELEMETRY", body);
}

init();
