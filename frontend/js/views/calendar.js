/* ==========================================================================
   CALENDAR
   --------------------------------------------------------------------------
   The season as a list you can open things from, and the page a session shows
   before it has been run. Every time is in the reader's own time zone.
   ========================================================================== */

import { el, mount } from "../dom.js";
import { api } from "../api.js";
import { state, SESSION_DISPLAY, SESSION_SHORT } from "../state.js";
import { emptyState } from "../ui/states.js";
import { energyRulesCard } from "./energyRules.js";
import {
  countdown, eventSessions, eventStatus, nextSession, sameCircuit, seasonStatus,
} from "../calendarModel.js";

const DAY = { weekday: "short", day: "numeric", month: "short" };
const CLOCK = { hour: "2-digit", minute: "2-digit" };
const day = (ms) => new Date(ms).toLocaleDateString("en-GB", DAY);
const clock = (ms) => new Date(ms).toLocaleTimeString("en-GB", CLOCK);
const zone = () => Intl.DateTimeFormat().resolvedOptions().timeZone?.replace(/_/g, " ") || "local time";
const shortName = (name) => String(name || "").replace(/ Grand Prix$/, "");

function weekend(event) {
  const starts = eventSessions(event).map((s) => s.start).filter((s) => s != null);
  if (!starts.length) {
    return event.date ? new Date(event.date).toLocaleDateString("en-GB", { day: "numeric", month: "short" }) : "—";
  }
  const a = new Date(Math.min(...starts));
  const b = new Date(Math.max(...starts));
  const month = (d) => d.toLocaleDateString("en-GB", { month: "short" });
  return a.getMonth() === b.getMonth()
    ? `${a.getDate()}–${b.getDate()} ${month(b)}`
    : `${a.getDate()} ${month(a)} – ${b.getDate()} ${month(b)}`;
}

/** @param open ({event, code}) => void */
export function calendarView(events, { year, open }) {
  if (!events?.length) {
    return emptyState(`No ${year} calendar yet`, "It will appear here as soon as it is published.");
  }
  const status = seasonStatus(events);
  const next = status === "done" ? null : nextSession(events);
  const sprints = events.filter((e) => eventSessions(e).some((s) => s.code === "S")).length;
  const done = events.filter((e) => eventStatus(e) === "done").length;

  return el("div",
    el("div.section-head",
      el("div",
        el("h2", {}, `${year} calendar`),
        el("p.lede", {}, status === "upcoming"
          ? `${events.length} Grands Prix, ${sprints} with a sprint. There is no data until the first session has run.`
          : `${done} of ${events.length} Grands Prix run. Open any session that has finished.`)),
      el("div.rule")),
    next ? nextCard(next, open) : latestCard(events, open),
    el("ol.cal-list", {}, events.map((event) => row(event, next, open))),
    el("p.cal-foot", {}, `Times in ${zone()}.`),
    Number(year) === 2027 ? energyRulesCard() : null);
}

/** A finished season opens with its last race: the likeliest thing to be read. */
function latestCard(events, open) {
  const event = events[events.length - 1];
  const session = eventSessions(event).at(-1);
  if (!session) return null;
  return el("button.cal-next", { type: "button", onclick: () => open({ event, code: session.code }) },
    el("div",
      el("span.micro", {}, "Latest session"),
      el("strong", {}, `${event.name} · ${SESSION_DISPLAY[session.code]}`),
      session.start ? el("span.cal-sub", {}, day(session.start)) : null),
    el("div.cal-count", {}, el("b", {}, "Open")));
}

function nextCard({ event, session }, open) {
  return el("button.cal-next", { type: "button", onclick: () => open({ event, code: session.code }) },
    el("div",
      el("span.micro", {}, "Next session"),
      el("strong", {}, `${event.name} · ${SESSION_DISPLAY[session.code]}`),
      el("span.cal-sub", {}, `${day(session.start)}, ${clock(session.start)}`)),
    el("div.cal-count", {}, el("span.micro", {}, "Starts in"), el("b", {}, countdown(session.start - Date.now()) || "—")));
}

