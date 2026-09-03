/* Reusable controls. Every filter in the app is one of these, so the same
   interaction works the same way everywhere. */

import { el, mount, dismissable } from "../dom.js";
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

/* ==========================================================================
   Searchable pickers
   --------------------------------------------------------------------------
   A grid is 22 cars in ten teams. A row of chips works for six; past that the
   only thing that scales is a list you can type into. Both pickers below share
   one popover: a search box, then the options grouped by team with the team
   colour on the edge, so "who is in that team again" is never a question.
   ========================================================================== */

function matchesQuery(item, group, query) {
  if (!query) return true;
  const hay = `${item.value} ${item.label} ${item.sublabel || ""} ${group.label || ""}`.toLowerCase();
  return hay.includes(query);
}

/**
 * The shared popover. `row` decides what each option looks like; everything
 * else — the search box, the grouping, the outside-click dismissal, Escape —
 * is the same for both pickers.
 *
 * @param {{groups, actions?, row:(item, group, close)=>Node, onClose?}} opts
 */
function openPicker(anchor, { groups, actions = [], row, onClose }) {
  const list = el("div.combo-list");
  const search = el("input.combo-search", {
    type: "search",
    placeholder: "Buscar piloto o equipo…",
    "aria-label": "Buscar",
    oninput: () => paint(search.value.trim().toLowerCase()),
    onkeydown: (event) => { if (event.key === "Escape") close(); },
  });

  const paint = (query) => {
    const blocks = [];
    for (const group of groups) {
      const items = group.items.filter((item) => matchesQuery(item, group, query));
      if (!items.length) continue;
      blocks.push(el("div.combo-group",
        el("div.combo-group-head",
          el("span.bar", { style: { background: readable(group.color) } }),
          group.label),
        items.map((item) => row(item, group, close))));
    }
    mount(list, blocks.length ? blocks : el("div.combo-empty", {}, "Sin coincidencias"));
  };

  const pop = el("div.combo-pop", { role: "dialog" },
    el("div.combo-head", search,
      actions.map((action) => el("button.combo-action", {
        type: "button",
        onclick: () => { action.onClick(); paint(search.value.trim().toLowerCase()); },
      }, action.label))),
    list);

  /* Portalled to the body rather than parented to the control.

     Every card sets `overflow: hidden` to keep its own corners, so a popup
     living inside one was cut off at the card edge — the driver picker was
     being sliced by the card below it. A child cannot escape an ancestor's
     overflow, and no z-index fixes that, so the popup leaves the card entirely
     and is positioned against the viewport instead. */
  document.body.append(pop);
  anchor.setAttribute("aria-expanded", "true");

  const GAP = 6;
  const EDGE = 8;
  function place() {
    const rect = anchor.getBoundingClientRect();
    const vw = document.documentElement.clientWidth;
    const vh = document.documentElement.clientHeight;
    const width = Math.min(340, vw - EDGE * 2);
    pop.style.width = `${width}px`;

    const below = vh - rect.bottom - GAP - EDGE;
    const above = rect.top - GAP - EDGE;
    // Open upwards only when there is genuinely more room there; on a short
    // viewport both are cramped and the taller side wins.
    const up = below < 200 && above > below;
    const room = Math.max(140, Math.floor(up ? above : below));
    pop.style.maxHeight = `${Math.min(380, room)}px`;
    pop.style.top = up ? "" : `${Math.round(rect.bottom + GAP)}px`;
    pop.style.bottom = up ? `${Math.round(vh - rect.top + GAP)}px` : "";
    // Clamp horizontally so a control near the right edge does not push the
    // popup off-screen and give the page a horizontal scrollbar.
    const left = Math.min(Math.max(rect.left, EDGE), vw - width - EDGE);
    pop.style.left = `${Math.round(Math.max(EDGE, left))}px`;
  }

  let dispose = null;
  function close() {
    const fn = dispose;
    dispose = null;
    fn?.();
    window.removeEventListener("resize", place);
    window.removeEventListener("scroll", place, true);
    pop.remove();
    anchor.setAttribute("aria-expanded", "false");
    onClose?.();
  }
  dispose = dismissable(pop, close, anchor);
  paint("");
  place();
  window.addEventListener("resize", place);
  // Capture phase: the page scrolls inside containers as well as on the window.
  window.addEventListener("scroll", place, true);
  search.focus();
  return close;
}

/**
 * Single choice, searchable. Used for the telemetry reference: the one car
 * every other car is measured against.
 */
