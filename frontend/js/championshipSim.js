/* ==========================================================================
   TITLE SIMULATOR — the arithmetic, kept free of the DOM so it can be tested.
   --------------------------------------------------------------------------
   Given where the championship stands, the rounds still to run and a finishing
   position for some drivers in some of them, it replays the points round by
   round and says who can still be champion at each step, and when the title
   is decided.
   ========================================================================== */

export const RACE_POINTS = [25, 18, 15, 12, 10, 8, 6, 4, 2, 1];
export const SPRINT_POINTS = [8, 7, 6, 5, 4, 3, 2, 1];

/** Points for a finishing position (1-based). Anything else scores nothing. */
export function pointsFor(position, sprint = false) {
  const table = sprint ? SPRINT_POINTS : RACE_POINTS;
  const p = Number(position);
  return Number.isInteger(p) && p >= 1 && p <= table.length ? table[p - 1] : 0;
}

/** The most one driver can take from a round: a win, plus a sprint win. */
export const roundMax = (round) => RACE_POINTS[0] + (round.sprint ? SPRINT_POINTS[0] : 0);

/** Points still available to one driver after calendar[index]. */
export function maxAfter(calendar, index) {
  return calendar.slice(index + 1).reduce((sum, r) => sum + roundMax(r), 0);
}

/**
 * @param {object} input
 *   drivers   [{code, name, points}]   standings now
 *   calendar  [{round, name, sprint}]  rounds still to run, in order
 *   results   {[round]: {race?: {CODE: position}, sprint?: {CODE: position}}}
 * A driver with no entry in a round scores nothing there. Rounds after the last
 * one with any entry are not played: the verdict describes the state at that
 * point, including how many points are still up for grabs.
 */
export function simulate({ drivers, calendar, results = {} }) {
  const hasEntry = (round) => {
    const r = results[round.round] || {};
    return Object.keys(r.race || {}).length + Object.keys(r.sprint || {}).length > 0;
  };
  let played = -1;
  calendar.forEach((r, i) => { if (hasEntry(r)) played = i; });

  const totals = Object.fromEntries(drivers.map((d) => [d.code, d.points]));
  const steps = [];
  let decided = null;

  for (let i = 0; i <= played; i += 1) {
    const round = calendar[i];
    const entry = results[round.round] || {};
    for (const d of drivers) {
      totals[d.code] += pointsFor(entry.race?.[d.code], false);
      if (round.sprint) totals[d.code] += pointsFor(entry.sprint?.[d.code], true);
    }
    const step = standingAfter(drivers, totals, round, maxAfter(calendar, i));
    steps.push(step);
    if (!decided && step.champion) {
      decided = { round: round.round, name: round.name, code: step.champion };
    }
  }

  const final = steps[steps.length - 1] || standingAfter(drivers, totals, null, maxAfter(calendar, -1));
  return {
    steps, decided, final,
    played: played + 1,
    roundsLeft: calendar.length - (played + 1),
  };
}

function standingAfter(drivers, totals, round, remaining) {
  const table = drivers
    .map((d) => ({ code: d.code, name: d.name, points: totals[d.code] }))
    .sort((a, b) => b.points - a.points);
  const lead = table[0].points;
  const second = table[1]?.points ?? -Infinity;
  const champion = table.length && lead > second + remaining ? table[0].code : null;
  for (const row of table) {
    row.gap = lead - row.points;
    row.alive = row.points + remaining >= lead;   // a tie stays open
  }
  return {
    round: round?.round ?? null, name: round?.name ?? null,
    table, remaining,
    champion,
    /** What the leader still needs to be uncatchable. */
    toClinch: champion ? 0 : Math.max(0, second + remaining - lead + 1),
  };
}

/**
 * The best case for each contender: the earliest round they could be champion
 * if they won everything and every rival scored nothing. Null means they
 * cannot win the title at all.
 */
export function earliestTitles({ drivers, calendar }) {
  const out = {};
  for (const d of drivers) {
    let points = d.points;
    out[d.code] = null;
    const rivals = Math.max(...drivers.filter((x) => x.code !== d.code).map((x) => x.points));
    for (let i = 0; i < calendar.length; i += 1) {
      points += roundMax(calendar[i]);
      if (points > rivals + maxAfter(calendar, i)) { out[d.code] = calendar[i]; break; }
    }
  }
  return out;
}

/** Two drivers cannot share a finishing position in the same session. */
export function duplicates(entry = {}) {
  const seen = new Set();
  const clash = new Set();
  for (const pos of Object.values(entry)) {
    const p = Number(pos);
    if (!Number.isInteger(p) || p < 1 || p > 20) continue;
    if (seen.has(p)) clash.add(p); else seen.add(p);
  }
  return [...clash];
}
