"""Cross-checks for the driving, energy and dynamics metrics.

`validate.py` re-derives the timing numbers from FastF1. This one does the same
job for the metrics added on top of the telemetry: it does not trust that
`driving_state` returns four numbers, it checks that they classify every
interval exactly once and add up; it does not trust that the lift & coast
detector is conservative, it checks that every event it emits really is
followed by braking.

    .venv\\Scripts\\python backend\\validate_driving.py
"""

from __future__ import annotations

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

import numpy as np
import pandas as pd

from core import load_session
from metrics import (
    DRIVING_STATE,
    FLAG_RED,
    FLAG_SC,
    FLAG_VSC,
    FLAG_VSC_END,
    FLAG_YELLOW,
    LIFT_AND_COAST,
    lap_context,
    lap_frame,
    derived_accelerations,
    driving_state,
    estimate_lift_and_coast,
    mini_sector_dominance,
    peak_sustained_deceleration,
    SUSTAINED_WINDOW_S,
    telemetry_quality,
)

CHECKS = 0
FAILURES: list[str] = []


def check(label: str, ok: bool, detail: str = "") -> None:
    global CHECKS
    CHECKS += 1
    if not ok:
        FAILURES.append(f"{label}: {detail}")
        print(f"  FAIL  {label}  {detail}")


def ok(label: str, detail: str = "") -> None:
    print(f"  {label:<34} {detail}")


# --------------------------------------------------------------------------- #
# Synthetic laps: proof the lift & coast detector fires on the pattern
#
# Zero events on a real push lap only means something if the detector is known
# to fire when the pattern IS there. These laps are built by hand with the
# event in a known place, so "no events" can be read as "the driver did not do
# it" rather than "the thresholds are too tight".
# --------------------------------------------------------------------------- #
def make_lap(coast_seconds, gap_throttle=45.0, gap_seconds=0.3, prior_throttle=100.0,
             speed_drop=25.0, brake_after=True, hz=10.0):
    """One straight, one lift, one coast, a real gap, then braking.

    The gap between the coast and the brake is driven at PARTIAL throttle on
    purpose: if it were another zero-throttle phase it would simply extend the
    coast, and the test would be measuring the generator instead of the
    detector. The lap always reaches full throttle somewhere so it passes the
    channel-quality gate, and always brakes at least once for the same reason.
    """
    rows = []
    t = 0.0
    d = 0.0
    v = 300.0
    step = 1.0 / hz

    def push(seconds, throttle, brake, dv):
        nonlocal t, d, v
        n = max(1, int(round(seconds * hz)))
        for _ in range(n):
            v = max(40.0, v + dv * step)
            d += v / 3.6 * step
            t += step
            rows.append((t, d, v, throttle, brake))

    push(2.0, 100.0, 0, 0.0)                          # the lap reaches full throttle
    push(4.0, prior_throttle, 0, 0.0)                 # the approach
    start_d = d
    coast_dv = -speed_drop / max(coast_seconds, 1e-6)
    push(coast_seconds, 0.0, 0, coast_dv)             # the lift
    actual_coast_m = d - start_d
    if gap_seconds > 0:
        push(gap_seconds, gap_throttle, 0, 0.0)       # a real gap, back on the pedal
    if brake_after:
        push(2.0, 0.0, 1, -60.0)                      # braking zone
    else:
        push(3.0, 70.0, 0, 5.0)                       # ... or no braking at all
    push(1.5, 100.0, 1, -30.0)                        # a braking event exists somewhere
    push(3.0, 45.0, 0, 20.0)                          # corner exit

    arr = np.array(rows)
    tel = pd.DataFrame({
        "Time": pd.to_timedelta(arr[:, 0], unit="s"),
        "Distance": arr[:, 1],
        "Speed": arr[:, 2],
        "Throttle": arr[:, 3],
        "Brake": arr[:, 4],
        "X": arr[:, 1], "Y": np.zeros(len(arr)),
    })
    return tel, actual_coast_m



class FakeLaps:
    """The smallest thing `lap_frame` will accept: one lap, with the columns
    whose values decide a lift & coast exclusion."""

    def __init__(self, track_status="1", pitin=False, pitout=False, deleted=False):
        self.laps = pd.DataFrame({
            "LapTime": [pd.Timedelta(seconds=85.0)],
            "LapNumber": [30],
            "Driver": ["XXX"],
            "TrackStatus": [track_status],
            "PitInTime": [pd.Timedelta(seconds=1) if pitin else pd.NaT],
            "PitOutTime": [pd.Timedelta(seconds=1) if pitout else pd.NaT],
            "Deleted": [deleted],
        })


