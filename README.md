---
title: RLO Telemetry
emoji: 🏎️
colorFrom: red
colorTo: gray
sdk: docker
app_port: 7860
pinned: false
---

# RLO·TELEMETRY

A Formula 1 analysis platform built on [FastF1](https://docs.fastf1.dev/), with its
own visual language and its own chart engine. Not a collection of plots: the app
answers five questions in order, and the navigation only ever offers the tools
that make sense for the session you loaded.

1. **What happened?** — session overview
2. **Who is actually fast?** — pace distribution, not just the best lap
3. **Where is the time going?** — sectors and speed
4. **Why?** — telemetry, distance-synchronised
5. **What does it mean for the race?** — race and strategy

## Two contexts

The top-left switch chooses between them, and they never mix.

**SESIÓN** — one session at a time. The sections adapt to what the session is:

| Session | Sections |
| --- | --- |
| FP1 / FP2 / FP3 | Resumen · Ritmo · Sectores y velocidad · Telemetría · Neumáticos |
| Qualifying / Sprint Qualifying | Resumen · Ritmo · Sectores y velocidad · Telemetría · Neumáticos |
| Race / Sprint | Resumen · Carrera · Estrategia · Ritmo · Sectores y velocidad · Telemetría |

A practice session never shows race-only tools, and a race never offers the
practice long-run projection — the tab simply isn't there, so nothing ever says
"load a race to use this".

**TEMPORADA** — championship standings, the title calculator, the development
race, driver head-to-heads, the form ranking and the season summary.

## What each section holds

**Resumen** — six KPI cards, three to five rule-based conclusions (each with a
"how it's calculated" line), three previews that lead into the deep sections,
and a full account of which laps the pace filter removed and why. Below that:
the session's weather trace and the Grand Prix's recent history. A session that
may still be running also gets a live timing tower here, instead of a permanent
tab that would be empty for every past session.

**Ritmo** — the signature view. A horizontal ranking, one row per driver or
team, carrying exactly three marks: the median as a filled dot, the best lap as
an outlined diamond, and the middle 50 % of the laps as a thin line through
them. Sorted by median, with the gap to the best median in the right column.
Individual laps are one toggle away, never the default. Then peak pace vs
consistency on a quadrant scatter, the whole session's lap progression with the
excluded laps still visible, and real long-run detection with degradation slopes
and an optional (clearly labelled) fuel correction. A race additionally gets the
fuel-corrected pace ranking, which is what makes two cars comparable once the
fuel effect is removed.

**Sectores y velocidad** — an interactive sector matrix with the theoretical
ideal lap, per-sector consistency in the same three-mark form, a timing table in
two deliberately separate modes (one lap per row, or session bests flagged as
coming from different laps), a speed ranking, speed consistency per measurement
point, full-throttle share, and a speed profile plotting real km/h against real
km/h — average lap speed against speed-trap speed — that is explicit about *not*
measuring downforce.

**Telemetría** — from one car to the whole grid, resampled onto a shared
fraction-of-lap grid so the delta at the line equals the real lap-time
difference. Selection is explicit: a searchable reference, a searchable
multi-select for the field, and a lap rule per car (fastest, best representative,
or a specific lap). Past a handful of cars the ones not in focus recede to a low
opacity rather than being thrown away. Corner markers and sector boundaries run
through every channel. Track maps colour the circuit by mini-sector dominance —
every mini-sector belongs to exactly one driver, decided on transit time at full
precision, with no tie threshold — by speed, or by where time is gained and
lost.

**Carrera / Estrategia** — position evolution, gaps against any reference,
detected key moments, duels, the tyre plan, pit-stop cost, degradation against
tyre age, and a strategy simulator fitted to the race's own clean laps.

## Principles the code enforces

- **Missing data stays missing.** A value that was never measured renders as
  `—`, never as `0`. `backend/core.py::clean` and `frontend/js/format.js` both
  guarantee it.
- **One definition per metric.** "Clean lap", "median pace", "consistency",
  "ideal lap", "long run", "degradation", "full throttle" and "mini-sector
  dominance" are each defined once, in `backend/metrics.py`.
- **Filtering is never silent.** Every filtered set reports how many laps it
  removed and under which rule.
- **Observed and modelled are labelled differently.** Fuel-corrected pace,
  degradation slopes and the speed profile carry their assumptions with them.
- **Every derived chart explains itself.** The ⓘ Método button shows source,
  filtering, calculation, assumptions and limitations.
- **Quartiles are never called Q1 and Q3.** In Formula 1 those are qualifying
  phases. The UI says "50 % central" and "variación central"; the Methodology
  panel says percentile 75 − percentile 25.
- **Every analytical component exports.** The same menu everywhere: PNG at high
  resolution, 16:9, Instagram 4:5, square 1:1, and CSV of the view on screen.
  Images are re-rendered at the target size, never scaled up from the screen,
  and a table too long to stay legible becomes a numbered package rather than
  an unreadable one.
- **Contrast is measured, not judged.** `frontend/js/format.js` carries the WCAG
  relative-luminance maths; every ink token clears AA against every surface, and
  team colours are used for markers, lines and bars — not for text.

## Run it

**Easiest:** double-click `start.bat`. The first run builds the Python
environment, then opens <http://127.0.0.1:8000>.

```bat
python -m venv .venv
.venv\Scripts\python -m pip install -r requirements.txt
.venv\Scripts\python backend\app.py
```

## Verify it

`backend/validate.py` re-derives the API's numbers straight from the FastF1
DataFrames and compares them, across a practice, a qualifying, a dry race and a
wet race:

```bat
.venv\Scripts\python backend\validate.py
```

It checks fastest laps, speed traps, quartiles, the ideal-lap identity, that a
timing-table row really comes from one lap, that team aggregation pools laps
instead of averaging medians, that long-run laps exist with the times claimed,
and that the telemetry delta closes exactly on the real lap-time gap.

## Layout

```
backend/
  app.py        Flask app, static serving, season + race endpoints
  core.py       session loading & in-process cache, JSON conversion, colours
  metrics.py    every metric definition, in one place
  api_v2.py     the session-analysis API the UI runs on
  validate.py   cross-checks the API against FastF1
frontend/
  index.html
  css/          tokens · base · components  (design system)
  js/
    main.js     shell: contexts, picker, contextual navigation, router
    charts/     the canvas chart engine and every renderer
    ui/         ChartCard, controls, tables, states
    views/      one module per section
    export/     social.js  the shared branded frame, CSV, downloads
                tableImage.js  tables re-drawn for export, with pagination
cache/          FastF1's local data cache (auto-created)
```

## Performance

One session load feeds many analyses. The backend keeps loaded sessions and
computed payloads in memory; the client caches every payload per URL. Changing a
filter, re-sorting a table or switching between drivers and teams is pure client
work and never another request.

## Notes

- **Internet required.** The first load of a session downloads timing data
  (~10–30 s); after that it is cached in `cache/` and opens instantly.
- Rich data is available from roughly **2018** onward.
- **VPN warning:** F1's timing CDN blocks VPN / datacenter IPs with a 403.
  Standings and results come from a different source and always work, but lap
  and telemetry data may fail while a VPN is on.
