/* Canonical visible-distance range for the telemetry workspace.
 *
 * One range is shared by every channel, the track map and playback. It lives in
 * the workspace's sync object and is read at draw time, so no chart instance
 * ever owns a zoom state of its own — a chart emits an intent (zoom by this
 * factor about this point, pan by this many metres) and re-renders from
 * whatever the shared state then holds.
 *
 * Everything here is pure: given a range and a lap distance it returns a new
 * range. That is what makes the domain mathematics testable without a canvas.
 */

/* A braking zone is worth about 150 m and a corner entry rather less, so the
   floor has to sit below both. The telemetry grid is 600 points across a lap of
   roughly 5 km, i.e. one sample per ~8 m; 40 m keeps at least five real samples
   on screen, below which the line is interpolation rather than measurement. */
export const MIN_VISIBLE_M = 40;

/* Zoom steps for the +/- buttons and the keyboard. */
export const ZOOM_STEP = 1.6;

export function fullRange(lapDistance) {
  const end = Number(lapDistance);
  return [0, Number.isFinite(end) && end > 0 ? end : 1];
}

/** Clamp any candidate range into a valid, in-bounds, minimum-width window. */
export function normalizeRange(range, lapDistance) {
  const full = fullRange(lapDistance);
  if (!Array.isArray(range) || range.length !== 2) return full;
  let [d0, d1] = range.map(Number);
  if (!Number.isFinite(d0) || !Number.isFinite(d1)) return full;
  if (d1 < d0) [d0, d1] = [d1, d0];
  const span = full[1];
  const minimum = Math.min(MIN_VISIBLE_M, span);
  // Widen a degenerate window about its own centre before clamping, so that a
  // collapsed range never silently becomes the whole lap.
  if (d1 - d0 < minimum) {
    const centre = (d0 + d1) / 2;
    d0 = centre - minimum / 2;
    d1 = centre + minimum / 2;
  }
  const width = Math.min(d1 - d0, span);
  if (d0 < 0) { d0 = 0; d1 = width; }
  if (d1 > span) { d1 = span; d0 = span - width; }
  if (d0 < 0) d0 = 0;
  return [d0, d1];
}

export function isFullRange(range, lapDistance) {
  const full = fullRange(lapDistance);
  if (!Array.isArray(range)) return true;
  const [d0, d1] = normalizeRange(range, lapDistance);
  // "Materially different" rather than exactly equal: a sub-metre residue from
  // a wheel gesture is not a zoom, and should not light up the reset control.
  const tolerance = Math.max(1, full[1] * 0.002);
  return d0 <= tolerance && d1 >= full[1] - tolerance;
}

/**
 * Zoom about a focal point given as a fraction of the CURRENT window.
 * factor > 1 widens (zoom out), factor < 1 narrows (zoom in). The distance
 * under the pointer stays under the pointer, which is what makes wheel zoom
 * feel like it is pointing at something.
 */
export function zoomRange(range, lapDistance, factor, focalFraction = 0.5) {
  const [d0, d1] = normalizeRange(range, lapDistance);
  const span = fullRange(lapDistance)[1];
  const scale = Number(factor);
  if (!Number.isFinite(scale) || scale <= 0) return [d0, d1];
  const focal = Math.min(1, Math.max(0, Number(focalFraction) || 0));
  const anchor = d0 + (d1 - d0) * focal;
  const width = Math.min(span, Math.max(Math.min(MIN_VISIBLE_M, span), (d1 - d0) * scale));
  return normalizeRange([anchor - width * focal, anchor + width * (1 - focal)], lapDistance);
}

/** Pan by a signed distance in metres. Panning stops at the lap boundaries. */
export function panRange(range, lapDistance, metres) {
  const [d0, d1] = normalizeRange(range, lapDistance);
  const shift = Number(metres);
  if (!Number.isFinite(shift) || shift === 0) return [d0, d1];
  return normalizeRange([d0 + shift, d1 + shift], lapDistance);
}

/** Pan by a fraction of the visible window (what a drag across the plot gives). */
export function panRangeByFraction(range, lapDistance, fraction) {
  const [d0, d1] = normalizeRange(range, lapDistance);
  return panRange([d0, d1], lapDistance, (d1 - d0) * (Number(fraction) || 0));
}

/**
 * Carry a range across a change of domain. Same lap length keeps the window;
 * a different circuit cannot mean the same metres, so it resets.
 */
export function rangeForNewDomain(range, previousDistance, lapDistance) {
  if (!Array.isArray(range)) return fullRange(lapDistance);
  const before = Number(previousDistance);
  const after = Number(lapDistance);
  if (!Number.isFinite(before) || !Number.isFinite(after) || before <= 0 || after <= 0) {
    return fullRange(lapDistance);
  }
  // Within a couple of percent this is the same circuit measured slightly
  // differently between sessions, and the window still means what it meant.
  if (Math.abs(after - before) / before > 0.02) return fullRange(lapDistance);
  return normalizeRange(range, lapDistance);
}

/** First and last grid indices inside the range, for cursor and playback. */
export function indexBoundsForRange(distance, range, lapDistance) {
  const list = distance || [];
  if (!list.length) return [0, 0];
  const [d0, d1] = normalizeRange(range, lapDistance ?? list[list.length - 1]);
  let low = 0;
  let high = list.length - 1;
  while (low < list.length - 1 && list[low] < d0) low += 1;
  while (high > 0 && list[high] > d1) high -= 1;
  if (high < low) high = low;
  return [low, high];
}

/**
 * Keep the cursor inside the window. Clamping to the nearest visible edge is
 * the predictable choice: the reading under the cursor stays a real sample and
 * the user can see which end of the window they arrived at.
 */
export function clampIndexToRange(index, distance, range, lapDistance) {
  if (!Number.isFinite(index)) return index;
  const [low, high] = indexBoundsForRange(distance, range, lapDistance);
  return Math.min(high, Math.max(low, index));
}

function metresLabel(value) {
  return `${Math.round(value)} m`;
}

/** "2450–3100 m" under a kilometre, "2.45–3.10 km" above it. */
export function rangeLabel(range, lapDistance) {
  const [d0, d1] = normalizeRange(range, lapDistance);
  if (d1 - d0 >= 1000 || d1 >= 1000) {
    return `${(d0 / 1000).toFixed(2)}–${(d1 / 1000).toFixed(2)} km`;
  }
  return `${Math.round(d0)}–${Math.round(d1)} m`;
}

export function rangeWidthLabel(range, lapDistance) {
  const [d0, d1] = normalizeRange(range, lapDistance);
  return metresLabel(d1 - d0);
}

/**
 * Corners inside the window, as "T6–T9" or "T6". Returns null when the circuit
 * published no corner geometry — an absent label is better than a guessed one.
 */
export function cornersInRange(corners, range, lapDistance) {
  if (!Array.isArray(corners) || !corners.length) return null;
  const [d0, d1] = normalizeRange(range, lapDistance);
  const inside = corners
    .filter((corner) => Number.isFinite(corner?.distance)
      && corner.distance >= d0 && corner.distance <= d1)
    .map((corner) => corner.label ?? corner.number)
    .filter((label) => label != null && String(label).length);
  if (!inside.length) return null;
  if (inside.length === 1) return `T${inside[0]}`;
  return `T${inside[0]}–T${inside[inside.length - 1]}`;
}