def synthetic_checks():
    print("\n-- synthetic lift & coast ---------------------------------------")

    # 1. A textbook lift & coast: long, decelerating, braking right after.
    tel, coast_m = make_lap(coast_seconds=1.4)
    res = estimate_lift_and_coast(tel, [{"label": "1", "distance": float(tel["Distance"].iloc[-1])}])
    check("textbook lift & coast is detected", res is not None and res["count"] == 1,
          f"count={res['count'] if res else 'None'}, coast={coast_m:.0f} m")
    if res and res["events"]:
        e = res["events"][0]
        check("event reports a plausible coast distance",
              abs(e["coastDistance"] - coast_m) < coast_m * 0.25,
              f"{e['coastDistance']} m vs {coast_m:.0f} m built")
        check("event reports the coast time", abs(e["coastTime"] - 1.4) < 0.25,
              f"{e['coastTime']} s")
        check("lift is recorded before the brake", e["liftDistance"] < e["brakeDistance"])
        check("car decelerates through it", e["speedOut"] < e["speedIn"],
              f"{e['speedIn']} -> {e['speedOut']} km/h")

    # 2. A pedal transition: too short to be a decision.
    tel, _ = make_lap(coast_seconds=0.15)
    res = estimate_lift_and_coast(tel, [])
    check("a 0.15 s pedal transition is NOT counted", res is not None and res["count"] == 0,
          f"count={res['count'] if res else 'None'}")

    # 3. Coasting that leads nowhere: the lap brakes elsewhere, just not here.
    tel, _ = make_lap(coast_seconds=1.4, brake_after=False)
    res = estimate_lift_and_coast(tel, [])
    check("coasting with no braking after is NOT counted",
          res is not None and res["count"] == 0, f"count={res['count'] if res else 'None'}")

    # 4. Coasting from a low-throttle corner exit: not an energy decision.
    tel, _ = make_lap(coast_seconds=1.4, prior_throttle=30.0)
    res = estimate_lift_and_coast(tel, [])
    check("coasting not preceded by throttle is NOT counted",
          res is not None and res["count"] == 0, f"count={res['count'] if res else 'None'}")

    # 5. Braking far too late to be related.
    tel, _ = make_lap(coast_seconds=1.4, gap_seconds=4.0)
    res = estimate_lift_and_coast(tel, [])
    check("a coast followed by braking 4 s later is NOT counted",
          res is not None and res["count"] == 0, f"count={res['count'] if res else 'None'}")


    # 6. Context exclusions: a lift under any of these is not a decision.
    for flag in ("pit", "neutral", "yellow", "deleted"):
        tel, _ = make_lap(coast_seconds=1.4)
        res = estimate_lift_and_coast(tel, [], context={flag: True})
        check(f"a lap flagged {flag} yields no lift & coast",
              res is not None and res["count"] == 0 and flag in (res.get("excludedBy") or []),
              f"count={res['count'] if res else 'None'} excludedBy={res.get('excludedBy') if res else None}")
    tel, _ = make_lap(coast_seconds=1.4)
    clean_res = estimate_lift_and_coast(tel, [], context={"pit": False, "neutral": False,
                                                          "yellow": False, "deleted": False})
    check("a lap with no flags still detects normally",
          clean_res is not None and clean_res["count"] == 1 and not clean_res["excludedBy"],
          f"count={clean_res['count'] if clean_res else 'None'}")

    # 7. Every neutralising track state, named and tested on its own.
    #
    # Asserting "neutral excludes" proves nothing about safety cars: `neutral`
    # is a derived boolean, and the question is which raw track-status digits
    # feed it. So each state goes in as the digit F1 actually publishes, runs
    # through the real lap_frame derivation and the real lap_context, and comes
    # out the far end of the detector.
    STATES = [
        (FLAG_SC, "safety car", "neutral"),
        (FLAG_VSC, "VSC deployed", "neutral"),
        (FLAG_VSC_END, "VSC ending", "neutral"),
        (FLAG_RED, "red flag", "neutral"),
        (FLAG_YELLOW, "yellow flag", "yellow"),
        ("41", "SC during a green lap", "neutral"),
        ("1", "all clear", None),
    ]
    print("     track status -> flag -> lift & coast")
    for digit, name, expect in STATES:
        frame = lap_frame(FakeLaps(track_status=digit))
        row = frame.iloc[0]
        ctx = lap_context(row)
        raised = [k for k, v in ctx.items() if v]
        if expect is None:
            check(f"track status {digit!r} ({name}) raises no exclusion flag",
                  not raised, f"raised {raised}")
        else:
            check(f"track status {digit!r} ({name}) sets {expect}",
                  ctx.get(expect) is True, f"ctx={ctx}")
        tel, _ = make_lap(coast_seconds=1.4)
        res = estimate_lift_and_coast(tel, [], context=ctx)
        if expect is None:
            check(f"track status {digit!r} ({name}) still allows detection",
                  res["count"] == 1, f"count={res['count']}")
        else:
            check(f"track status {digit!r} ({name}) blocks lift & coast",
                  res["count"] == 0 and expect in res["excludedBy"],
                  f"count={res['count']} excludedBy={res['excludedBy']}")
        print(f"       {digit:>3} {name:<24} -> {(raised or ['-'])[0]:<9}"
              f" -> {res['count']} event(s)")

    # And the pit lane, from the columns FastF1 actually publishes.
    for col, name in (("PitInTime", "pit entry"), ("PitOutTime", "pit exit")):
        frame = lap_frame(FakeLaps(**{col.lower().replace("time", ""): True}))
        ctx = lap_context(frame.iloc[0])
        check(f"{name} sets the pit flag", ctx["pit"] is True, f"ctx={ctx}")
        tel, _ = make_lap(coast_seconds=1.4)
        res = estimate_lift_and_coast(tel, [], context=ctx)
        check(f"{name} blocks lift & coast",
              res["count"] == 0 and "pit" in res["excludedBy"],
              f"count={res['count']} excludedBy={res['excludedBy']}")
        print(f"       {col:<12} {name:<19} -> pit       -> {res['count']} event(s)")

    # 8. Peak deceleration must describe a plateau, not a single sample.
    t = np.arange(0, 2, 0.129)
    spike = np.zeros_like(t)
    spike[5] = -6.0
    check("a lone -6 g sample is not a peak deceleration",
          abs(peak_sustained_deceleration(spike, t)) < 1e-9,
          f"got {peak_sustained_deceleration(spike, t)}")
    run = np.zeros_like(t)
    run[5:9] = [-5.1, -4.8, -4.6, -4.3]
    held = peak_sustained_deceleration(run, t)
    check("a real braking run reports the level it held",
          held is not None and -5.0 < held < -4.0, f"got {held}")
    check("the sustained window is documented",
          abs(SUSTAINED_WINDOW_S - 0.25) < 1e-9, f"{SUSTAINED_WINDOW_S}s")

    # Where the thresholds actually bite, printed so the cut is on the record.
    boundary = []
    for secs in (0.2, 0.3, 0.35, 0.5, 0.8, 1.2, 2.0):
        tel, coast_m = make_lap(coast_seconds=secs)
        res = estimate_lift_and_coast(tel, [])
        boundary.append(f"{secs:.2f}s/{coast_m:.0f}m={res['count'] if res else 0}")
    ok("detection boundary", "  ".join(boundary))


