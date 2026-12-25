/* The plain-language reading of a lap comparison: who is quicker, by how much,
 * and in which corners. Pressing a corner points the charts below at it. */

import { el, mount } from "../dom.js";
import { exportContext } from "../state.js";
import { chartCard } from "../ui/card.js";
import { exportHead, rowsFromDom } from "../ui/table.js";
import { compareLaps, shortName, LEVEL_S } from "../telemetryStory.js";
import { DASH, isNum, readable } from "../format.js";

const SHOWN = 6;

export function lapStoryCard(data, { summary, onRegion }) {
  const rivals = data.drivers.filter((s) => s.id !== data.reference);
  const card = chartCard({
    id: "lap-story",
    title: rivals.length ? "Where the lap is won" : "The lap",
    filename: "where-the-lap-is-won",
    context: () => exportContext(),
    methodology: {
      source: "The same telemetry as the traces below, resampled on distance.",
      filtering: "The laps selected above, whole.",
      calculation: "The lap is cut halfway between corners, and corners less than 170 m apart are kept together. Each stretch shows how much the gap changed from its start to its end, so all of them add up to the lap difference. Sector differences are the official sector times.",
      assumptions: "Braking later, carrying more speed or reaching full throttle sooner are listed as differences seen in that stretch, not as the cause of the gain.",
      limitations: `Telemetry arrives about four times a second. Gains are estimates to roughly a hundredth of a second, anything under ${LEVEL_S.toFixed(2)} s is shown as level, and braking points are good to some 20 m.`,
    },
    csv: () => rows().flatMap(({ story }) => (story?.regions || []).map((r) => ({
      reference: story.reference.label, rival: story.rival.label, stretch: r.label,
      from_m: Math.round(r.from), to_m: Math.round(r.to),
      reference_gain_s: isNum(r.gain) ? r.gain.toFixed(3) : "", seen: r.notes.join("; "),
    }))),
  });
  const rows = () => rivals.map((s) => ({ story: compareLaps(data, s.id) }));
  card.setTableExport(() => ({ head: exportHead(["Lap", "Time", "Δ", "S1", "S2", "S3", "Vmax"]), rows: rowsFromDom(summary) }));

  let rivalId = rivals[0]?.id;
  let all = false;
  const host = el("div.story");

  function render() {
    const story = rivalId ? compareLaps(data, rivalId) : null;
    if (!story) {
      mount(host, el("p.story-lead", {}, "Add a second lap to see who gains time, and in which corners."), summary);
      return;
    }
    const { reference, rival } = story;
    const same = readable(reference.color) === readable(rival.color);
    const level = (gain) => !isNum(gain) || Math.abs(gain) < LEVEL_S;
    const name = (s) => shortName(s, data.drivers);
    const ranked = [...story.regions].filter((r) => !level(r.gain))
      .sort((a, b) => Math.abs(b.gain) - Math.abs(a.gain));
    const chosen = all ? story.regions : story.regions.filter((r) => ranked.slice(0, SHOWN).includes(r));
    const scale = Math.max(0.02, ...ranked.map((r) => Math.abs(r.gain)));

    mount(host,
      rivals.length > 1 ? el("div.story-rivals", { role: "group", "aria-label": `Compare ${name(reference)} with` },
        rivals.map((s) => el("button.chip", {
          type: "button", "aria-pressed": String(s.id === rivalId),
          onclick: () => { rivalId = s.id; render(); },
        }, el("span.bar", { style: { background: readable(s.color) } }), `v ${name(s)}`))) : null,
      el("p.story-lead", {}, el("strong", {}, `${story.headline}. `), story.detail),
      el("div.story-facts", {},
        story.sectors.map((s) => fact(s.label, isNum(s.gain) ? (Math.abs(s.gain) < 0.0005 ? "Level" : `${name(s.gain > 0 ? reference : rival)} +${Math.abs(s.gain).toFixed(3)}`) : DASH)),
        fact("Top speed", topSpeed(story, name))),
      story.regions.length ? el("div.story-corners",
        el("div.story-key",
          el("span", {}, el("i", { class: same ? "is-striped" : "", style: { background: readable(rival.color) } }), `${name(rival)} gains`),
          el("span", {}, `${name(reference)} gains`, el("i", { style: { background: readable(reference.color) } }))),
        el("ol", {}, chosen.map((r) => {
          const width = level(r.gain) ? 0 : (Math.abs(r.gain) / scale) * 50;
          const own = r.gain > 0;
          return el("li", el("button.story-row", {
            type: "button",
            title: `Show ${r.label} in the charts`,
            onclick: () => onRegion?.(r),
          },
          el("span.where", {}, r.label),
          el("span.track", el("i", {
            class: same && !own ? "is-striped" : "",
            style: {
              width: `${width}%`, [own ? "left" : "right"]: "50%",
              background: readable(own ? reference.color : rival.color),
            },
          })),
          el("span.gain", {}, level(r.gain) ? "level" : `${Math.abs(r.gain).toFixed(2)} s`),
          el("span.seen", {}, r.notes.join(" · "))));
        })),
        story.regions.length > chosen.length || all ? el("button.tool-btn.story-more", {
          type: "button", onclick: () => { all = !all; render(); },
        }, all ? "Show the biggest only" : `Show all ${story.regions.length} stretches`) : null) : null,
      el("details.story-table", el("summary", {}, "Lap and sector times"), summary));
  }
  render();
  card.setMeta(rivals.length ? ["press a corner to see it in the charts"] : []);
  card.setBody(host);
  return card.node;
}

function topSpeed({ topSpeed: top, reference, rival }, name) {
  if (!isNum(top.reference) || !isNum(top.rival)) return DASH;
  const diff = Math.round(top.reference - top.rival);
  const best = Math.round(Math.max(top.reference, top.rival));
  if (!diff) return `Level, ${best} km/h`;
  return `${name(diff > 0 ? reference : rival)} +${Math.abs(diff)}, ${best} km/h`;
}

const fact = (label, value) => el("div", el("span.micro", {}, label), el("b", {}, value));
