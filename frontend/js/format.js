/* Formatting rules.
 *
 * The single most important one: a missing value renders as an em dash, never
 * as 0. "Top speed: 0 km/h" is a lie; "Top speed: —" is the truth.
 */

export const DASH = "—";

export const isNum = (v) => typeof v === "number" && Number.isFinite(v);

/** Seconds -> 1:23.456 (or 23.456 under a minute). */
export function lapTime(seconds, digits = 3) {
  if (!isNum(seconds)) return DASH;
  const sign = seconds < 0 ? "-" : "";
  const abs = Math.abs(seconds);
  const m = Math.floor(abs / 60);
  const rest = abs - m * 60;
  if (m >= 1) return `${sign}${m}:${rest.toFixed(digits).padStart(digits + 3, "0")}`;
  return `${sign}${rest.toFixed(digits)}`;
}

/** Signed delta, e.g. +0.121 / −0.043. Zero shows as +0.000 on purpose: it is
 *  the reference, and a bare 0 reads as "no data". */
export function delta(seconds, digits = 3) {
  if (!isNum(seconds)) return DASH;
  return `${seconds >= 0 ? "+" : "−"}${Math.abs(seconds).toFixed(digits)}`;
}

export function num(value, digits = 0, suffix = "") {
  if (!isNum(value)) return DASH;
  return value.toFixed(digits) + (suffix ? ` ${suffix}` : "");
}

export function signed(value, digits = 1, suffix = "") {
  if (!isNum(value)) return DASH;
  return `${value >= 0 ? "+" : "−"}${Math.abs(value).toFixed(digits)}${suffix ? ` ${suffix}` : ""}`;
}

export function pct(value, digits = 1) {
  if (!isNum(value)) return DASH;
  return `${value.toFixed(digits)} %`;
}

export function integer(value) {
  return isNum(value) ? String(Math.round(value)) : DASH;
}

/** Minutes into the session -> 0:34 */
export function clockMinutes(minutes) {
  if (!isNum(minutes)) return DASH;
  const m = Math.floor(minutes);
  const s = Math.round((minutes - m) * 60);
  return `${m}:${String(s).padStart(2, "0")}`;
}

export function dateLabel(iso) {
  if (!iso) return null;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  return d.toLocaleDateString("es-ES", { day: "numeric", month: "short", year: "numeric" });
}

export function timeLabel(iso) {
  if (!iso) return null;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  return d.toLocaleTimeString("es-ES", { hour: "2-digit", minute: "2-digit" });
}

/* ---------------- Compounds ---------------- */
export const COMPOUND_COLORS = {
  SOFT: "#e8302a", MEDIUM: "#f5c518", HARD: "#e8e8ee",
  INTERMEDIATE: "#3fbf4f", WET: "#2b7fd4",
};
export const COMPOUND_SHORT = { SOFT: "S", MEDIUM: "M", HARD: "H", INTERMEDIATE: "I", WET: "W" };
export const COMPOUND_LABEL = {
  SOFT: "Blando", MEDIUM: "Medio", HARD: "Duro",
  INTERMEDIATE: "Intermedio", WET: "Lluvia",
};
export const COMPOUND_ORDER = ["SOFT", "MEDIUM", "HARD", "INTERMEDIATE", "WET"];

export const compoundColor = (c) => COMPOUND_COLORS[String(c || "").toUpperCase()] || "#7a7a86";
export const compoundShort = (c) => COMPOUND_SHORT[String(c || "").toUpperCase()] || "?";
export const compoundLabel = (c) => COMPOUND_LABEL[String(c || "").toUpperCase()] || (c || DASH);

/* ---------------- Colour utilities ---------------- */

/** Relative luminance (0..255-ish scale used for quick contrast decisions). */
export function luminance(hex) {
  const c = parseHex(hex);
  if (!c) return 128;
  return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
}

export function parseHex(hex) {
  if (typeof hex !== "string") return null;
  let h = hex.trim();
  if (h[0] !== "#") return null;
  if (h.length === 4) h = "#" + [...h.slice(1)].map((ch) => ch + ch).join("");
  if (h.length < 7) return null;
  return [parseInt(h.slice(1, 3), 16), parseInt(h.slice(3, 5), 16), parseInt(h.slice(5, 7), 16)];
}

/** Lift very dark team colours until they read on the dark panels, keeping hue. */
export function readable(hex) {
  const c = parseHex(hex);
  if (!c) return hex || "#9aa0a6";
  let [r, g, b] = c;
  const lum = () => 0.2126 * r + 0.7152 * g + 0.0722 * b;
  let guard = 0;
  while (lum() < 74 && guard++ < 12) {
    r += (255 - r) * 0.13; g += (255 - g) * 0.13; b += (255 - b) * 0.13;
  }
  return `rgb(${Math.round(r)},${Math.round(g)},${Math.round(b)})`;
}

export function alpha(hex, a) {
  const c = parseHex(hex);
  if (!c) return hex;
  return `rgba(${c[0]},${c[1]},${c[2]},${a})`;
}

export function textOn(hex) {
  return luminance(hex) > 150 ? "#0b0c0e" : "#eef0f3";
}

/* Team-mates share a colour, so each repeat gets a distinct marker shape and
   line dash. Colour alone is never the only channel carrying identity. */
export const MARKS = ["circle", "triangle", "square", "diamond"];
export const MARK_GLYPHS = ["●", "▲", "■", "◆"];
export const DASHES = [[], [7, 4], [2, 3], [10, 3, 2, 3]];

export const markFor = (i) => MARKS[(i || 0) % MARKS.length];
export const glyphFor = (i) => MARK_GLYPHS[(i || 0) % MARK_GLYPHS.length];
export const dashFor = (i) => DASHES[(i || 0) % DASHES.length];