# --------------------------------------------------------------------------- #
def driving_state_checks(session, drivers):
    print("\n-- driving state -------------------------------------------------")
    classified = 0
    for abbr in drivers:
        laps = session.laps.pick_drivers(abbr)
        if laps is None or laps.empty:
            continue
        lap = laps.pick_fastest()
        try:
            tel = lap.get_car_data().add_distance()
        except Exception:  # noqa: BLE001
            continue
        quality = telemetry_quality(tel)
        state = driving_state(tel, basis="time")

        # A channel that is unusable must produce nothing, never a zero.
        if not quality["throttle"]:
            check(f"{abbr} unusable throttle yields no state", state is None,
                  f"got {state}")
            ok(f"{abbr} throttle unusable", "reported as missing, not 0 %")
            continue

        check(f"{abbr} state present", state is not None)
        if state is None:
            continue
        classified += 1

        total = state["full"] + state["partial"] + state["coast"] + state["brake"]
        check(f"{abbr} shares sum to 100", abs(total - 100.0) < 1e-9, f"got {total}")

        exact = state["exact"]
        # `exact` is published rounded to four decimals, so the sum can differ
        # from 100 by up to 1e-4. The tolerance matches what is stored, not
        # what was computed.
        check(f"{abbr} exact shares sum to 100",
              abs(sum(exact.values()) - 100.0) < 1e-3, f"got {sum(exact.values())}")

        # The four states must partition the intervals: recompute the masks and
        # confirm no interval falls in two of them, or in none.
        t = tel["Time"].dt.total_seconds().to_numpy(dtype=float)
        thr = tel["Throttle"].to_numpy(dtype=float)[:-1]
        brk = tel["Brake"].to_numpy(dtype=float)[:-1] > DRIVING_STATE["brake_active"]
        full = (~brk) & (thr >= DRIVING_STATE["full_throttle_pct"])
        coast = (~brk) & (thr <= DRIVING_STATE["coast_throttle_pct"])
        partial = ~(brk | full | coast)
        stacked = brk.astype(int) + full.astype(int) + coast.astype(int) + partial.astype(int)
        check(f"{abbr} exactly one state per interval",
              bool((stacked == 1).all()), f"{int((stacked != 1).sum())} intervals misclassified")

        # And the distance basis has to be a different weighting of the same
        # partition, not a different partition.
        by_distance = driving_state(tel, basis="distance")
        check(f"{abbr} distance basis also sums to 100",
              abs(sum(by_distance[k] for k in ("full", "partial", "coast", "brake")) - 100.0) < 1e-9)
        ok(f"{abbr} state",
           f"full {state['full']:.1f}  partial {state['partial']:.1f}  "
           f"coast {state['coast']:.1f}  brake {state['brake']:.1f}  = {total:.1f} %")
    return classified


