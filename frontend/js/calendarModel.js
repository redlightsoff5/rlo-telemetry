/* The season calendar as data: what has run, what is on, what comes next.
 * Pure, so the clock can be passed in and tested. */

import { SESSION_LABELS, SESSION_DISPLAY } from "./state.js";

const HOUR = 3600e3;
/** How long after its start a session is treated as still running. */
const DURATION = { R: 2.5 * HOUR, S: 1 * HOUR };
const DEFAULT_DURATION = 1.25 * HOUR;

/** The sessions of an event with their code, start (ms) and status. */
export function eventSessions(event, now = Date.now()) {
  const times = event?.sessionTimes
    || (event?.sessions || []).map((name) => ({ name, startUtc: null }));
  return times
    .map(({ name, startUtc }) => {
      const code = SESSION_LABELS[name] || name;
      const start = startUtc ? Date.parse(startUtc) : null;
      let status = "unknown";
      if (Number.isFinite(start)) {
        const end = start + (DURATION[code] || DEFAULT_DURATION);
        status = now < start ? "upcoming" : now < end ? "live" : "done";
      }
      return { code, name, start: Number.isFinite(start) ? start : null, status };
    })
    .filter((s) => SESSION_DISPLAY[s.code]);
}

export function findSession(event, code, now = Date.now()) {
  return eventSessions(event, now).find((s) => s.code === code) || null;
}

/** "done" once the last session has run, "live" from the first one on. */
export function eventStatus(event, now = Date.now()) {
  const sessions = eventSessions(event, now).filter((s) => s.start != null);
  if (!sessions.length) {
    const day = event?.date ? Date.parse(event.date) : NaN;
    if (!Number.isFinite(day)) return "unknown";
    return now > day + 24 * HOUR ? "done" : "upcoming";
  }
  if (sessions.every((s) => s.status === "done")) return "done";
  return sessions[0].status === "upcoming" ? "upcoming" : "live";
}

/** The next session of the season to start: {event, session}, or null. */
export function nextSession(events, now = Date.now()) {
  let best = null;
  for (const event of events || []) {
    for (const session of eventSessions(event, now)) {
      if (session.status !== "upcoming") continue;
      if (!best || session.start < best.session.start) best = { event, session };
    }
  }
  return best;
}

export function seasonStatus(events, now = Date.now()) {
  if (!events?.length) return "unknown";
  const states = events.map((e) => eventStatus(e, now));
  if (states.every((s) => s === "done")) return "done";
  return states.every((s) => s === "upcoming") ? "upcoming" : "running";
}

/** The event to open a season on: the latest with something to read, else the first. */
export function defaultEvent(events, now = Date.now()) {
  const withData = (events || []).filter((e) =>
    eventStatus(e, now) === "done" || eventSessions(e, now).some((s) => s.status === "done"));
  return withData[withData.length - 1] || events?.[0] || null;
}

/** The session of an event worth opening first: race, then qualifying, then the latest run. */
export function defaultSession(event, now = Date.now()) {
  const sessions = eventSessions(event, now);
  const open = sessions.filter((s) => s.status !== "upcoming");
  const pool = open.length ? open : sessions;
  return pool.find((s) => s.code === "R") || pool.find((s) => s.code === "Q")
    || pool[pool.length - 1] || null;
}

/** 79 days 4 h · 3 h 12 min · 8 min. Two units at most: nobody plans by the minute in March. */
export function countdown(ms) {
  if (!(ms > 0)) return null;
  const minutes = Math.max(1, Math.round(ms / 60e3));
  const days = Math.floor(minutes / 1440);
  const hours = Math.floor((minutes % 1440) / 60);
  if (days) return `${days} day${days === 1 ? "" : "s"}${hours ? ` ${hours} h` : ""}`;
  if (hours) return `${hours} h ${minutes % 60} min`;
  return `${minutes} min`;
}

/** The previous edition held at the same circuit, from another season's events. */
export function sameCircuit(event, events) {
  if (!event) return null;
  const plain = (text) => String(text || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "")
    .toLowerCase().replace(/[^a-z]/g, "");
  // FastF1 and OpenF1 do not always spell a town the same way.
  const alias = { miamigardens: "miami", montecarlo: "monaco", yasmarina: "yasisland" };
  const place = (e) => alias[plain(e.location)] || plain(e.location);
  return (events || []).find((e) => place(e) === place(event)) || null;
}
