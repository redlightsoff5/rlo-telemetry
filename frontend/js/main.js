/* ==========================================================================
   RLO·TELEMETRY — application shell
   --------------------------------------------------------------------------
   Owns the two contexts (Sesión / Temporada), the session picker, the sticky
   context header, the contextual section navigation and the view router.
   View modules are imported on demand: opening Ritmo never downloads the
   telemetry code.
   ========================================================================== */

import { $, el, mount, clear, fillSelect, debounce } from "./dom.js";
import { api, getWithWake } from "./api.js";
import { state, SESSION_LABELS, SESSION_ES, SESSION_SHORT, currentSections, labelFor, sessionKind, readUrl, writeUrl } from "./state.js";
import { rememberComparison, recallComparison } from "./sessionMemory.js";
import { comparisonAnchoredToSession } from "./telemetryState.js";
import { errorState, emptyState, loadingState } from "./ui/states.js";
import { openPanel } from "./ui/card.js";
import { resetTheme } from "./charts/engine.js";
import { dateLabel, timeLabel } from "./format.js";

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
  championship: () => import("./views/season.js").then((m) => m.renderChampionship),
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
    setStatus("Conectando con el servidor…");
    const { seasons } = await getWithWake("/api/seasons", {
      onWait: (attempt, total) =>
        setStatus(`Despertando el servidor… (intento ${attempt}/${total}, puede tardar hasta un minuto)`),
    });
    state.seasons = seasons;
    fillSelect(nodes.seasonSel, seasons, { label: (y) => String(y) });
    const year = url.year && seasons.includes(url.year) ? url.year : seasons[0];
    nodes.seasonSel.value = year;
    state.year = year;
    setStatus(null);
    await loadSchedule(year, url);
  } catch (error) {
    mount(nodes.status, errorState(
      "No se pudo conectar con el servidor. Puede estar arrancando.",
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
    state.year = Number(nodes.seasonSel.value);
    await loadSchedule(state.year);
    if (state.context === "season") renderSection();
    writeUrl();
  });

  nodes.eventSel.addEventListener("change", () => {
    const event = state.events.find((e) => String(e.round) === nodes.eventSel.value);
    if (!event) return;
    state.event = event;
    const options = event.sessions
      .map((name) => ({ name, code: SESSION_LABELS[name] || name }))
      .filter((s) => SESSION_ES[s.code]);
    fillSelect(nodes.sessionSel, options, {
      value: (s) => s.code,
      label: (s) => SESSION_ES[s.code],
      placeholder: "Elige sesión…",
    });
    const preferred = options.find((o) => o.code === "R") || options.find((o) => o.code === "Q") || options[0];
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
 * stepping back from Telemetría to Vueltas inside one session never reloads the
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
  try {
    const { events } = await api.schedule(year);
    state.events = events;
    fillSelect(nodes.eventSel, events, {
      value: (e) => e.round,
      label: (e) => `R${e.round} · ${e.name}`,
      placeholder: "Elige Gran Premio…",
    });
    nodes.eventSel.disabled = false;
    // Default to the most recent event that has already happened.
    if (!url?.round) {
      const now = Date.now();
      const past = events.filter((e) => e.date && new Date(e.date).getTime() <= now + 3 * 864e5);
      const target = past.length ? past[past.length - 1] : events[0];
      if (target) {
        nodes.eventSel.value = String(target.round);
        nodes.eventSel.dispatchEvent(new Event("change"));
      }
    }
  } catch (error) {
    setStatus(`No se pudo cargar el calendario ${year}: ${error.message}`, "error");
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
     nothing, and it is what "Cargar" used to do every time. */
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
  disposeCharts();

  nodes.loadBtn.disabled = true;
  setStatus(null);
  renderContextHeader({ loading: true });

  /* Two steps, both true. The old third step advanced on a 2.6 s timer whether
     or not anything had happened, which is a progress bar that does not measure
     progress. */
  const steps = loadingState([
    "Cargando la sesión desde los servidores de F1",
    "Construyendo el análisis",
  ]);
  mount(nodes.view, steps);

  try {
    const overview = await api.overview(state.base);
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
        loading ? el("span", {}, "cargando…") : null)),
    el("div.actions",
      el("button.btn.btn-ghost", {
        type: "button",
        onclick: () => {
          nodes.picker.classList.toggle("hidden");
          if (!nodes.picker.classList.contains("hidden")) nodes.picker.scrollIntoView({ block: "nearest" });
        },
      }, "Cambiar sesión")));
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
    mount(nodes.view, emptyState("Sección no disponible", "Elige otra sección en la navegación."));
    return;
  }
  setViewBusy(true);
  try {
    // The module is fetched BEFORE anything is torn down, so a section the
    // browser has already downloaded swaps in one frame instead of flashing an
    // empty page first. Each view then shows its own "cargando…" step.
    const render = await loader();
    if (token !== renderToken) return;
    disposeCharts();
    const host = el("div");
    mount(nodes.view, host);
    await render(host, { navigate, trackChart });
  } catch (error) {
    if (token !== renderToken) return;
    disposeCharts();
    mount(nodes.view, errorState(error.message, () => renderSection()));
  } finally {
    if (token === renderToken) setViewBusy(false);
  }
}