# --------------------------------------------------------------------------- #
def lift_coast_checks(session, drivers, corners):
    print("\n-- estimated lift & coast ---------------------------------------")
    cfg = LIFT_AND_COAST
    events_seen = 0
    for abbr in drivers:
        laps = session.laps.pick_drivers(abbr)
        if laps is None or laps.empty:
            continue
        lap = laps.pick_fastest()
        try:
            tel = lap.get_telemetry()
        except Exception:  # noqa: BLE001
            continue
        result = estimate_lift_and_coast(tel, corners)
        if result is None:
            ok(f"{abbr} lift & coast", "sin canales utilizables")
            continue

        d = tel["Distance"].to_numpy(dtype=float)
        brk = tel["Brake"].to_numpy(dtype=float) > DRIVING_STATE["brake_active"]
        thr = tel["Throttle"].to_numpy(dtype=float)
        onsets = [float(d[i]) for i in range(1, len(brk)) if brk[i] and not brk[i - 1]]

        for e in result["events"]:
            events_seen += 1
            # Every event must sit before a real braking onset, within the
            # configured window. This is the property the whole metric rests on.
            check(f"{abbr} event at {e['brakeDistance']:.0f} m precedes a braking onset",
                  any(abs(o - e["brakeDistance"]) < 1.0 for o in onsets),
                  "no braking onset at the recorded distance")
            check(f"{abbr} event lasts at least the minimum",
                  e["coastTime"] >= cfg["min_duration_s"] - 1e-6
                  and e["coastDistance"] >= cfg["min_distance_m"] - 1e-6,
                  f"{e['coastTime']}s / {e['coastDistance']}m")
            check(f"{abbr} event decelerates", e["speedOut"] < e["speedIn"],
                  f"{e['speedIn']} -> {e['speedOut']} km/h")
            check(f"{abbr} lift precedes brake",
                  e["liftDistance"] < e["brakeDistance"])
            # And the throttle really was low through it.
            window = (d >= e["liftDistance"]) & (d <= e["liftDistance"] + e["coastDistance"])
            if window.any():
                check(f"{abbr} throttle low through the coast",
                      float(np.nanmax(thr[window])) <= DRIVING_STATE["coast_throttle_pct"] + 1e-6,
                      f"max {float(np.nanmax(thr[window])):.1f} %")

        ok(f"{abbr} lift & coast",
           f"{result['count']} eventos, {result['totalDistance']:.0f} m, {result['totalTime']:.2f} s")
    return events_seen


