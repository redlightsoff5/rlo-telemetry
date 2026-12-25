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
| FP1 / FP2 / FP3 | Resumen · Ritmo · Sectores y velocidad · Telemetría · Energía · Neumáticos |
| Qualifying / Sprint Qualifying | Resumen · Ritmo · Sectores y velocidad · Telemetría · Energía · Neumáticos |
| Race / Sprint | Resumen · Carrera · Estrategia · Ritmo · Sectores y velocidad · Telemetría · Energía |

**Energía** only appears from 2026 onward. The model transcribes one rule set,
and a 2025 car has a different power unit, a different Energy Store window and
no 350 kW MGU-K — so offering the tab for it would promise an analysis the
backend correctly refuses to give.

A practice session never shows race-only tools, and a race never offers the
practice long-run projection — the tab simply isn't there, so nothing ever says
"load a race to use this".

**TEMPORADA** — the calendar, and once a season has started the championship standings, the title calculator, the development
race, driver head-to-heads, the form ranking and the season summary.

A season that has not started (2027 today) shows its calendar: every session with
its time in the reader's own zone, a countdown to the next one, and a way into the
last race run at the same circuit. The calendar comes from FastF1, then OpenF1,
then `backend/data/calendar_2027.json`, so it is there even when both are not.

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

In practice the section opens on **Race pace**: the race runs of the session ranked
by driver or by team, for one tyre at a time. A run is the longest stretch of a
stint, of five laps or more, that stays within 1.75 % of its own median. Laps
deleted for track limits or run under a distant yellow count when their time fits;
a lap lost to traffic is left out; a cool-down lap ends the run. Every run opens to
show each lap and why it counts or not, and a press on a lap changes the answer.

**Sectores y velocidad** — an interactive sector matrix with the theoretical
ideal lap, per-sector consistency in the same three-mark form, a timing table in
two deliberately separate modes (one lap per row, or session bests flagged as
coming from different laps), a speed ranking, speed consistency per measurement
point, full-throttle share, and a speed profile plotting real km/h against real
km/h — average lap speed against speed-trap speed — that is explicit about *not*
measuring downforce.

**Telemetría** — opens on the two quickest laps, with a plain reading of where one
beats the other: the gap, the sectors, the corners that decide it. A press on a
corner zooms the charts to it. The charts show the essential channels first;
Detailed and Custom add the rest. Drag across them to zoom, or pinch on a phone.
It takes from one car to the whole grid, resampled onto a shared
fraction-of-lap grid so the delta at the line equals the real lap-time
difference. Selection is explicit: a searchable reference, a searchable
multi-select for the field, and a lap rule per car (fastest, best representative,
or a specific lap). Past a handful of cars the ones not in focus recede to a low
opacity rather than being thrown away. Corner markers and sector boundaries run
through every channel. Track maps colour the circuit by mini-sector dominance —
every mini-sector belongs to exactly one driver, decided on transit time at full
precision, with no tie threshold — by speed, or by where time is gained and
lost.

**Energía** — how each car manages the 4 MJ window the regulations give it.
Nothing in this section is measured: the public feed publishes no state of
charge, no MGU-K power, no ICE torque and no friction/regen split, so every
number is modelled — and the section is built so a reader cannot mistake one for
the other.

The *regulation* is not an estimate. Article C5.2.8 makes the deployment ceiling
a closed-form function of car speed, and the speed is measured, so "the ceiling
here was 200 kW, not 350" is exact. It is drawn behind the estimate and labelled
OFICIAL. The *state of charge* never appears as a bare line: it carries a band,
and when the constraints do not pin its absolute level the chart shows the
relative trace, dashed, and says so. A lap the model cannot defend produces no
numbers at all — a card that names the check that failed, and stops.

The section is split into tabs: Summary, On track, Balance, Lap by lap (races), All
drivers, Model and Rules. Two cars are only said to differ when the gap is larger
than the model's own margin. Rules also lists what the 2027 regulations change; 2027
laps are not estimated, because the speed curves that apply are not public.

