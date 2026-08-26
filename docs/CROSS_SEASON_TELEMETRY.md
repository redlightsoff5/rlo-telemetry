# Cross-season telemetry comparison (Phase 1)

Phase 1 adds an architectural comparison path without changing the current
telemetry selector, charts, workspace layout, delta definition, or dominance
definition. The existing same-session GET endpoints remain in service.

## Session identity

```text
SessionRef {
  year,
  eventKey,
  round?,
  session
}
```

- `year` is the championship season.
- `eventKey` is the lowercase ASCII slug of the circuit location published by
  FastF1, for example `zandvoort`, `silverstone`, or `spa-francorchamps`.
  Event-name and official-event-name slugs are accepted as lookup aliases, but
  responses always return the canonical location key where FastF1 provides one.
- `round` is the actual round in that season. It is optional in a request. If it
  is absent, the service resolves it from `(year, eventKey)` using the season
  schedule. If supplied, the loaded event must still match `eventKey`.
- `session` uses the existing canonical codes: `FP1`, `FP2`, `FP3`, `Q`, `SQ`,
  `S`, or `R`. Existing FastF1 names such as `Qualifying` and `Race` are accepted
  and normalized.

Round is deliberately not event identity. A circuit can be round 5 in one
season and round 15 in another without becoming a different event.

## Lap identity and selection

```text
LapRef {
  sessionRef,
  driver,
  lapNumber?,
  selectionRule
}
```

The HTTP contract also accepts the `SessionRef` fields flattened into the
`LapRef` object.

- `fastest` preserves the current fastest-lap behavior.
- `representative` applies the canonical session-aware `clean_laps` filter and
  picks the quickest retained lap. This matches the current UI label “Mejor
  representativa”.
- `manual` requires `lapNumber` and resolves that exact driver lap. A missing
  manual lap returns `manual_lap_not_found`; it never falls back to fastest.

The first resolved lap is always the explicit reference. Request order is not
re-sorted by lap time.

## POST contract

`POST /api/v2/telemetry/compare`

```json
{
  "reference": {
    "year": 2026,
    "eventKey": "zandvoort",
    "session": "Q",
    "driver": "ALO",
    "selectionRule": "fastest"
  },
  "comparisons": [
    {
      "year": 2025,
      "eventKey": "zandvoort",
      "session": "Q",
      "driver": "ALO",
      "selectionRule": "fastest"
    },
    {
      "year": 2024,
      "eventKey": "zandvoort",
      "session": "Q",
      "driver": "VER",
      "selectionRule": "manual",
      "lapNumber": 18
    }
  ]
}
```

There must be at least two and at most 22 requested series. The POST result is
cached by the complete normalized request, including every year, round,
session, driver, selection rule and manual lap number.

The response contains:

- `referenceSeriesId` and a full `reference.source` object;
- `series[]`, ordered with the reference first;
- a stable ID such as `2025:zandvoort:r15:Q:ALO:24` for every series;
- full season, event, round, session, driver, team, lap and selection metadata;
- a 600-point distance grid based on the explicit reference lap;
- elapsed time, current v2 delta, available telemetry channels, derived
  acceleration where defensible, and optional power phase;
- `channelAvailability` per series and an aggregate availability index;
- current adaptive, time-based mini-sector dominance in `dominance`;
- reference-session corners and sector boundaries;
- explicit exclusions, compatibility evidence, methodology and performance
  instrumentation.

Validation errors use:

```json
{
  "error": "Human-readable message",
  "code": "stable_machine_code",
  "details": {}
}
```

## Distance and delta

The service calls the current canonical `resample_by_distance` primitive at 600
points. Each source lap is normalized by fraction completed and displayed over
the measured distance of the explicit reference lap. Differing source sample
frequencies do not change the output grid.

Sector boundaries are derived from the **explicit reference lap's own** sector
times, interpolated onto that lap's own trace — never from the session's fastest
lap. `api_v2._sector_bounds` was aligned to the same rule so the GET and POST
paths cannot disagree about where a sector ends. On 2026 British GP qualifying,
referencing LEC's lap 17 instead of the session-fastest ANT lap 18 moves the S1
divider by 4.3 m; before the alignment the GET path drew ANT's dividers across
LEC's channels.

`Time` is converted to elapsed time from each source trace's first sample before
cross-session subtraction. This is required because absolute session clocks are
not comparable between sessions. The delta is always:

```text
source elapsed time - explicit reference elapsed time
```

The reference final delta is therefore zero. Missing channel values are never
replaced with zero. Telemetry is rejected if it starts so far after the origin
that normalization would require inventing a material prefix.

## Circuit and layout compatibility

Compatibility is conservative and evidence-based:

1. Canonical event location keys must match. Different events are rejected.
2. If a request supplies a round, the loaded event must match its `eventKey`.
3. Measured lap lengths within 0.5% are accepted.
4. A difference above 0.5% and up to 5% is accepted with a warning and explicit
   ratios; normalization is reported.
5. A difference above 5% is treated as a clearly incompatible layout and
   rejected.
6. Missing or changed corner metadata produces a warning. The reference
   session's geometry is used for positioning.

FastF1 does not expose a universal stable layout version. The service therefore
does not claim exact layout identity from event name alone.

## Missing channels and phase

`Distance` and `Time` are fundamental. A non-reference series without them is
reported in `excluded`; a reference without them is an explicit error.

Speed, throttle, brake, gear, RPM, DRS, position, longitudinal acceleration,
lateral acceleration and phase carry individual availability objects. A missing
optional channel does not invalidate an otherwise comparable lap, and its array
is omitted rather than filled with zeros.

Power phase is exposed only when the current telemetry-quality checks accept
both throttle and brake. It uses the current `DRIVING_STATE` thresholds and
priority: braking, full throttle, coasting, partial throttle. It is marked as
derived and is not wired into the UI during Phase 1.

## Caching and performance

The service deduplicates SessionRefs before loading, so several drivers or laps
from the same session produce one `load_session` call per request. Each series is
resampled exactly once: `_resampled_channels` returns the shared resampling
alongside the channels and availability, so elapsed time and lap distance reuse
that result instead of interpolating every channel a second time. The existing
session LRU key is `year|round|session`; the POST result cache additionally
includes all LapRef fields.

`performance` reports requested lap references, unique sessions, session-load
calls, process-cache hits/upgrades, schedule-cache hits, round-resolution
sources, processing time and result-cache hits. “sessionsLoaded” means a miss
or upgrade in the in-process Session cache; FastF1's own disk cache may still
make that load local.

## Frontend integration boundary

`frontend/js/telemetryState.js` owns canonical comparison identity and URL
serialization. `api.telemetryComparison(payload)` is the minimal developer path
to this endpoint. The current selector and workspace intentionally continue to
use `/api/v2/lapcompare`, `/api/v2/dominance`, and `/api/v2/liftcoast` until the
historical selector is designed in Phase 2.