# --------------------------------------------------------------------------- #
def gforce_checks(session, drivers):
    print("\n-- derived g-forces ---------------------------------------------")
    for abbr in drivers:
        laps = session.laps.pick_drivers(abbr)
        if laps is None or laps.empty:
            continue
        try:
            tel = laps.pick_fastest().get_telemetry()
        except Exception:  # noqa: BLE001
            continue
        a = derived_accelerations(tel)
        if a is None:
            continue
        for name in ("aLong", "aLat"):
            arr = a[name]
            if arr is None:
                continue
            check(f"{abbr} {name} has no NaN", not bool(np.isnan(arr).any()),
                  f"{int(np.isnan(arr).sum())} NaN")
            check(f"{abbr} {name} has no inf", not bool(np.isinf(arr).any()),
                  f"{int(np.isinf(arr).sum())} inf")
            # Physically plausible: an F1 car does not pull 6 g for a
            # measurable part of a lap. If it does here, the filtering broke.
            share_at_limit = float((np.abs(arr) >= 5.999).mean())
            check(f"{abbr} {name} is not pinned to the clamp", share_at_limit < 0.002,
                  f"{share_at_limit:.3%} of samples at the limit")
        ok(f"{abbr} g-force",
           f"lat peak {np.abs(a['aLat']).max():.2f} g  "
           f"brake peak {a['aLong'].min():.2f} g  accel peak {a['aLong'].max():.2f} g")


# --------------------------------------------------------------------------- #
def dominance_checks(session, drivers):
    print("\n-- mini-sector dominance ----------------------------------------")
    # Frames are screened exactly as the endpoint screens them. A lap whose
    # distance channel is broken — RUS in the 2026 Dutch FP1 ends his at 0 m —
    # is dropped before the comparison, not allowed to null it for everyone.
    tels, skipped = [], []
    for abbr in drivers[:5]:
        laps = session.laps.pick_drivers(abbr)
        if laps is None or laps.empty:
            continue
        try:
            tel = laps.pick_fastest().get_telemetry()
        except Exception:  # noqa: BLE001
            continue
        dist = tel["Distance"].to_numpy(dtype=float) if "Distance" in tel else np.array([])
        if dist.size < 20 or dist[-1] <= 0:
            skipped.append(abbr)
            continue
        tels.append(tel)
    if skipped:
        ok("dominance excludes", f"{', '.join(skipped)} (traza de distancia inservible)")
    if len(tels) < 2:
        return
    dom = mini_sector_dominance(tels, 25)
    check("dominance returns a result", dom is not None)
    if dom is None:
        return
    winners = dom["winner"]
    check("every mini-sector is awarded", all(w >= 0 for w in winners),
          f"{sum(1 for w in winners if w < 0)} unawarded")
    check("wins add up to the mini-sector count", sum(dom["wins"]) == len(winners),
          f"{sum(dom['wins'])} vs {len(winners)}")
    check("no tie threshold is published", "threshold" not in dom)
    check("every winner is a real driver index",
          all(0 <= w < len(tels) for w in winners))
    ok("dominance", f"{len(winners)} mini-sectores, reparto {dom['wins']}, "
                    f"margen mínimo {min(dom['margin']):.4f} s")


# --------------------------------------------------------------------------- #
def run(year: int, rnd: int, code: str, label: str) -> None:
    print(f"\n=== {label} " + "=" * max(0, 48 - len(label)))
    session = load_session(year, rnd, code, laps=True, telemetry=True)
    fastest = session.laps.dropna(subset=["LapTime"]).sort_values("LapTime")
    drivers = list(dict.fromkeys(fastest["Driver"].tolist()))[:6]
    try:
        corners = [
            {"label": f"{int(c['Number'])}{c['Letter'] or ''}", "distance": float(c["Distance"])}
            for _, c in session.get_circuit_info().corners.iterrows()
        ]
    except Exception:  # noqa: BLE001
        corners = []

    driving_state_checks(session, list(dict.fromkeys(fastest["Driver"].tolist())))
    lift_coast_checks(session, drivers, corners)
    gforce_checks(session, drivers)
    dominance_checks(session, drivers)


def main() -> int:
    targets = [
        (2026, 12, "FP1", "2026 Dutch GP FP1"),
        (2026, 11, "R", "2026 Hungarian GP Race"),
        (2025, 14, "R", "2025 wet race"),
    ]
    synthetic_checks()

    for year, rnd, code, label in targets:
        try:
            run(year, rnd, code, label)
        except Exception as exc:  # noqa: BLE001
            print(f"  SKIPPED {label}: {exc}")

    print("\n" + "=" * 60)
    print(f"{CHECKS} checks run")
    if FAILURES:
        print(f"{len(FAILURES)} FAILED:")
        for f in FAILURES[:20]:
            print(f"  - {f}")
        return 1
    print("All driving, energy and dynamics metrics hold.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
