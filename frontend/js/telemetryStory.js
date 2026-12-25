/* What a comparison says, in words and in one bar per corner.
 *
 * The delta trace already contains the whole answer; it just takes practice to
 * read. This cuts the lap at the midpoints between corners, so every metre
 * belongs to exactly one stretch and the stretches add up to the lap gap — no
 * time is left over and none is counted twice.
 *
 * Sign, everywhere here: `gain` is seconds the REFERENCE gains on the rival
 * over that stretch. Positive, the reference is quicker there.
 */

import { isNum } from "./format.js";

/** Corners nearer than this are one piece of driving (a chicane, an esses). */
const COMPLEX_M = 170;
/** Below this a stretch is level: the delta is rebuilt from about four samples
 *  a second, and hundredths are the most it can carry. */
export const LEVEL_S = 0.01;
/** Differences smaller than these are within what the sampling can tell apart. */
const SPEED_KMH = 3;
const POINT_M = 20;

const last = (list) => list[list.length - 1];

/** A name for each series, no longer than it has to be: the driver's code while
 *  that is enough to tell them apart, the full label when it is not. */
export function shortName(series, all) {
  const twins = (all || []).filter((s) => s.driver === series?.driver);
  return twins.length === 1 ? series.driver : (series?.label || series?.driver || "");
}

function nameOf(corners) {
  const a = corners[0].label;
  const b = last(corners).label;
  return a === b ? `T${a}` : `T${a}–T${b}`;
}

/** Stretches [{label, from, to, corners}] covering the whole lap. */
export function stretches(corners, lapDistance) {
  const list = (corners || []).filter((c) => isNum(c.distance) && c.distance >= 0 && c.distance <= lapDistance)
    .sort((a, b) => a.distance - b.distance);
  if (!list.length || !(lapDistance > 0)) return [];
  const groups = [[list[0]]];
  for (const corner of list.slice(1)) {
    const group = last(groups);
    if (corner.distance - last(group).distance <= COMPLEX_M && group.length < 4) group.push(corner);
    else groups.push([corner]);
  }
  return groups.map((group, i) => ({
    label: nameOf(group),
    corners: group.map((c) => String(c.label)),
    from: i === 0 ? 0 : (last(groups[i - 1]).distance + group[0].distance) / 2,
    to: i === groups.length - 1 ? lapDistance : (last(group).distance + groups[i + 1][0].distance) / 2,
  }));
}

/** Linear reading of a channel at a distance. */
export function valueAt(distance, values, metres) {
  if (!distance?.length || !values?.length) return null;
  if (metres <= distance[0]) return values[0];
  let hi = distance.findIndex((d) => d >= metres);
  if (hi < 0) hi = distance.length - 1;
  const lo = Math.max(0, hi - 1);
  if (!isNum(values[lo]) || !isNum(values[hi])) return null;
  const span = distance[hi] - distance[lo];
  return span > 0 ? values[lo] + (values[hi] - values[lo]) * ((metres - distance[lo]) / span) : values[hi];
}

/** Slowest point, first braking point and return to full throttle in a stretch. */
export function drivingPoints(distance, series, from, to) {
  let brakeAt = null;
  let slowest = null;
  let slowestIndex = null;
  let fullAt = null;
  for (let i = 0; i < distance.length; i++) {
    if (distance[i] < from || distance[i] > to) continue;
    if (brakeAt === null && i > 0 && series.brake?.[i] && series.brake[i - 1] === 0) brakeAt = distance[i];
    const speed = series.speed?.[i];
    if (isNum(speed) && (slowest === null || speed < slowest)) { slowest = speed; slowestIndex = i; }
  }
  if (slowestIndex !== null && series.throttle) {
    for (let i = slowestIndex; i < distance.length && distance[i] <= to; i++) {
      if (series.throttle[i] >= 98) { fullAt = distance[i]; break; }
    }
  }
  return { slowest, brakeAt, fullAt };
}

/** What was different about the two cars there, largest first. Observations,
 *  not causes: the text never says one produced the other. */
export function observations(a, b, nameA, nameB) {
  const out = [];
  if (isNum(a.slowest) && isNum(b.slowest) && Math.abs(a.slowest - b.slowest) >= SPEED_KMH) {
    const diff = Math.round(Math.abs(a.slowest - b.slowest));
    out.push({ weight: diff / SPEED_KMH, text: `${a.slowest > b.slowest ? nameA : nameB} +${diff} km/h at the slowest point` });
  }
  if (isNum(a.brakeAt) && isNum(b.brakeAt) && Math.abs(a.brakeAt - b.brakeAt) >= POINT_M) {
    const diff = Math.round(Math.abs(a.brakeAt - b.brakeAt) / 5) * 5;
    out.push({ weight: diff / POINT_M, text: `${a.brakeAt > b.brakeAt ? nameA : nameB} brakes ~${diff} m later` });
  }
  if (isNum(a.fullAt) && isNum(b.fullAt) && Math.abs(a.fullAt - b.fullAt) >= POINT_M) {
    const diff = Math.round(Math.abs(a.fullAt - b.fullAt) / 5) * 5;
    out.push({ weight: diff / POINT_M, text: `${a.fullAt < b.fullAt ? nameA : nameB} at full throttle ~${diff} m sooner` });
  }
  return out.sort((x, y) => y.weight - x.weight).slice(0, 2).map((item) => item.text);
}

