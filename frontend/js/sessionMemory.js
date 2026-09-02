/* What a session was left in the middle of.
 *
 * Leaving 2026 Silverstone Q for the race used to destroy the lap selection
 * that was on screen: the comparison is anchored to a session, so it was
 * correctly refused by the race — and then thrown away, so coming back to
 * qualifying started from nothing. The anchoring rule was right; discarding
 * the selection was the part that was not.
 *
 * This parks one selection per session and hands it back on return. It is a
 * cache of intent, not of data: nothing here is ever used to answer a
 * question, only to restore what the user had already chosen.
 */

/* Bounded on purpose. A session's comparison is a handful of LapRefs, but the
   map must not grow for the whole life of the tab. Eight covers a working
   session — an event's practice/quali/race plus a few seasons of the same
   circuit — and evicts the least recently parked beyond that. */
const MAX_REMEMBERED = 8;
const memory = new Map();

export function sessionMemoryKey(year, round, session) {
  return `${year}|${round}|${String(session || "").toUpperCase()}`;
}

/** Park the comparison belonging to the session currently in `state`. */
export function rememberComparison(state, comparison) {
  if (!state?.loaded || !comparison || !state.year || !state.round || !state.session) return;
  const key = sessionMemoryKey(state.year, state.round, state.session);
  memory.delete(key);
  memory.set(key, comparison);
  while (memory.size > MAX_REMEMBERED) memory.delete(memory.keys().next().value);
}

/** The comparison last parked for this session, or null. */
export function recallComparison(year, round, session) {
  const key = sessionMemoryKey(year, round, session);
  if (!memory.has(key)) return null;
  const value = memory.get(key);
  // Touch, so the session a user keeps returning to is the last to be evicted.
  memory.delete(key);
  memory.set(key, value);
  return value;
}

export function forgetAll() {
  memory.clear();
}

/* ---- the window you were looking through -------------------------------- *
 *
 * The visible distance range lives on the workspace's `sync`, which already
 * outlives a re-render. What it did not outlive was a reload, and it was keyed
 * by nothing but the lap distance — so two different circuits of similar
 * length silently inherited each other's window, and "2.4-3.1 km" pointed at a
 * corner that only existed on the other track.
 *
 * Keyed by circuit here, and only handed back when the distance domain still
 * matches, so a layout change resets it rather than relocating it.
 */
const MAX_RANGES = 8;
const ranges = new Map();

/* The same tolerance the range mathematics already uses for "same circuit,
   measured slightly differently between sessions". */
const DOMAIN_TOLERANCE = 0.02;

export function rememberRange(eventKey, range, lapDistance) {
  const key = String(eventKey || "").trim().toLowerCase();
  const domain = Number(lapDistance);
  if (!key || !Array.isArray(range) || range.length !== 2) return;
  if (!Number.isFinite(domain) || domain <= 0) return;
  ranges.delete(key);
  ranges.set(key, { range: [Number(range[0]), Number(range[1])], domain });
  while (ranges.size > MAX_RANGES) ranges.delete(ranges.keys().next().value);
}

/**
 * The window last used on this circuit, or null.
 *
 * Null when the lap distance has moved beyond the tolerance: that is a real
 * layout change, and a window measured on the old one does not describe the
 * new one.
 */
export function recallRange(eventKey, lapDistance) {
  const key = String(eventKey || "").trim().toLowerCase();
  const domain = Number(lapDistance);
  const hit = ranges.get(key);
  if (!hit || !Number.isFinite(domain) || domain <= 0) return null;
  if (Math.abs(domain - hit.domain) / hit.domain > DOMAIN_TOLERANCE) {
    ranges.delete(key);
    return null;
  }
  ranges.delete(key);
  ranges.set(key, hit);
  return hit.range;
}

export function forgetRanges() {
  ranges.clear();
}

