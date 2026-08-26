# Phase 3 — synchronised range, playback 4×, race context

## The shared range

One visible-distance window is shared by every telemetry channel, the track map
and playback. It lives on the workspace's `sync` object — the same object that
already carried the shared cursor — as `sync.range = [d0, d1]` in metres of the
reference lap, with `sync.rangeDomain` remembering the lap distance it was
measured against.

```
telemetryController  (owns sync, survives workspace re-mounts)
        |
sync.range  <-------------------------------+
        |                                   |
telemetryWorkspace   setRange() / currentRange()
        |                                   |
chart specs    range: currentRange  --------+   (read at DRAW time)
        |
charts/engine  emits onZoom / onPan intents upward
```

No chart instance holds a zoom state. A chart emits an *intent* — "narrow by
this factor about this fraction of the plot", "pan by this fraction" — and the
workspace decides what that means. Every chart then re-reads `currentRange()`
on its next draw. Because the spec reads the range through a getter rather than
a captured value, `Chart.toPNG()` and `Chart.render()` inherit the current zoom
with no extra plumbing.

Speed is not a master chart: the traces card is currently the only surface that
emits range intents, but nothing in the engine or the range model privileges it.

### No feedback loop

Two things prevent chart A to controller to chart B recursion:

- `setRange` compares against the current window and returns early when the
  change is below 0.01 m, so a re-render that produces an identical range is a
  no-op.
- `normalizeRange` is idempotent — normalising an already-valid range returns
  it unchanged — which is asserted directly in the range tests.

An `applyingRange` flag additionally makes `setRange` non-reentrant.

## Zoom

| Input | Behaviour |
|---|---|
| Wheel / trackpad over the plot | Zoom about the pointer; the distance under the cursor stays under the cursor |
| Ctrl + wheel (trackpad pinch) | Same gesture, larger step |
| `+` / `-` buttons | Zoom by `ZOOM_STEP` (1.6) about the centre |
| Reset button | Back to the full lap |

**Page scrolling is never taken away.** Before capturing a wheel event the
engine asks the spec whether the gesture would change anything (`probe: true`).
When the answer is no — showing the whole lap and being asked to zoom out —
the event is left alone and the page scrolls. Wheel events outside the plot
rect (axis gutters, legend, margins) are never captured either, so there is
always a strip to scroll over.

### Limits

`MIN_VISIBLE_M = 40`. The telemetry grid is 600 points across a lap of roughly
5 km, i.e. one sample per ~8 m; 40 m keeps at least five real samples on screen.
Below that the line is interpolation rather than measurement. `normalizeRange`
guarantees `0 <= d0 < d1 <= lapDistance` for any input, widening a degenerate
window about its own centre rather than silently expanding it to the whole lap.

## Pan

Drag horizontally inside the plot. A press that moves less than 3 px is still a
click and reaches the hit test, so pressing to read a value keeps working; past
that threshold the drag consumes the pointer, the cursor becomes `grabbing`,
and the hover cursor stops chasing the pointer until release. Panning preserves
the window width exactly and stops at the lap boundaries rather than shrinking.

Touch: `touch-action: pan-y` keeps vertical page scrolling working. Pinch-zoom
is **not** implemented — the plus/minus/reset buttons are the touch and keyboard
path, which is the documented fallback rather than a half-working gesture.

## Cursor policy

A cursor outside a newly zoomed window **clamps to the nearest visible edge**.
It stays a real sample, and which end you arrived at is visible. Changing the
range never changes the selected or reference laps.

## Map

The map stays the whole circuit — it is the spatial context that says *where*
the zoomed window is, so cropping it would remove the thing it is there to
provide. The active window is shown by fading the rest of the lap to 22 % and
marking the two boundary points. This is an opacity overlay, so dominance and
speed colouring underneath are untouched.

## Playback

`0.5x / 1x / 2x / 4x`. Progression is time-based and always was
(`t += elapsed * speed`), so 4x is a multiplier rather than a second engine and
a dropped frame costs a drawn position, never a step of progress. Measured:
2 s of wall clock advances 1.8 s at 1x and 7.3 s at 4x.

**Playback plays the visible window.** Zoomed to a sector, the clock shows that
sector's duration and playback stops at its edge instead of running on
invisibly outside the chart. The scrubber spans the active window, so dragging
inside a 600 m zoom is as controllable as dragging across a whole lap. Reset
restores full-lap playback.

Changing the range while playing **pauses** playback and brings the cursor into
the new window — the alternative, continuing to play a window the user is
actively redefining, has no predictable meaning.

## Race context

Only for Race and Sprint sessions. `metrics.race_context(lap_row, session_code)`
reads **one lap of one driver** and returns lap-level flags.

| Field | Source |
|---|---|
| `sc`, `vsc`, `red`, `yellow` | `Laps.TrackStatus` digits (4 / 6,7 / 5 / 2) |
| `pitIn`, `pitOut` | presence of `Laps.PitInTime` / `Laps.PitOutTime` |
| `granularity` | always `"lap"` |

### Why there are no bands on the distance axis

