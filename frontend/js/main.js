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

/** Views register their charts so a context switch can dispose of them. */
export function trackChart(chart) {
  activeCharts.push(chart);
  return chart;
}

function disposeCharts() {
  activeCharts.forEach((chart) => { try { chart.destroy(); } catch { /* already gone */ } });
  activeCharts = [];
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

  nodes.loadBtn.addEventListener("click", () => loadSession());

  nodes.switch.addEventListener("click", (event) => {
    const button = event.target.closest("button[data-context]");
    if (button) setContext(button.dataset.context);
  });

  nodes.help.addEventListener("click", openHelp);

  window.addEventListener("resize", debounce(() => resetTheme(), 300));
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
async function loadSession(preferredSection) {
  const year = Number(nodes.seasonSel.value);
  const round = Number(nodes.eventSel.value);
  const code = nodes.sessionSel.value;
  if (!round || !code) return;
  if (!comparisonAnchoredToSession(state.telemetryComparison, { year, round, session: code })) {
    state.telemetryComparison = null;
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

  const steps = loadingState([
    "Descargando el timing de la sesión",
    "Procesando vueltas y sectores",
    "Construyendo el análisis",
  ]);
  mount(nodes.view, steps);
  const advance = setInterval(() => {
    const next = (steps._i = (steps._i ?? 0) + 1);
    steps.setStep(Math.min(next, 2));
  }, 2600);

  try {
    const overview = await api.overview(state.base);
    state.meta = overview;
    state.loaded = true;
    clearInterval(advance);
    renderContextHeader();
    buildNav();
    const sections = currentSections();
    const section = sections.includes(preferredSection) ? preferredSection : sections[0];
    await navigate(section);
  } catch (error) {
    clearInterval(advance);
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
  const active = nodes.nav.querySelector('[aria-selected="true"]');
  if (!active || nodes.nav.scrollWidth <= nodes.nav.clientWidth) return;
  requestAnimationFrame(() => active.scrollIntoView({
    block: "nearest",
    inline: "center",
  }));
}

function markNav() {
  for (const button of nodes.nav.children) {
    button.setAttribute("aria-selected", String(button.dataset.section === state.section));
  }
  keepActiveNavVisible();
}

export async function navigate(section) {
  state.section = section;
  markNav();
  writeUrl();
  await renderSection();
  window.scrollTo({ top: 0, behavior: "instant" in window ? "instant" : "auto" });
}

async function renderSection() {
  disposeCharts();
  const section = state.section;
  const loader = VIEWS[section];
  if (!loader) {
    mount(nodes.view, emptyState("Sección no disponible", "Elige otra sección en la navegación."));
    return;
  }
  mount(nodes.view, el("div"));
  try {
    const render = await loader();
    await render(nodes.view, { navigate, trackChart });
  } catch (error) {
    mount(nodes.view, errorState(error.message, () => renderSection()));
  }
}

function setContext(context, preferredSection) {
  state.context = context;
  for (const button of nodes.switch.children) {
    button.setAttribute("aria-selected", String(button.dataset.context === context));
  }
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
  writeUrl();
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
