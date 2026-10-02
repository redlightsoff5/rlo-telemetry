/* Empty / loading / error states.
 *
 * An unavailable analysis explains itself in one small card — the page never
 * shows fifteen empty boxes, and it never shows a raw HTTP status. */

import { el } from "../dom.js";
import { WATERMARK_HANDLE } from "../charts/engine.js";

/* An empty or failed analysis is still something a reader can screenshot, so it
   is signed like everything else. Inside a ChartCard the card's own signature
   already covers it and CSS hides this one, so the mark never appears twice. */
const sign = () => el("div.state-sign", {}, WATERMARK_HANDLE);

export function emptyState(headline, detail, action) {
  return el("div.state",
    el("div.headline", {}, headline),
    detail ? el("div.detail", {}, detail) : null,
    action || null,
    sign());
}

export function errorState(message, retry) {
  return el("div.state.error",
    el("div.headline", {}, "This analysis could not be loaded"),
    el("div.detail", {}, humanise(message)),
    retry ? el("button.btn.btn-ghost", { type: "button", onclick: retry }, "Try again") : null,
    sign());
}

/** Turn whatever came back into something a human can act on. */
export function humanise(message) {
  const text = String(message || "");
  if (/^HTTP 5|Error 5|Internal Server/i.test(text)) {
    return "The server could not complete the analysis. Try again in a few seconds.";
  }
  if (/Failed to fetch|NetworkError/i.test(text)) {
    return "There is no connection to the server. Check your network and try again.";
  }
  return text || "Error desconocido.";
}

export function loadingState(steps) {
  const node = el("div.state");
  const list = el("div.loading-steps");
  const nodes = steps.map((label, index) => el("div.step",
    el("span.mark", {}, index === 0 ? "▸" : "·"), label));
  nodes.forEach((n) => list.append(n));
  node.append(list);
  node.setStep = (index) => {
    nodes.forEach((n, i) => {
      n.classList.toggle("active", i === index);
      n.classList.toggle("done", i < index);
      n.querySelector(".mark").textContent = i < index ? "✓" : i === index ? "▸" : "·";
    });
  };
  node.setStep(0);
  return node;
}

/** Placeholder with the final chart's footprint, so nothing jumps on load. */
export function skeleton(height = 260) {
  return el("div.skeleton", { style: { height: `${height}px`, width: "100%" } });
}

/**
 * Wrap an async render so every card gets the same loading → error handling.
 * @param {HTMLElement} target
 * @param {() => Promise<Node|void>} run
 */
export async function withState(target, run, { steps, height = 260 } = {}) {
  const loading = steps ? loadingState(steps) : skeleton(height);
  target.replaceChildren(loading);
  try {
    const result = await run(loading);
    if (result instanceof Node) target.replaceChildren(result);
    else if (target.firstChild === loading) target.replaceChildren();
    return result;
  } catch (error) {
    target.replaceChildren(errorState(error.message, () => withState(target, run, { steps, height })));
    return null;
  }
}
