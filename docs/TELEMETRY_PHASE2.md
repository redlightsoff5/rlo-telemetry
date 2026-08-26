# Telemetry workspace: Phase 2

Phase 2 keeps the session-oriented application and the existing Canvas chart engine. It adds one workspace model that accepts either the current-session `GET /api/v2/telemetry` family or the cross-session `POST /api/v2/telemetry/compare` response.

## Selection and identity

The current session remains the default. `+ Añadir vuelta histórica` fixes the event to the current `eventKey` and lets the user choose season, session, driver, and `fastest`, `representative`, or `manual` lap selection. Historical lap catalogues show validity, compound, and exclusion metadata supplied by the API.

Every interaction uses the resolved Phase 1 series ID (`year:eventKey:round:session:driver:lap`). Driver abbreviations are labels only. Reference, focus, hide, hover, map markers, summaries, and exports therefore distinguish the same driver across seasons.

The selector displays the lap the backend actually resolved, not the one the
client predicted. The catalogue lets the client guess `fastest` by lap time, but
the service resolves it through FastF1's `pick_fastest`, which prefers an
accurate lap and can legitimately land elsewhere — at Silverstone 2026 Q that is
lap 5 (1:33.025), not the quicker-but-inaccurate lap 8 (1:32.888). Showing the
prediction would advertise a lap the analysis never used and would build series
IDs that no longer match the ones focus and hide hold, so every successful
response is keyed back to its source and corrects the selector. A manual lap is
already explicit and is never overridden.

The existing `tc` URL payload stores canonical `LapRef` objects. A comparison is retained on refresh when any selected source belongs to the current workspace session, including when a historical source is the explicit reference.

## Request adapter

Purely current-session selections keep the existing GET path. The presence of any external season/session selects the POST comparison path. Both responses pass through `telemetryModel.js` and reach `telemetryWorkspace.js` in the same shape. A monotonically increasing request token prevents an older response from replacing a newer selection.

## Workspace behavior

Desktop defaults to 65% traces and 35% map. The divider is draggable, has minimum widths, persists locally, and can be reset. At 1100px and below, the map moves before the trace stack so spatial context is not buried by optional channels.

Speed and delta are always present. Throttle and brake are enabled by default; gear, RPM, DRS, longitudinal/lateral acceleration, and driving phase are optional. Channel availability is counted per series, and absent values remain absent. Driving phase is rendered as the backend's discrete pedal-state classification, not as power-unit deployment.

`GET /api/v2/lapcompare` now returns `phase` as well, using the same
`DRIVING_STATE` thresholds and the same priority (braking, full throttle,
coasting, partial throttle) as the comparison service. Without it the workspace
offered Fase for a historical comparison and greyed it out for the current
session — the same question answered two different ways depending on how the
selection happened to be routed.

The map subject is independent of the telemetry reference for driver-specific modes. Its series and mode persist locally across reference recalculation. Dominance remains collective and disables the subject control. Continuous map modes show numerical endpoints and units.

## Exports

Canvas legends use the full series label — driver, season, session where it
differs, and lap — plus the dash pattern. The legend is what survives into a
PNG, where none of the surrounding DOM travels with it, so it has to carry the
lap on its own. Telemetry CSV rows include `series_id`, `year`, `event`, `session`, `driver`, `lap`, and `selection_rule` before channel values. Optional missing samples export as empty values, never fabricated zeroes.

## Compatibility and loading

The Phase 1 compatibility result is passed through unchanged. `warning`/`caution` results produce a normalized-layout notice; rejected layouts are not rendered because the backend request fails explicitly. Historical loads retain the previous data, identify requested years/sessions, suppress duplicate submission, and ignore stale responses. No fake percentage is shown.

## Phase 3 attachment points

- Add a shared visible-distance range to the sync object created by `telemetryController.js`; consume it in the existing Canvas specs in `telemetryWorkspace.js` for zoom, pan, and reset.
- Add 4x to the transport speed options and test frame skipping in the existing playback loop.
- Extend the canonical workspace model with race-event markers, then render the same marker collection in trace overlays and `trackmap.js`.

These changes should continue to use stable series IDs and must not fork the current-session and historical render paths.