function row(event, next, open) {
  const status = eventStatus(event);
  const sessions = eventSessions(event);
  return el("li.cal-row", { class: `is-${status}${next?.event === event ? " is-next" : ""}` },
    el("span.cal-round", {}, `R${event.round}`),
    el("div.cal-name",
      el("strong", {}, shortName(event.name)),
      el("span.cal-sub", {}, [event.location, weekend(event)].filter(Boolean).join(" · "))),
    el("div.cal-sessions", {}, sessions.map((s) => el("button.cal-session", {
      type: "button",
      class: `is-${s.status}`,
      title: s.start ? `${SESSION_DISPLAY[s.code]} · ${day(s.start)}, ${clock(s.start)}` : SESSION_DISPLAY[s.code],
      "aria-label": `${event.name}, ${SESSION_DISPLAY[s.code]}${s.status === "upcoming" ? ", not run yet" : ""}`,
      onclick: () => open({ event, code: s.code }),
    }, SESSION_SHORT[s.code] || s.code))));
}

/** A session that is on the calendar and has not started. */
export function upcomingView(event, session, { year, open, openPrevious }) {
  const count = el("b", {}, countdown(session.start - Date.now()) || "now");
  const timer = setInterval(() => {
    if (!count.isConnected) { clearInterval(timer); return; }
    count.textContent = countdown(session.start - Date.now()) || "now";
  }, 30_000);
  const previous = el("div.cal-previous");
  const root = el("div",
    el("div.section-head",
      el("div",
        el("h2", {}, `${SESSION_DISPLAY[session.code]} has not run yet`),
        el("p.lede", {}, "Laps and telemetry are published shortly after a session ends. Here is the timetable of the weekend.")),
      el("div.rule")),
    el("div.cal-next.is-static",
      el("div",
        el("span.micro", {}, `${year} · Round ${event.round}`),
        el("strong", {}, `${event.name} · ${SESSION_DISPLAY[session.code]}`),
        el("span.cal-sub", {}, `${day(session.start)}, ${clock(session.start)} (${zone()})`)),
      el("div.cal-count", {}, el("span.micro", {}, "Starts in"), count)),
    el("ul.cal-weekend", {}, eventSessions(event).map((s) => el("li", {
      class: s.code === session.code ? "is-current" : "",
    },
      el("span", {}, SESSION_DISPLAY[s.code]),
      el("span.cal-sub", {}, s.start ? `${day(s.start)}, ${clock(s.start)}` : "—"),
      s.status === "upcoming" ? el("span.cal-state", {}, "Not run yet")
        : el("button.btn.btn-ghost", { type: "button", onclick: () => open({ event, code: s.code }) }, "Open")))),
    previous);

  // What there is to read meanwhile: the last time F1 raced here.
  (async () => {
    for (const y of [year - 1, year - 2]) {
      if (y < 2018) return;
      try {
        const { events } = await api.schedule(y);
        const match = sameCircuit(event, events);
        if (!match || eventStatus(match) !== "done") continue;
        const codes = eventSessions(match).map((s) => s.code);
        const code = codes.includes(session.code) ? session.code : "R";
        mount(previous,
          el("p", {}, `The last race at ${event.location} was in ${y}. Its data is ready.`),
          el("button.btn.btn-primary", { type: "button", onclick: () => openPrevious({ year: y, round: match.round, code }) },
            `Open ${y} ${SESSION_DISPLAY[code]}`));
        return;
      } catch { /* a missing past season is not worth an error here */ }
    }
  })();
  return root;
}

/** The Season context's Calendar section. */
export async function renderCalendar(target, { open }) {
  const { events } = await api.schedule(state.year);
  mount(target, calendarView(events, { year: state.year, open }));
}