/**
 * The comparison of one rival against the reference.
 * @returns {null | {gap, regions, best, worst, sectors, topSpeed, headline, detail}}
 */
export function compareLaps(data, rivalId) {
  const reference = data.drivers.find((s) => s.id === data.reference) || data.drivers[0];
  const rival = data.drivers.find((s) => s.id === rivalId);
  if (!reference || !rival || rival === reference || !rival.delta?.length) return null;
  const distance = data.distance;
  const lapDistance = Number(data.lapDistance) || last(distance);
  const A = shortName(reference, data.drivers);
  const B = shortName(rival, data.drivers);
  const gap = last(rival.delta.filter(isNum)) ?? null;

  const regions = stretches(data.corners, lapDistance).map((region) => {
    const start = valueAt(distance, rival.delta, region.from);
    const end = valueAt(distance, rival.delta, region.to);
    const gain = isNum(start) && isNum(end) ? end - start : null;
    return {
      ...region,
      gain,
      notes: observations(
        drivingPoints(distance, reference, region.from, region.to),
        drivingPoints(distance, rival, region.from, region.to), A, B),
    };
  });
  const measured = regions.filter((r) => isNum(r.gain));
  const best = measured.filter((r) => r.gain >= LEVEL_S).sort((a, b) => b.gain - a.gain)[0] || null;
  const worst = measured.filter((r) => r.gain <= -LEVEL_S).sort((a, b) => a.gain - b.gain)[0] || null;

  const sectors = ["s1", "s2", "s3"].map((key) => {
    const a = reference.sectorTimes?.[key];
    const b = rival.sectorTimes?.[key];
    return { label: key.toUpperCase(), gain: isNum(a) && isNum(b) ? b - a : null };
  });
  const top = (series) => {
    const speeds = (series.speed || []).filter(isNum);
    return speeds.length ? Math.max(...speeds) : null;
  };

  return {
    reference, rival, names: { reference: A, rival: B }, gap, regions, best, worst, sectors,
    topSpeed: { reference: top(reference), rival: top(rival) },
    ...sentences({ A, B, gap, best, worst }),
  };
}

const secs = (value) => `${Math.abs(value).toFixed(2)} s`;

function sentences({ A, B, gap, best, worst }) {
  if (!isNum(gap)) return { headline: `${A} against ${B}`, detail: "" };
  if (Math.abs(gap) < 0.0005) return { headline: `${A} and ${B} set the same time`, detail: "" };
  const winner = gap > 0 ? A : B;
  const loser = gap > 0 ? B : A;
  const won = gap > 0 ? best : worst;
  const back = gap > 0 ? worst : best;
  const parts = [];
  if (won) parts.push(`${winner} gains most around ${won.label} (${secs(won.gain)}).`);
  if (back) parts.push(`${loser} takes most back around ${back.label} (${secs(back.gain)}).`);
  else if (won) parts.push(`${loser} is not clearly quicker anywhere.`);
  return { headline: `${winner} is ${Math.abs(gap).toFixed(3)} s quicker than ${loser}`, detail: parts.join(" ") };
}

/** Ready-made comparisons for a session: [{id, label, drivers}] , reference first. */
export function quickComparisons(drivers, reference) {
  const ranked = (drivers || []).filter((d) => isNum(d.bestSeconds))
    .sort((a, b) => a.bestSeconds - b.bestSeconds);
  if (ranked.length < 2) return [];
  const names = (list) => list.map((d) => d.driver);
  const out = [{ id: "top2", label: "Two quickest", drivers: names(ranked.slice(0, 2)) }];
  if (ranked.length > 2) out.push({ id: "top3", label: "Three quickest", drivers: names(ranked.slice(0, 3)) });
  const own = ranked.find((d) => d.driver === reference);
  const mate = own && ranked.find((d) => d.team === own.team && d.driver !== own.driver);
  if (mate) {
    out.push({
      id: "mate", label: `${own.driver} v team-mate`,
      drivers: [own.driver, mate.driver],
    });
  }
  if (own && ranked[0].driver !== own.driver) {
    out.push({ id: "fastest", label: `${own.driver} v fastest`, drivers: [ranked[0].driver, own.driver] });
  }
  return out;
}
