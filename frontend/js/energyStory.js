/* The energy model's output in plain sentences. Pure: no DOM.
 *
 * Every figure here is an estimate with a published band, so two cars are only
 * called different when the difference is larger than that band. */

import { isNum } from "./format.js";

const named = [
  ["BRAKING_REGEN", "braking"],
  ["LIFT_COAST_REGEN", "lifting early"],
  ["PARTIAL_THROTTLE_REGEN", "partial throttle"],
  ["SUPERCLIPPING", "charging at full throttle"],
];

export function driverSummary(d) {
  const recovered = d.recovery?.totalMj;
  const sources = named
    .map(([key, label]) => ({ key, label, mj: d.recovery?.bySource?.[key] }))
    .filter((s) => isNum(s.mj))
    .sort((a, b) => b.mj - a.mj);
  return {
    driver: d.driver,
    deployed: d.deployment?.totalMj, deployedBand: d.sensitivity?.band?.deployedMj,
    recovered, recoveredBand: d.sensitivity?.band?.recoveredMj,
    pushTime: d.deployment?.timePct,
    short: d.clipping?.lapTimePct,
    limited: d.taper?.lapTimePct,
    topSource: sources[0]
      ? { label: sources[0].label, share: recovered ? (sources[0].mj / recovered) * 100 : null } : null,
  };
}

/** "more", "less" or "level" for a against b, given both bands. */
export function compareWithBand(a, b, bandA, bandB) {
  if (!isNum(a) || !isNum(b)) return null;
  const margin = Math.max(bandA || 0, bandB || 0);
  if (Math.abs(a - b) <= margin) return { word: "level", margin };
  return { word: a > b ? "more" : "less", margin };
}

export function energyLead(drivers) {
  const rows = drivers.map(driverSummary).filter((r) => isNum(r.deployed));
  if (!rows.length) return "The model has no figures for these laps.";
  if (rows.length === 1) {
    const [r] = rows;
    return `${r.driver} uses about ${r.deployed.toFixed(1)} MJ of electrical energy on this lap`
      + `${isNum(r.recovered) ? ` and recovers about ${r.recovered.toFixed(1)} MJ` : ""}.`;
  }
  const sorted = [...rows].sort((a, b) => b.deployed - a.deployed);
  const top = sorted[0];
  const low = sorted[sorted.length - 1];
  const result = compareWithBand(top.deployed, low.deployed, top.deployedBand, low.deployedBand);
  if (result.word === "level") {
    return rows.length === 2
      ? `${top.driver} and ${low.driver} use a similar amount of electrical energy: the ${(top.deployed - low.deployed).toFixed(1)} MJ between them is inside the model's margin of ${result.margin.toFixed(1)} MJ.`
      : `These ${rows.length} cars use a similar amount of electrical energy: they are inside the model's margin of ${result.margin.toFixed(1)} MJ.`;
  }
  return `${top.driver} uses more electrical energy than ${low.driver}: ${top.deployed.toFixed(1)} against ${low.deployed.toFixed(1)} MJ.`;
}
