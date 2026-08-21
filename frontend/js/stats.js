/* Client-side statistics.
 *
 * The server ships the full lap-level detail, so re-filtering (by compound, by
 * clean/all laps, by driver) is recomputed here rather than by another request.
 * These implementations mirror the server's definitions exactly — same
 * quantile convention, same Silverman bandwidth — so a filtered chart and an
 * unfiltered one are measured the same way.
 */

export function quantile(sorted, p) {
  if (!sorted.length) return null;
  if (sorted.length === 1) return sorted[0];
  const pos = (sorted.length - 1) * p;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  if (lo === hi) return sorted[lo];
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
}

export function stats(values) {
  const arr = values.filter((v) => Number.isFinite(v)).sort((a, b) => a - b);
  if (!arr.length) return null;
  const n = arr.length;
  const median = quantile(arr, 0.5);
  const q1 = quantile(arr, 0.25);
  const q3 = quantile(arr, 0.75);
  const mean = arr.reduce((a, b) => a + b, 0) / n;
  const variance = n > 1 ? arr.reduce((a, b) => a + (b - mean) ** 2, 0) / (n - 1) : null;
  const absDev = arr.map((v) => Math.abs(v - median)).sort((a, b) => a - b);
  return {
    n,
    min: arr[0],
    max: arr[n - 1],
    median,
    q1,
    q3,
    mean,
    std: variance == null ? null : Math.sqrt(variance),
    iqr: q3 - q1,
    mad: n > 2 ? quantile(absDev, 0.5) : null,
    p90: n >= 4 ? quantile(arr, 0.9) : null,
    p95: n >= 5 ? quantile(arr, 0.95) : null,
  };
}

/** Gaussian KDE normalised to a 0..1 peak — same shape the server returns. */
export function kde(values, gridSize = 64, pad = 0.12) {
  const arr = values.filter((v) => Number.isFinite(v));
  if (arr.length < 2) return null;
  let lo = Math.min(...arr);
  let hi = Math.max(...arr);
  let span = hi - lo;
  if (span <= 0) span = Math.max(Math.abs(hi) * 1e-3, 0.05);
  lo -= span * pad;
  hi += span * pad;

  const mean = arr.reduce((a, b) => a + b, 0) / arr.length;
  const variance = arr.reduce((a, b) => a + (b - mean) ** 2, 0) / Math.max(1, arr.length - 1);
  const sorted = [...arr].sort((a, b) => a - b);
  const iqr = quantile(sorted, 0.75) - quantile(sorted, 0.25);
  const std = Math.sqrt(variance) || span / 4;
  const sigma = iqr > 0 ? Math.min(std, iqr / 1.349) : std;
  const bw = Math.max(0.9 * sigma * arr.length ** -0.2, span / 25, 0.01);

  const x = [];
  const y = [];
  let peak = 0;
  for (let i = 0; i < gridSize; i++) {
    const xv = lo + ((hi - lo) * i) / (gridSize - 1);
    let dens = 0;
    for (const v of arr) {
      const z = (xv - v) / bw;
      dens += Math.exp(-0.5 * z * z);
    }
    dens /= arr.length * bw * Math.sqrt(2 * Math.PI);
    x.push(xv);
    y.push(dens);
    if (dens > peak) peak = dens;
  }
  return { x, y: y.map((v) => (peak ? v / peak : 0)), bandwidth: bw };
}

/** Ordinary least squares. Returns null below `minPoints` — a two-point
 *  "trend" is not a trend. */
export function linearFit(xs, ys, minPoints = 4) {
  const pts = xs.map((x, i) => [x, ys[i]]).filter(([x, y]) => Number.isFinite(x) && Number.isFinite(y));
  if (pts.length < minPoints) return null;
  const n = pts.length;
  const sx = pts.reduce((a, [x]) => a + x, 0);
  const sy = pts.reduce((a, [, y]) => a + y, 0);
  const sxx = pts.reduce((a, [x]) => a + x * x, 0);
  const sxy = pts.reduce((a, [x, y]) => a + x * y, 0);
  const denom = n * sxx - sx * sx;
  if (!denom) return null;
  const slope = (n * sxy - sx * sy) / denom;
  const intercept = (sy - slope * sx) / n;
  return { slope, intercept, n };
}

export const median = (values) => stats(values)?.median ?? null;
