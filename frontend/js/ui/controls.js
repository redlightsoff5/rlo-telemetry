/* Reusable controls. Every filter in the app is one of these, so the same
   interaction works the same way everywhere. */

import { el, mount } from "../dom.js";
import {
  COMPOUND_ORDER, compoundColor, compoundLabel, compoundShort, glyphFor, readable,
} from "../format.js";

/**
 * Segmented control (single choice).
 * @param {{label?, options: [{value,label,title?}], value, onChange}} opts
 */
export function segmented({ label, options, value, onChange, id }) {
  const group = el("div.segmented", { role: "group", "aria-label": label || "" });
  const buttons = new Map();
  const setValue = (next) => {
    for (const [val, btn] of buttons) btn.setAttribute("aria-pressed", String(val === next));
  };
  for (const option of options) {
    const button = el("button", {
      type: "button",
      title: option.title || option.label,
      "aria-pressed": String(option.value === value),
      onclick: () => { setValue(option.value); onChange?.(option.value); },
    }, option.label);
    buttons.set(option.value, button);
    group.append(button);
  }
  const node = label
    ? el("div.control-group", { dataset: { control: id || "" } }, el("span.micro", {}, label), group)
    : group;
  node.setValue = setValue;
  return node;
}

/** Compound filter — semantic colours, fixed order, "todos" first. */
export function compoundFilter({ available, selected, onChange, label = "Compuesto" }) {
  const list = COMPOUND_ORDER.filter((c) => available.includes(c));
  const state = new Set(selected && selected.length ? selected : list);
  const row = el("div.chip-row");

  const render = () => {
    const all = state.size === list.length;
    mount(row, [
      el("button.chip", {
        type: "button", "aria-pressed": String(all),
        onclick: () => {
          if (all) return;
          list.forEach((c) => state.add(c));
          render(); onChange?.([...state]);
        },
      }, "Todos"),
      ...list.map((compound) => el("button.chip", {
        type: "button",
        "aria-pressed": String(state.has(compound)),
        title: compoundLabel(compound),
        onclick: () => {
          // Clicking the only active chip re-selects everything rather than
          // leaving an empty chart.
          if (state.has(compound) && state.size === 1) list.forEach((c) => state.add(c));
          else if (state.has(compound) && state.size === list.length) {
            state.clear(); state.add(compound);
          } else if (state.has(compound)) state.delete(compound);
          else state.add(compound);
          render(); onChange?.([...state]);
        },
      },
        el("span.swatch", { style: { background: compoundColor(compound) } }),
        compoundShort(compound))),
    ]);
  };
  render();
  return el("div.control-group", el("span.micro", {}, label), row);
}

/**
 * Driver selector chips. Team colour on the edge, marker glyph for the
 * team-mate, so two cars of one team never rely on colour alone.
 */
export function driverSelector({ drivers, selected, onChange, max = null, label = "Pilotos" }) {
  const state = new Set(selected || []);
  const row = el("div.chip-row");
  const render = () => {
    mount(row, drivers.map((d) => el("button.chip.driver", {
      type: "button",
      "aria-pressed": String(state.has(d.driver)),
      title: `${d.driver}${d.team ? ` · ${d.team}` : ""}`,
      onclick: () => {
        if (state.has(d.driver)) state.delete(d.driver);
        else {
          if (max && state.size >= max) {
            // Drop the oldest pick so the control never silently ignores a tap.
            state.delete(state.values().next().value);
          }
          state.add(d.driver);
        }
        render();
        onChange?.([...state]);
      },
    },
      el("span.bar", { style: { background: readable(d.color) } }),
      d.driver,
      d.styleIndex ? el("span.mark", {}, glyphFor(d.styleIndex)) : null)));
  };
  render();
  const node = el("div.control-group", el("span.micro", {}, label), row);
  node.setSelected = (next) => { state.clear(); (next || []).forEach((v) => state.add(v)); render(); };
  return node;
}

/** Labelled <select>. */
export function selectControl({ label, options, value, onChange, id }) {
  const select = el("select", {
    id,
    onchange: (event) => onChange?.(event.target.value),
  }, options.map((o) => el("option", { value: o.value, selected: o.value === value }, o.label)));
  select.value = value;
  return el("div.control-group", label ? el("span.micro", {}, label) : null, select);
}

/** Checkbox styled as a chip — used for "solo vueltas limpias". */
export function toggle({ label, checked, onChange, title }) {
  const button = el("button.chip", {
    type: "button", title: title || label,
    "aria-pressed": String(!!checked),
    onclick: () => {
      const next = button.getAttribute("aria-pressed") !== "true";
      button.setAttribute("aria-pressed", String(next));
      onChange?.(next);
    },
  }, label);
  return button;
}

/** A small legend row, shared by every chart that needs one. */
export function legend(items) {
  return el("div.legend", items.map((item) => el("span.item",
    item.line
      ? el("span.line", { style: { borderTopColor: item.color, borderTopStyle: item.dash ? "dashed" : "solid" } })
      : el("span.swatch", { class: item.round ? "round" : "", style: { background: item.color } }),
    item.label)));
}
