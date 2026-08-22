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

/* ---------------- Colour utilities ----------------
   Contrast here is measured, not guessed. Every decision about "can this text
   be read on that background" runs through relativeLuminance / contrastRatio,
   which are the WCAG definitions — so "AA" in a comment means the number was
   actually checked, not that the colour looked bright enough at the time. */

export function parseHex(hex) {
  if (typeof hex !== "string") return null;
  let h = hex.trim();
  if (h[0] !== "#") return null;
  if (h.length === 4) h = "#" + [...h.slice(1)].map((ch) => ch + ch).join("");
  if (h.length < 7) return null;
  return [parseInt(h.slice(1, 3), 16), parseInt(h.slice(3, 5), 16), parseInt(h.slice(5, 7), 16)];
}

/** Accepts #rgb, #rrggbb and rgb()/rgba() — computed styles hand back the latter. */
export function parseColor(color) {
  const hex = parseHex(color);
  if (hex) return hex;
  const m = typeof color === "string" && color.match(/rgba?\(([^)]+)\)/i);
  if (!m) return null;
  const parts = m[1].split(",").map((v) => parseFloat(v));
  if (parts.length < 3 || parts.some((v) => !Number.isFinite(v))) return null;
  return [parts[0], parts[1], parts[2]];
}

const toHex = ([r, g, b]) =>
  "#" + [r, g, b].map((v) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, "0")).join("");

/** WCAG relative luminance, 0 (black) … 1 (white). */
export function relativeLuminance(color) {
  const c = parseColor(color);
  if (!c) return 0;
  const channel = (v) => {
    const s = v / 255;
    return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(c[0]) + 0.7152 * channel(c[1]) + 0.0722 * channel(c[2]);
}

/** WCAG contrast ratio between two colours, 1 … 21. */
export function contrastRatio(a, b) {
  const la = relativeLuminance(a);
  const lb = relativeLuminance(b);
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

/**
 * Ink that can be read on `background`. This is the helper every export and
 * every element with a data-driven background colour must go through: a
 * compound pill, a heat cell, a social card plate. Never pick the text colour
 * by eye — the background is a team colour that changes every season.
 */
export function getContrastText(background, { light = "#f2f5f8", dark = "#0b0c0e" } = {}) {
  if (!background) return light;
  return contrastRatio(background, dark) >= contrastRatio(background, light) ? dark : light;
}

/**
 * Lift a colour until it clears `minRatio` against `background`, keeping its
 * hue. Team colours are chosen for a livery, not for a near-black UI, and a
 * dark navy on a dark panel is not a colour — it is an absence.
 *
 * The default 3.2 is the non-text threshold: this is what markers, lines and
 * bars use. Anything that has to be READ passes 4.5 explicitly.
 */
const liftCache = new Map();

export function readableOn(color, background = "#15181d", minRatio = 3.2) {
  const key = `${color}|${background}|${minRatio}`;
  const cached = liftCache.get(key);
  if (cached !== undefined) return cached;

  const c = parseColor(color);
  let out;
  if (!c) {
    out = color || "#9aa0a6";
  } else {
    let [r, g, b] = c;
    const bgLighter = relativeLuminance(background) > 0.5;
    let guard = 0;
    while (contrastRatio(toHex([r, g, b]), background) < minRatio && guard++ < 24) {
      if (bgLighter) { r *= 0.87; g *= 0.87; b *= 0.87; }
      else { r += (255 - r) * 0.11; g += (255 - g) * 0.11; b += (255 - b) * 0.11; }
    }
    out = `rgb(${Math.round(r)},${Math.round(g)},${Math.round(b)})`;
  }
  // A grid is twenty colours, and this runs inside every draw loop; the answer
  // for a given colour never changes, so it is worked out once.
  if (liftCache.size > 400) liftCache.clear();
  liftCache.set(key, out);
  return out;
}

/** The app-wide default: a team colour fit to carry a marker or a line on the
 *  dark plot surface. Text keeps to the ink tokens — see readableText. */
export function readable(hex) {
  return readableOn(hex, "#15181d", 3.2);
}

/** A team colour used as TEXT has to clear AA, not the marker threshold. */
export function readableText(hex, background = "#15181d") {
  return readableOn(hex, background, 4.5);
}

export function alpha(hex, a) {
  const c = parseColor(hex);
  if (!c) return hex;
  return `rgba(${Math.round(c[0])},${Math.round(c[1])},${Math.round(c[2])},${a})`;
}

/** Kept for callers that only need a rough light/dark decision. */
export function luminance(hex) {
  const c = parseColor(hex);
  if (!c) return 128;
  return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
}

export const textOn = (hex) => getContrastText(hex);

/* Team-mates share a colour, so each repeat gets a distinct marker shape and
   line dash. Colour alone is never the only channel carrying identity. */
export const MARKS = ["circle", "triangle", "square", "diamond"];
export const MARK_GLYPHS = ["●", "▲", "■", "◆"];
export const DASHES = [[], [7, 4], [2, 3], [10, 3, 2, 3]];

export const markFor = (i) => MARKS[(i || 0) % MARKS.length];
export const glyphFor = (i) => MARK_GLYPHS[(i || 0) % MARK_GLYPHS.length];
export const dashFor = (i) => DASHES[(i || 0) % DASHES.length];