/** Keep the Sesión / Temporada chips agreeing with where the app actually is. */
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
  state.context = context;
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
function showWelcome() {
  mount(nodes.view,
    el("div.section-head",
      el("div",
        el("h2", {}, "Elige una sesión"),
        el("p.lede", {}, "Selecciona temporada, Gran Premio y sesión, y pulsa Cargar. La aplicación mostrará solo los análisis que tienen sentido para ese tipo de sesión.")),
      el("div.rule")),
    el("div.snapshot-grid",
      infoCard("Ritmo", "El ritmo de cada piloto en tres marcas: la mediana, la mejor vuelta y el 50 % central de sus vueltas — no solo el mejor crono, sino lo repetible que es."),
      infoCard("Sectores y velocidad", "Matriz por sectores, vuelta ideal teórica, tabla de tiempos y distribución de velocidades por punto de medición."),
      infoCard("Telemetría", "Comparación de vueltas sincronizada por distancia, dominancia por mini-sectores y mapas de velocidad."),
    ));
}

function infoCard(title, text) {
  return el("div.snap", { style: { cursor: "default" } },
    el("div", el("h4", {}, title)),
    el("div", { style: { fontSize: "var(--fs-sm)", color: "var(--text-2)" } }, text));
}

/* ---------------- Help ---------------- */
function openHelp() {
  const body = el("div.panel-body",
    el("h4", {}, "Cómo funciona"),
    el("p", {}, "La aplicación tiene dos contextos. Sesión analiza una sesión concreta; Temporada analiza el campeonato completo. El conmutador está arriba a la izquierda."),
    el("h4", {}, "Empieza en tres pasos"),
    el("p", {}, "1 · Elige temporada, Gran Premio y sesión. 2 · Pulsa Cargar. 3 · Recorre las secciones: cada una responde a una pregunta distinta, de lo general a lo concreto."),
    el("h4", {}, "La primera carga tarda"),
    el("p", {}, "La primera vez que se abre una sesión se descargan los datos de los servidores de F1 (unos 10–30 s). Después quedan en caché y se abren al instante."),
    el("h4", {}, "Navegación contextual"),
    el("p", {}, "Las secciones cambian según el tipo de sesión: unos libres no muestran herramientas de carrera, y una carrera no muestra la proyección de ritmo desde tandas largas de libres."),
    el("h4", {}, "Método y exportación"),
    el("p", {}, "Cada gráfico con cálculos derivados tiene un botón «ⓘ Método» que explica fuente, filtrado, cálculo, supuestos y limitaciones. El botón «↓ Exportar» ofrece PNG, CSV y composiciones para redes en 16:9, 4:5 y 1:1."),
    el("h4", {}, "Datos ausentes"),
    el("p", {}, "Cuando una medición no existe se muestra «—». Nunca se sustituye por un cero."));
  openPanel("Cómo usar RLO·TELEMETRY", body);
}

init();
