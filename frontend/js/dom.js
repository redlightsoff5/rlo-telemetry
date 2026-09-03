/* Tiny DOM helpers. Deliberately minimal — no framework, no virtual DOM. */

export const $ = (sel, root = document) => root.querySelector(sel);
export const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

/** True for a plain `{...}` options bag, false for a Node, array or text. */
function isProps(value) {
  return value != null
    && typeof value === "object"
    && !(value instanceof Node)
    && !Array.isArray(value);
}

/**
 * el("div.card", {onclick}, ...children)
 * Tag syntax supports ".class" and "#id" suffixes. The props argument is
 * optional: `el("div.row", child)` works, because a Node/array/string in that
 * position is treated as the first child rather than as an options bag.
 */
export function el(spec, props = null, ...children) {
  const [tagPart, ...rest] = String(spec).split(/(?=[.#])/);
  const node = document.createElement(tagPart || "div");
  for (const token of rest) {
    if (token[0] === ".") node.classList.add(token.slice(1));
    else if (token[0] === "#") node.id = token.slice(1);
  }
  if (props != null && !isProps(props)) {
    children.unshift(props);
    props = null;
  }
  if (props) {
    for (const [key, value] of Object.entries(props)) {
      if (value == null || value === false) continue;
      if (key === "class") node.className += (node.className ? " " : "") + value;
      else if (key === "style" && typeof value === "object") Object.assign(node.style, value);
      else if (key === "dataset") Object.assign(node.dataset, value);
      else if (key === "html") node.innerHTML = value;
      else if (key.startsWith("on") && typeof value === "function") node.addEventListener(key.slice(2), value);
      else if (key in node && key !== "list" && typeof value !== "boolean") node[key] = value;
      else node.setAttribute(key, value === true ? "" : value);
    }
  }
  append(node, children);
  return node;
}

export function append(node, children) {
  for (const child of children.flat(4)) {
    if (child == null || child === false) continue;
    node.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
  return node;
}

export function clear(node) {
  while (node.firstChild) node.removeChild(node.firstChild);
  return node;
}

export function mount(node, ...children) {
  clear(node);
  append(node, children);
  return node;
}

/** Fill a <select> from a list, preserving the current value when possible. */
export function fillSelect(select, items, { value = (x) => x, label = (x) => x, placeholder } = {}) {
  const previous = select.value;
  clear(select);
  if (placeholder) {
    select.append(el("option", { value: "", disabled: true, selected: true }, placeholder));
  }
  for (const item of items) select.append(el("option", { value: value(item) }, label(item)));
  if (previous && [...select.options].some((o) => o.value === previous)) select.value = previous;
  return select;
}

/** Debounce for resize handlers. */
export function debounce(fn, ms = 120) {
  let timer = null;
  return (...args) => {
    clearTimeout(timer);
    timer = setTimeout(() => fn(...args), ms);
  };
}

/** Close a floating element on outside click / Escape. Returns a disposer.
 *  The disposer is idempotent: callers routinely close a menu both from the
 *  outside-click handler and from their own teardown, and a second call must
 *  be a no-op rather than a re-entrant loop. */
export function dismissable(node, onClose, ignore = null) {
  let closed = false;
  // `ignore` is the control that opened this: once a popup is portalled to the
  // body its trigger is no longer an ancestor, so without this a click on the
  // trigger would close and immediately reopen instead of toggling shut.
  const onDoc = (event) => {
    if (node.contains(event.target)) return;
    if (ignore && ignore.contains(event.target)) return;
    close();
  };
  const onKey = (event) => { if (event.key === "Escape") close(); };
  function close() {
    if (closed) return;
    closed = true;
    document.removeEventListener("pointerdown", onDoc, true);
    document.removeEventListener("keydown", onKey, true);
    onClose();
  }
  setTimeout(() => {
    document.addEventListener("pointerdown", onDoc, true);
    document.addEventListener("keydown", onKey, true);
  }, 0);
  return close;
}
