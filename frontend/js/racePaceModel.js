/* Race pace from practice: which laps count, and what they say.
 *
 * The server proposes the laps of each stint that make up its race run and
 * gives a reason for every one it leaves out. This holds that proposal plus
 * whatever the reader changed by hand, and derives every number from the laps
 * that are in. Pure: no DOM. */

import { stats, linearFit } from "./stats.js";
import { isNum } from "./format.js";

export const stintKey = (stint) => `${stint.driver}-${stint.stint}`;

export function createSelection() {
  return new Map();            // stint key -> Map(lap number -> included)
}

export function isIncluded(selection, stint, lap) {
  if (!isNum(lap.seconds)) return false;
  return selection.get(stintKey(stint))?.get(lap.lap) ?? lap.auto;
}

/** Flip one lap. Going back to the proposal forgets the change. */
export function toggleLap(selection, stint, lap) {
  if (!isNum(lap.seconds)) return;
  const key = stintKey(stint);
  const changes = selection.get(key) || new Map();
  const next = !isIncluded(selection, stint, lap);
  if (next === lap.auto) changes.delete(lap.lap); else changes.set(lap.lap, next);
  if (changes.size) selection.set(key, changes); else selection.delete(key);
}

export function changedLaps(selection) {
  let n = 0;
  for (const changes of selection.values()) n += changes.size;
  return n;
}

/**
 * The numbers of one stint from its included laps.
 * @param fuel seconds a lap gets quicker per lap of fuel burned; 0 leaves the
 *             observed times. Laps are carried to the fuel of the first one in.
 */
export function measure(stint, selection, { fuel = 0 } = {}) {
  const laps = stint.laps.filter((lap) => isIncluded(selection, stint, lap));
  if (!laps.length) return null;
  const base = laps[0].stintLap;
  const points = laps.map((lap) => ({ ...lap, seconds: lap.seconds + fuel * (lap.stintLap - base) }));
  const summary = stats(points.map((p) => p.seconds));
  const fit = linearFit(points.map((p) => p.age), points.map((p) => p.seconds));
  return {
    stint, key: stintKey(stint), points, n: points.length,
    median: summary.median, iqr: summary.iqr, stats: summary,
    slope: isNum(fit?.slope) ? fit.slope : null,
    intercept: isNum(fit?.intercept) ? fit.intercept : null,
    changed: selection.has(stintKey(stint)),
  };
}

/** The compound with the most race runs: the fairest place to start. */
export function commonCompound(catalogue, selection, minLaps = 5) {
  const count = new Map();
  for (const stint of catalogue) {
    if ((measure(stint, selection)?.n || 0) >= minLaps && stint.compound) {
      count.set(stint.compound, (count.get(stint.compound) || 0) + 1);
    }
  }
  return [...count].sort((a, b) => b[1] - a[1])[0]?.[0] || "ALL";
}

/** Race runs, quickest median first, each with its gap to the best. */
export function runs(catalogue, selection, { fuel = 0, minLaps = 5, compound = "ALL" } = {}) {
  return withGaps(catalogue
    .filter((stint) => compound === "ALL" || stint.compound === compound)
    .map((stint) => measure(stint, selection, { fuel }))
    .filter((row) => row && row.n >= minLaps));
}

/** One row per team: every included lap of its cars, pooled. */
export function teams(rows) {
  const byTeam = new Map();
  for (const row of rows) {
    if (!row.stint.team) continue;
    const entry = byTeam.get(row.stint.team) || { team: row.stint.team, color: row.stint.color, rows: [] };
    entry.rows.push(row);
    byTeam.set(row.stint.team, entry);
  }
  return withGaps([...byTeam.values()].map((entry) => {
    const values = entry.rows.flatMap((row) => row.points.map((p) => p.seconds));
    const summary = stats(values);
    return {
      ...entry, key: entry.team, n: values.length, median: summary.median, iqr: summary.iqr,
      drivers: [...new Set(entry.rows.map((row) => row.stint.driver))],
    };
  }));
}

function withGaps(rows) {
  rows.sort((a, b) => a.median - b.median);
  for (const row of rows) row.gap = row.median - rows[0].median;
  return rows;
}

/** The result in one sentence, with the caveat that decides how far to trust it. */
export function verdict(rows, nameOf) {
  if (!rows.length) return "No run is long enough with these settings.";
  if (rows.length === 1) return `Only ${nameOf(rows[0])} has a race run with these settings.`;
  const [first, second] = rows;
  const close = rows.filter((row) => row.gap <= 0.1).length;
  if (close > 1) return `${close} cars are within a tenth at the front, led by ${nameOf(first)}.`;
  return `${nameOf(first)} has the best race pace, ${second.gap.toFixed(2)} s a lap quicker than ${nameOf(second)}.`;
}