Between them they hold the regulation card, a summary per car, the SoC and MGU-K
traces with the envelope behind them, the energy waterfall, the recovery
breakdown by source, the circuit coloured by energy state and by clipping, the
per-sector table, the session rankings, the management fingerprint, and — in a
race — lap-by-lap evolution through a stint. Methodology, calibrated parameters
and the full accuracy report are in [docs/MODELO_ENERGETICO.md](docs/MODELO_ENERGETICO.md).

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
- **Nothing renders unsigned.** `@RedLightsOff5` is applied by the renderer, not
  by the thing being rendered: the chart engine draws it after the spec has had
  the canvas, so a new chart cannot forget it and no chart can turn it off. A
  card with no canvas — a table, an empty state — gets it in the footer by
  default. `frontend/tests/watermark.html` drives every component through every
  output size and fails if any of them comes back unmarked.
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

## Where session data comes from

Formula 1's timing server now refuses anonymous requests, so a session that is not
already saved in `cache/` needs one of two sources:

1. **F1 directly, with your F1 account** (any year, every session). Needs
   FastF1 3.9 or later and a one-time sign-in on the machine that runs the app:

   ```bat
   .venv\Scripts\python -m fastf1 auth f1tv --authenticate --method browser
   ```

   The token lasts about four days and cannot be refreshed; sign in again when it
   expires. It is stored in your user profile, never in this repository. If the
   `F1_USERNAME` and `F1_PASSWORD` environment variables are set instead,
   FastF1 signs in by itself, so do not set them on a public server.
2. **OpenF1** (2023 onwards, no account). Used automatically for whatever F1
   would not give, which is everything when you are not signed in. This is what the
   public website runs on. Set `F1IH_OPENF1=0` to switch it off.

   **While any F1 session is live**, OpenF1 refuses every request without a paid
   key, past seasons included, until that session ends. Sessions the app has
   already opened keep working through it (their answers are kept in
   `cache/openf1/`); one it has never opened says that a session is live and
   opens once it ends.

The sources are tried in that order for each session. The app never asks for F1
credentials on the console: without a stored token or those two variables it
simply falls back to OpenF1.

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

`backend/validate_driving.py` does the same for the driving-state metrics, and
`backend/validate_energy.py` for the energy model — 194 checks: twelve synthetic
laps with a known answer, every regulatory constraint re-checked against the
published output, and the uncertainty band measured rather than asserted.

`backend/energy_validation.py` asks the different question — whether the energy
model is good enough to publish — across six circuits and twelve sessions, and
answers it with a recommendation rather than a pass. It currently says **NOT
READY** for absolute state of charge, and [docs/VALIDACION_FASE2.md](docs/VALIDACION_FASE2.md)
says why: recovery, the regulatory taper and clipping are defensible; the
ICE/MGU-K split is not identified, so the absolute level is withheld by the
confidence gate rather than shown with a caveat.

```bat
.venv\Scripts\python backendalidate_energy.py
```

The watermark matrix is a browser test, because a watermark is only real if it
was actually painted: open `/tests/watermark.html` with the app running. It
wraps the canvas text calls, follows composition through `drawImage`, and checks
20 component types against 6 output sizes.

## Layout

```
backend/
  app.py        Flask app, static serving, season + race endpoints
  core.py       session loading & in-process cache, JSON conversion, colours
  metrics.py    every metric definition, in one place
  season_calendar.py    every season's calendar, from three sources in turn
  data/                 the bundled 2027 calendar
  regulatory_energy.py  the 2026 energy envelope per session, and the 2027 changes
  energy.py     the estimated energy model: dynamics, ICE, MGU-K, ES, states
  api_v2.py     the session-analysis API the UI runs on
  validate.py   cross-checks the API against FastF1
  validate_energy.py  synthetic laps, regulatory checks, cross-validation
  energy_validation.py  is it fit to publish? six circuits, one recommendation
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
  tests/        watermark.html  every component x every output size
docs/
  MODELO_ENERGETICO.md  methodology, calibration, validation, uncertainty
  VALIDACION_FASE2.md   cross-circuit validation and the release recommendation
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
