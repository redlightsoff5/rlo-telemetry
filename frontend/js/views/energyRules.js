/* What the 2027 rules change about energy, next to 2026. The numbers live in
   the backend with their articles; this only draws them. */

import { el, mount } from "../dom.js";
import { api } from "../api.js";

export function energyRulesCard() {
  const slot = el("div");
  api.energyRules().then((data) => {
    mount(slot, el("section.card", { dataset: { card: "energy-rules-next" } },
      el("header.card-head", el("div.head-text",
        el("h3", {}, `Energy rules: what changes in ${data.year}`),
        el("div.meta", {}, `${data.source}`))),
      el("div.card-body",
        el("p.story-lead", {}, el("strong", {}, data.headline)),
        el("div.rule-table", { role: "table" },
          el("div.rule-row.is-head", { role: "row" },
            el("span", { role: "columnheader" }, "Limit"),
            el("span", { role: "columnheader" }, String(data.year - 1)),
            el("span", { role: "columnheader" }, String(data.year))),
          data.rows.map((r) => el("div.rule-row", { role: "row" },
            el("span", { role: "cell" }, r.label, el("small", {}, r.article)),
            el("span", { role: "cell" }, r.before),
            el("strong", { role: "cell", class: r.changed ? "is-changed" : "" }, r.after)))),
        data.notes.map((n) => el("p.chart-hint", {}, n)),
        el("p.chart-hint", {}, el("a", { href: data.url, target: "_blank", rel: "noopener" }, "Read the regulations (FIA, PDF)")))));
  }).catch(() => mount(slot));      // an extra: its absence is not an error
  return slot;
}