`Laps.TrackStatus` is a concatenation of the status messages seen during a lap —
`"146"` means the lap went green, then safety car, then VSC — with **no time or
distance offset attached**. The lap is known to have been affected; *where* is
not knowable from anything FastF1 exposes. A band drawn across part of the
distance axis would therefore have to invent its own start and end, and would
read as a measurement. So race context is rendered as a compact badge beside
the lap it belongs to, and the badge's tooltip says
"dato por vuelta, sin posición exacta en la vuelta".

`pitIn` means this lap ended in the pit lane. It is **not** a measured
stationary time and is not presented as one.

Retirements are not surfaced: only the retirement lap is knowable, and there is
no defensible way to place it within a lap's telemetry.

### Series-specific

Context is attached per series from that series' own session, on both request
paths. A 2026 VSC is not a fact about the 2024 lap beside it. Verified on the
real 2025 British GP: 147 SC laps, 105 VSC, 36 pit-in, 40 pit-out, and 18 laps
where two drivers' context differs from each other.

## Exports

- **PNG** re-renders through the same spec, so a zoomed chart exports zoomed,
  including the map's range highlight.
- **CSV stays the full selected telemetry** (600 points per series) regardless
  of zoom. A CSV that silently contained only the visible window would be
  indistinguishable from a full one once saved. A separate "export visible
  range" action is deferred rather than overloading the existing button.

## State persistence

The range is **session-local** and deliberately not in the `tc` URL parameter.
`tc` restores *what is being compared*, which is durable; a zoom window is a
transient reading position, and putting a pair of floats into the URL on every
wheel tick would churn history and make links fragile. `tc` restoration is
unchanged.

## Range across changes

| Change | Range |
|---|---|
| Channel enabled/disabled | preserved |
| Focus / hide | preserved |
| Reference switch | preserved |
| Workspace divider resize | preserved |
| Same circuit, +/-2 % measured lap length | preserved |
| Different circuit / event | reset to full lap |

The 2 % tolerance is the same circuit measured slightly differently between
sessions; beyond that the metres no longer mean the same place.

## Performance

Measured in the app, against warmed caches so no FastF1 loading contaminates
the numbers. Milliseconds, median / p95, one 1440x900 viewport.

Worst realistic case is 22 series across all ten channels on the full lap —
2334 px of canvas, 13,200 rendered points per channel.

| Operation | 2 series | 8 series | 22 series (all channels, full lap) |
|---|---|---|---|
| Workspace ready | 261 | 259 | 252 |
| Traces redraw | 1.3 / 2.6 | 3.1 / 8.0 | 11.2 / 14.9 |
| Map redraw | 0.9 / 2.3 | 0.9 / 1.7 | 0.9 / 1.4 |
| Wheel zoom | 1.9 / 2.4 | 2.8 / 9.5 | 4.6 / 13.2 |
| Drag pan | 2.0 / 2.3 | 2.6 / 6.4 | 4.5 / 12.6 |
| Channel toggle | 2.6 / 3.5 | 5.7 / 9.3 | 8.7 / 21.4 |
| Cursor move | 4.8 / 18.2 | 9.7 / 16.8 | 17.3 / 26.8 |

### The one defect found, and fixed

Cursor movement at 22 series cost 33.4 ms median against a traces redraw of
11.8 ms — three times the cost of the work it was supposed to be doing.

`Chart._onPointer` announced the hovered point through `spec.onActive`, which
in a synchronised workspace makes the owner redraw *every* chart including the
one the pointer is over, and then called `this.draw()` as well. Every mouse
move painted the same canvas twice.

The engine now compares a draw counter across the `onActive` call and redraws
only if the announcement did not already do it. It stays generic — the engine
still knows nothing about who is listening. Result: **33.4 ms to 17.3 ms
median, p95 46.2 to 26.8**, with the crosshair, HUD and readout unchanged.

### What remains

At 22 series with all ten channels enabled, cursor movement sits at 17.3 ms
median against a 16.7 ms frame budget, so the very worst configuration tracks
the pointer at roughly 55-60 fps rather than a locked 60. Every realistic
configuration — the four default channels, or fewer than 22 cars — is 5-11 ms.
The remaining cost is one legitimate redraw of a 2334 px canvas; removing it
would mean partial-region repainting, which is a chart-engine rewrite and is
not justified by these numbers.

Long tasks: one per workspace build (66-114 ms), which is the initial render
and card construction, not interaction. No long tasks during zoom, pan or
hover. The 22-car legend and HUD were not a problem at any size measured.

Zoom and pan issue no network requests and re-normalise nothing; they change a
two-number domain and redraw.

## Session cache capacity

`F1IH_SESSION_CACHE` default raised from **3 to 6**.

Measured resident cost of a telemetry-loaded session (Win32 working set):

| Session kind | Resident | DataFrames |
|---|---|---|
| Qualifying | ~80 MB | 110-118 MB |
| Race | ~160 MB | 190-198 MB |

A cap of 3 could not hold what the app now does. A three-season comparison
needs three sessions and the workspace the user is standing in needs a fourth,
so every cross-season render evicted a session it was about to want again —
observed directly: loading four sessions left `len(_SESSION_CACHE) == 3`.

6 covers reference + three historical seasons + the current session + one
spare. Worst case, all six being races, is ~1.1 GB resident against the 16 GB
of a CPU-basic Space; the usual qualifying mix is ~0.6 GB. The value stays
environment-configurable, and is now floored at 1 so a stray `0` cannot turn
caching off entirely.