export function searchableSelect({ label, groups, value, onChange, id }) {
  let open = null;
  const button = el("button.combo-btn", {
    type: "button", "aria-haspopup": "dialog", "aria-expanded": "false",
    onclick: () => { if (open) { open(); open = null; } else open = show(); },
  });

  const find = (v) => groups.flatMap((g) => g.items.map((i) => [i, g])).find(([i]) => i.value === v);

  const paintButton = () => {
    const hit = find(value);
    mount(button,
      el("span.bar", { style: { background: readable(hit ? hit[1].color : null) } }),
      el("span.combo-value", {}, hit ? hit[0].label : "—"),
      el("span.combo-sub", {}, hit ? hit[1].label : ""),
      el("span.combo-caret", {}, "▾"));
  };

  function show() {
    return openPicker(button, {
      groups,
      row: (item, group, close) => el("button.combo-item", {
        type: "button",
        "aria-pressed": String(item.value === value),
        onclick: () => {
          value = item.value;
          paintButton();
          close();
          onChange?.(value);
        },
      },
        el("span.bar", { style: { background: readable(group.color) } }),
        el("span.code", {}, item.label),
        el("span.sub", {}, item.sublabel || group.label)),
      onClose: () => { open = null; },
    });
  }

  paintButton();
  const node = el("div.control-group.combo", { dataset: { control: id || "" } },
    label ? el("span.micro", {}, label) : null, button);
  node.setValue = (next) => { value = next; paintButton(); };
  return node;
}

/**
 * Multiple choice, searchable, with the selection shown as removable tokens.
 * "Seleccionar todos" really does mean all of them: there is no cap here,
 * because a cap is a decision about what the reader is allowed to look at.
 */
export function searchableMulti({ label, groups, selected, onChange, id, addLabel = "Añadir" }) {
  const chosen = new Set(selected || []);
  const row = el("div.token-row");
  let open = null;

  const addBtn = el("button.token-add", {
    type: "button", "aria-haspopup": "dialog", "aria-expanded": "false",
    onclick: () => { if (open) { open(); open = null; } else open = show(); },
  }, `+ ${addLabel}`);

  const find = (v) => groups.flatMap((g) => g.items.map((i) => [i, g])).find(([i]) => i.value === v);
  const emit = () => onChange?.([...chosen]);

  const paint = () => {
    const tokens = [...chosen].map((value) => {
      const hit = find(value);
      return el("span.token", { title: hit ? hit[1].label : "" },
        el("span.bar", { style: { background: readable(hit ? hit[1].color : null) } }),
        hit ? hit[0].label : value,
        el("button.token-x", {
          type: "button", "aria-label": `Quitar ${value}`,
          onclick: () => { chosen.delete(value); paint(); emit(); },
        }, "×"));
    });
    mount(row, [...tokens, addBtn]);
  };

  function show() {
    return openPicker(addBtn, {
      groups,
      actions: [
        {
          label: "Seleccionar todos",
          onClick: () => {
            for (const group of groups) for (const item of group.items) chosen.add(item.value);
            paint();
            emit();
          },
        },
        { label: "Limpiar", onClick: () => { chosen.clear(); paint(); emit(); } },
      ],
      row: (item, group) => el("button.combo-item", {
        type: "button",
        "aria-pressed": String(chosen.has(item.value)),
        onclick: (event) => {
          if (chosen.has(item.value)) chosen.delete(item.value);
          else chosen.add(item.value);
          event.currentTarget.setAttribute("aria-pressed", String(chosen.has(item.value)));
          paint();
          emit();
        },
      },
        el("span.bar", { style: { background: readable(group.color) } }),
        el("span.code", {}, item.label),
        el("span.sub", {}, item.sublabel || group.label),
        el("span.tick", {}, "✓")),
      onClose: () => { open = null; },
    });
  }

  paint();
  const node = el("div.control-group.combo.multi", { dataset: { control: id || "" } },
    label ? el("span.micro", {}, label) : null, row);
  node.setSelected = (next) => { chosen.clear(); (next || []).forEach((v) => chosen.add(v)); paint(); };
  return node;
}

/** Group a flat driver list by team, in the order the drivers arrive. */
export function groupByTeam(drivers) {
  const groups = new Map();
  for (const d of drivers) {
    const key = d.team || "Sin equipo";
    if (!groups.has(key)) groups.set(key, { label: key, color: d.color, items: [] });
    groups.get(key).items.push({
      value: d.driver,
      label: d.driver,
      sublabel: d.name || d.team || "",
      styleIndex: d.styleIndex,
    });
  }
  return [...groups.values()];
}
