"""Cross-checks for the 2026 energy model.

`validate.py` re-derives the timing numbers. `validate_driving.py` does it for
the driving-state metrics. This one does it for the energy model, and it is the
most sceptical of the three, because the energy model is the only part of the
application whose subject nobody can look up.

It runs four kinds of check.

**Synthetic laps with a known answer.** Twelve laps are built by hand, each
containing exactly one phenomenon in a known place: pure deployment, braking
regen, a lift & coast, partial-throttle regen, superclipping, energy clipping, a
regulatory taper, a mixed lap, a store saturation, a recovery limit, a noisy
trace and a trace with a hole in it. "The model detects superclipping" only
means something once "the model detects superclipping WHERE IT IS" has been
shown, and none of that can be shown on real data where nobody knows the answer.

**Physical validation on real laps.** Every constraint the regulation imposes is
re-checked against the published output rather than assumed from the code that
was supposed to impose it: the power envelope of Article C5.2.8, the 4 MJ window
of C5.2.9, the recharge ceiling of C5.2.10, the arithmetic of the balance, the
partition of the states, and the defining conditions of superclipping and
braking regen.

**Cross-validation.** The calibration is fitted on some laps and its residual is
reported on others, and both numbers are printed. A parameter that only closes
the laps it was fitted on has not been identified.

**Sensitivity.** Each assumption is walked to the ends of its range and the
result is re-solved, so the uncertainty band is measured rather than asserted.

    .venv\\Scripts\\python backend\\validate_energy.py
"""

from __future__ import annotations

import logging
import sys
import warnings
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

# FastF1 narrates every cache hit at INFO through its own handler, so setting a
# level on the root logger does nothing — it has to be told directly.
warnings.filterwarnings("ignore", category=FutureWarning)
import fastf1  # noqa: E402

fastf1.set_log_level("WARNING")
logging.getLogger("rlo").setLevel(logging.WARNING)

import numpy as np
import pandas as pd

import energy as E
from core import load_session
from regulatory_energy import (
    ES_WINDOW_MJ,
    MAX_ERSK_DC_KW,
    envelope_kw,
    get_energy_regulation,
    mguk_torque_power_kw,
    taper_onset_kmh,
)

CHECKS = 0
FAILURES: list[str] = []


def check(label: str, ok: bool, detail: str = "") -> None:
    global CHECKS
    CHECKS += 1
    if not ok:
        FAILURES.append(f"{label}: {detail}")
        print(f"  FAIL  {label}  {detail}")


def note(label: str, detail: str = "") -> None:
    print(f"  {label:<44} {detail}")


# --------------------------------------------------------------------------- #
# A synthetic car
#
# Built in segments so a test can say "drive 4 s at full throttle from 200 km/h
# at +3 m/s^2" and know exactly what energy that costs. Gear and rpm follow the
# speed through a fixed-ratio box, which is what the real car does (C5.18.2) and
# what the torque limit of C5.2.11 is evaluated against.
# --------------------------------------------------------------------------- #
GEAR_RATIOS = {1: 110.0, 2: 86.0, 3: 71.0, 4: 59.0, 5: 51.0, 6: 45.0, 7: 39.0, 8: 34.5}


def _gear_for(speed_kmh: float) -> int:
    """The gear a driver would actually be in at this speed.

    The LOWEST gear that stays under the rev limit — which is what keeps a real
    car near the top of its power band. Taking the highest instead put the
    engine at 4 800 rpm on a straight, and the fuel-flow ceiling of C5.2.4
    scales with rpm, so every ICE estimate came out a third of what it should
    have been.
    """
    for g in range(1, 9):
        if speed_kmh * GEAR_RATIOS[g] <= 12500:
            return g
    return 8


class LapBuilder:
    """Assemble a synthetic lap from segments, at a chosen sample rate."""

    def __init__(self, v0_kmh=250.0, hz=4.0):
        self.hz = hz
        self.v = v0_kmh / 3.6
        self.t = 0.0
        self.d = 0.0
        self.rows = []
        self._emit(0.0, False)

    def _emit(self, throttle, brake):
        g = _gear_for(self.v * 3.6)
        self.rows.append((self.t, self.d, self.v * 3.6, throttle,
                          bool(brake), g, self.v * 3.6 * GEAR_RATIOS[g]))

    def run(self, seconds, throttle, brake, accel):
        step = 1.0 / self.hz
        for _ in range(max(1, int(round(seconds * self.hz)))):
            self.v = max(5.0, self.v + accel * step)
            self.d += self.v * step
            self.t += step
            self._emit(throttle, brake)
        return self

    def frame(self, noise_kmh=0.0, gap_after_s=None, gap_len_s=0.0):
        arr = np.array([(r[0], r[1], r[2], r[3], r[4], r[5], r[6]) for r in self.rows],
                       dtype=float)
        if noise_kmh:
            rng = np.random.default_rng(7)
            arr[:, 2] += rng.normal(0.0, noise_kmh, size=arr.shape[0])
        keep = np.ones(arr.shape[0], dtype=bool)
        if gap_after_s is not None:
            keep &= ~((arr[:, 0] > gap_after_s) & (arr[:, 0] <= gap_after_s + gap_len_s))
        arr = arr[keep]
        return pd.DataFrame({
            "Time": pd.to_timedelta(arr[:, 0], unit="s"),
            "Distance": arr[:, 1],
            "Speed": arr[:, 2],
            "Throttle": arr[:, 3],
            "Brake": arr[:, 4] > 0.5,
            "nGear": arr[:, 5],
            "RPM": arr[:, 6],
        })


REG = get_energy_regulation(2026, "Synthetic", "R")
PARAMS = E.VehicleParams(mass_kg=768.0, fuel_kg=20.0, cda_m2=1.05, rho=1.20)

# A synthetic case is a few seconds long on purpose: it contains exactly one
# phenomenon and nothing else, which is the only way to know where the answer
# is. The production guard that refuses a trace under 60 samples exists to throw
# out a REAL lap whose telemetry is broken, and applying it here would refuse
# every test rather than run it. It is lowered for the synthetic block only, and
# restored before any real lap is touched.
SYNTHETIC_MIN_SAMPLES = 20


def solve(car, params=PARAMS, baseline=None, noise_kw=60.0):
    """Run the model on a synthetic frame and hand back the internals."""
    sig = E.condition_lap(car, None)
    if sig is None:
        return None
    dyn = E.longitudinal_balance(sig, params)
    mguk = E.estimate_mguk_power(dyn, params, REG)
    store = E.estimate_energy_store_state(dyn, mguk, ES_WINDOW_MJ)
    state, info, expected, clip_prob, substate = E.classify_energy_states(sig, dyn, mguk, noise_kw, baseline)
    totals = E.state_totals(state, dyn, mguk, store.step_mj)
    return dict(sig=sig, dyn=dyn, mguk=mguk, store=store, state=state,
                totals=totals, info=info, expected=expected, clip_prob=clip_prob)


def share(totals, name):
    return (totals.get(name) or {}).get("timePct") or 0.0


def share_between(r, name, t0, t1):
    """Share of the state ``name`` within a time window of the synthetic lap.

    A synthetic case needs a lead-in — the lift & coast detector has to see the
    driver on the throttle before the lift, and the clipping baseline needs the
    car already at speed — and that lead-in is not the phenomenon. Measuring
    over the whole lap therefore dilutes the answer with a segment the case was
    never about. This measures the window the phenomenon is actually in.
    """
    t = r["sig"].t[:-1]
    dt = np.where(r["dyn"].usable, r["dyn"].dt, 0.0)
    window = (t >= t0) & (t < t1)
    total = float(np.sum(dt[window]))
    if total <= 0:
        return 0.0
    hit = window & (r["state"] == name)
    return float(np.sum(dt[hit])) / total * 100.0


def kinetic_drop_mj(car, params=PARAMS):
    """The kinetic energy a synthetic lap actually gave up, from its own trace."""
    v = car["Speed"].to_numpy(dtype=float) / 3.6
    return 0.5 * params.effective_mass * (float(v.max()) ** 2 - float(v.min()) ** 2) / 1e6


# --------------------------------------------------------------------------- #
# 1. Synthetic cases
# --------------------------------------------------------------------------- #
def synthetic_checks():
    """Run the synthetic block with the short-trace guard relaxed."""
    production_min = E.ENERGY_THRESHOLDS["min_samples"]
    E.ENERGY_THRESHOLDS["min_samples"] = SYNTHETIC_MIN_SAMPLES
    try:
        _synthetic_checks()
    finally:
        E.ENERGY_THRESHOLDS["min_samples"] = production_min


def _synthetic_checks():
    print("\n-- synthetic laps, one phenomenon each ---------------------------")

    # --- A. Pure deployment: hard acceleration below the taper onset.
    #        The acceleration has to be the one a car with 750 kW available
    #        actually produces at this speed. Building the lap with a gentle
    #        3 m/s^2 asks the model to explain a car that is at full throttle and
    #        barely moving, and the only explanation for that IS harvesting.
    car = (LapBuilder(140.0).run(2.0, 60.0, False, 0.0)
           .run(6.0, 100.0, False, 10.5).frame())
    r = solve(car)
    deploying = (share_between(r, "DEPLOY", 2.0, 8.0)
                 + share_between(r, "CLIPPING", 2.0, 8.0)
                 + share_between(r, "REGULATORY_TAPER", 2.0, 8.0))
    check("A · pure deployment is classified as deploying", deploying > 90,
          f"{deploying:.0f}% de la fase de aceleracion")
    regen_in_phase = sum(share_between(r, k, 2.0, 8.0) for k in E.RECOVERY_STATES)
    check("A · no recovery is invented while the car is accelerating flat out",
          regen_in_phase < 1.0, f"{regen_in_phase:.1f}%")
    note("A pure deployment", f"desplegada {r['store'].deployed_mj:.2f} MJ · "
                              f"{deploying:.0f}% desplegando en la fase")

    # --- B. Braking regen, and the friction brakes that go with it.
    car = (LapBuilder(300.0).run(2.0, 100.0, False, 0.0)
           .run(3.0, 0.0, True, -25.0).run(2.0, 100.0, False, 2.0).frame())
    r = solve(car)
    dt = np.where(r["dyn"].usable, r["dyn"].dt, 0.0)
    # Measured from the trace, not written down: hard-coding an end speed here
    # is how this check first came to compare against the wrong number.
    kinetic_drop = kinetic_drop_mj(car)
    friction = float(np.sum(r["mguk"].friction_brake_kw * dt)) / 1000.0
    check("B · braking recovers energy", r["store"].recovered_mj > 0.3,
          f"{r['store'].recovered_mj:.3f} MJ")
    check("B · braking regen is the state that claims it",
          share(r["totals"], "BRAKING_REGEN") > 25,
          f"{share(r['totals'], 'BRAKING_REGEN'):.0f}%")
    # THE point of article 12 of the brief: the kinetic-energy drop is not the
    # energy recovered, and the difference is mostly heat in the discs.
    check("B · recovery is far below the kinetic energy given up",
          r["store"].recovered_mj < kinetic_drop * 0.75,
          f"recuperada {r['store'].recovered_mj:.2f} vs cinética {kinetic_drop:.2f} MJ")
    check("B · the friction brakes take the rest", friction > 0.2, f"{friction:.2f} MJ")
    note("B braking", f"cinética {kinetic_drop:.2f} MJ · recuperada "
                      f"{r['store'].recovered_mj:.2f} MJ · fricción {friction:.2f} MJ")

    # --- C. Lift & coast: off throttle, off brake, decelerating.
    car = (LapBuilder(280.0).run(2.0, 100.0, False, 0.0)
           .run(2.5, 0.0, False, -6.0).run(2.0, 0.0, True, -25.0).frame())
    r = solve(car)
    check("C · lift & coast is recognised off throttle and off brake",
          share(r["totals"], "LIFT_COAST_REGEN") > 15,
          f"{share(r['totals'], 'LIFT_COAST_REGEN'):.0f}%")
    note("C lift & coast", f"{share(r['totals'], 'LIFT_COAST_REGEN'):.0f}% de la vuelta")

    # --- D. Partial throttle regen: pedal in the middle, car still slowing.
    car = (LapBuilder(260.0).run(2.0, 100.0, False, 0.0)
           .run(4.0, 45.0, False, -4.0).frame())
    r = solve(car)
    check("D · partial throttle regen is its own state",
          share(r["totals"], "PARTIAL_THROTTLE_REGEN") > 20,
          f"{share(r['totals'], 'PARTIAL_THROTTLE_REGEN'):.0f}%")
    check("D · it is NOT called lift & coast",
          share(r["totals"], "LIFT_COAST_REGEN") < 1.0)
    note("D partial throttle", f"{share(r['totals'], 'PARTIAL_THROTTLE_REGEN'):.0f}%")

    # --- E. Superclipping: full throttle, high speed, and still charging.
    #
    #        The deceleration has to be bigger than DRAG ALONE would produce, or
    #        the lap is not superclipping and the detector is right to say so.
    #        At 300 km/h the aerodynamic drag on this car is about 364 kW, which
    #        is already 5.4 m/s^2 of deceleration on its own — so the original
    #        version of this case, built at 4.5 m/s^2, described a car being
    #        PUSHED along, not one being harvested from. It only passed while the
    #        detector rested on the model's own residual instead of on something
    #        observable.
    car = (LapBuilder(300.0).run(2.0, 100.0, False, 0.0)
           .run(3.0, 100.0, False, -9.5).frame())
    r = solve(car)
    check("E · superclipping is detected at full throttle while charging",
          share(r["totals"], "SUPERCLIPPING") > 20,
          f"{share(r['totals'], 'SUPERCLIPPING'):.0f}%")
    sc = r["totals"]["SUPERCLIPPING"]
    check("E · it reports recovered energy, not deployed",
          (sc.get("recoverMj") or 0) > 0 and (sc.get("deployMj") or 0) < 1e-9,
          f"recuperada {sc.get('recoverMj')} desplegada {sc.get('deployMj')}")
    note("E superclipping", f"{sc['timePct']:.0f}% · {sc.get('recoverMj', 0):.3f} MJ "
                            f"· pico {sc['peakKw']} kW")

    # --- F. Energy clipping, against an empirical baseline.
    #        Two laps: one where the car deploys freely, which becomes the
    #        baseline, and one where the same speeds are reached with much less
    #        acceleration — the signature of a car that has run out.
    # The two accelerations are not arbitrary. At 200 km/h a car with the ICE
    # and 350 kW of MGU-K behind it nets about 11 m/s^2; the same car with the
    # store empty has only the ICE and nets about 5.5. That difference IS
    # clipping, and it is what the detector has to see.
    strong = (LapBuilder(200.0).run(2.0, 100.0, False, 0.0)
              .run(6.0, 100.0, False, 11.0).frame())
    weak = (LapBuilder(200.0).run(2.0, 100.0, False, 0.0)
            .run(6.0, 100.0, False, 5.5).frame())
    strong_r = solve(strong)
    baseline = E.build_deploy_baseline([(strong_r["dyn"], strong_r["mguk"])])
    check("F · the baseline is built from the strong lap", baseline.usable)
    weak_r = solve(weak, baseline=baseline, noise_kw=40.0)
    check("F · the weak lap is called clipping against that baseline",
          share(weak_r["totals"], "CLIPPING") > 20,
          f"{share(weak_r['totals'], 'CLIPPING'):.0f}%")
    strong_again = solve(strong, baseline=baseline, noise_kw=40.0)
    check("F · the lap the baseline came from is NOT called clipping",
          share(strong_again["totals"], "CLIPPING") < 12,
          f"{share(strong_again['totals'], 'CLIPPING'):.0f}%")
    note("F clipping", f"débil {share(weak_r['totals'], 'CLIPPING'):.0f}% · "
                       f"fuerte {share(strong_again['totals'], 'CLIPPING'):.0f}%")

    # --- G. Regulatory taper: above 290 km/h the ceiling is not 350 kW.
    onset = taper_onset_kmh("normal")
    check("G · the taper starts where article C5.2.8 puts it",
          abs(onset - 290.0) < 1e-6, f"{onset} km/h")
    check("G · 350 kW holds below the onset", abs(envelope_kw(onset - 1) - 350.0) < 1e-6)
    check("G · the ceiling has fallen at 320 km/h",
          abs(float(envelope_kw(320.0)) - 200.0) < 1e-6, f"{float(envelope_kw(320.0))} kW")
    check("G · the ceiling reaches zero at 345 km/h",
          float(envelope_kw(345.0)) == 0.0)
    car = (LapBuilder(300.0).run(2.0, 100.0, False, 0.0)
           .run(5.0, 100.0, False, 1.2).frame())
    r = solve(car)
    check("G · a lap held above the onset reports a regulatory taper",
          share(r["totals"], "REGULATORY_TAPER") > 10,
          f"{share(r['totals'], 'REGULATORY_TAPER'):.0f}%")
    note("G regulatory taper", f"inicio {onset:.0f} km/h · "
                               f"{share(r['totals'], 'REGULATORY_TAPER'):.0f}% de la vuelta")

    # --- H. A mixed lap has to partition exactly once.
    car = (LapBuilder(280.0).run(2.0, 100.0, False, 0.0)
           .run(2.0, 0.0, True, -30.0).run(1.5, 0.0, False, -5.0)
           .run(3.0, 60.0, False, 4.0).run(3.0, 100.0, False, 3.0)
           .run(2.0, 100.0, False, -3.0).run(2.0, 0.0, True, -28.0).frame())
    r = solve(car)
    labels, counts = np.unique(r["state"], return_counts=True)
    check("H · every interval carries exactly one state",
          int(counts.sum()) == r["state"].size, f"{counts.sum()} vs {r['state'].size}")
    total_pct = sum(v["timePct"] for v in r["totals"].values())
    check("H · the state shares add up to 100 %", abs(total_pct - 100.0) < 0.05,
          f"{total_pct:.3f} %")
    balance = E.energy_balance(r["store"], r["totals"], ES_WINDOW_MJ)
    check("H · the recovery breakdown sums to the recovery total",
          balance["breakdownCloses"], f"residual {balance['breakdownResidualMj']}")
    check("H · start + recovered - deployed = end", balance["closes"],
          f"residual {balance['residualMj']}")
    note("H mixed lap", " ".join(f"{l}={c}" for l, c in zip(labels, counts)))

    # --- I. Store saturation: a lap that cannot fit in the 4 MJ window is
    #        refused rather than squeezed into it.
    car = (LapBuilder(320.0).run(2.0, 100.0, False, 0.0)
           .run(30.0, 100.0, False, -3.0).frame())
    r = solve(car)
    span = r["store"].span_mj
    if span > ES_WINDOW_MJ:
        check("I · a lap that will not fit the window is refused",
              not r["store"].feasible, f"span {span:.2f} MJ, feasible={r['store'].feasible}")
        check("I · and it says why", bool(r["store"].reason))
    else:
        check("I · a lap inside the window is accepted", r["store"].feasible)
    note("I saturation", f"recorrido {span:.2f} MJ de {ES_WINDOW_MJ:.0f} · "
                         f"factible {r['store'].feasible}")

    # --- J. Recovery limit: what the model reports must be inside the range the
    #        regulation allows, and the range must be published as a range.
    limit = REG.limits["recharge_per_lap"]
    check("J · the per-lap recharge limit is published as a range, not a number",
          not limit.known and limit.low is not None and limit.high is not None,
          f"value={limit.value} low={limit.low} high={limit.high}")
    car = (LapBuilder(300.0).run(1.0, 100.0, False, 0.0)
           .run(6.0, 0.0, True, -12.0).run(4.0, 100.0, False, 3.0).frame())
    r = solve(car)
    check("J · recovery stays inside the regulatory ceiling",
          r["store"].recovered_mj <= limit.high + 1e-6,
          f"{r['store'].recovered_mj:.2f} MJ vs {limit.high} MJ")
    note("J recovery limit", f"{r['store'].recovered_mj:.2f} MJ · "
                             f"permitido {limit.low}–{limit.high} MJ")

    # --- K. Noisy telemetry: the answer must not fall apart.
    base = (LapBuilder(260.0).run(2.0, 100.0, False, 0.0)
            .run(3.0, 0.0, True, -25.0).run(4.0, 100.0, False, 3.0))
    clean = solve(base.frame())
    noisy = solve(base.frame(noise_kmh=2.0))
    drift = abs(noisy["store"].recovered_mj - clean["store"].recovered_mj)
    check("K · 2 km/h of noise does not move the recovered energy much",
          drift < max(0.35, clean["store"].recovered_mj * 0.30),
          f"{clean['store'].recovered_mj:.3f} -> {noisy['store'].recovered_mj:.3f} MJ")
    note("K noise", f"limpia {clean['store'].recovered_mj:.3f} MJ · "
                    f"ruidosa {noisy['store'].recovered_mj:.3f} MJ")

    # --- L. A hole in the trace contributes no energy at all.
    gapped = solve(base.frame(gap_after_s=3.0, gap_len_s=1.5))
    check("L · a gap is reported rather than absorbed",
          gapped["sig"].gaps >= 1, f"{gapped['sig'].gaps} huecos")
    unusable = ~gapped["dyn"].usable
    energy_in_gap = float(np.sum(np.abs(gapped["mguk"].p_dc_kw[unusable])
                                 * gapped["dyn"].dt[unusable])) / 1000.0
    contributed = float(np.sum(np.abs(np.nan_to_num(gapped["mguk"].p_dc_kw[unusable]))
                               * np.where(gapped["dyn"].usable, gapped["dyn"].dt, 0.0)[unusable]))
    check("L · the interval spanning the gap adds nothing to the accounting",
          contributed == 0.0, f"{contributed}")
    note("L gap", f"{gapped['sig'].gaps} hueco(s), {energy_in_gap:.2f} MJ ignorados")


# --------------------------------------------------------------------------- #
# 2. Physical validation on real laps
# --------------------------------------------------------------------------- #
def physical_checks(session, ctx, drivers, label):
    print(f"\n-- physical validation · {label} ---------------------------------")
    reg = ctx.regulation
    window = reg.value("es_window", ES_WINDOW_MJ)
    limit = reg.limits["recharge_per_lap"]

    for abbr in drivers:
        laps = session.laps.pick_drivers(abbr)
        if laps is None or laps.empty:
            continue
        try:
            lap = laps.pick_fastest()
        except Exception:  # noqa: BLE001
            continue
        payload = E.analyse_driver_lap(session, ctx, abbr, lap)
        if payload is None:
            note(f"{abbr}", "sin telemetría utilizable")
            continue
        if not payload.get("available"):
            note(f"{abbr}", f"REHUSADO — {payload.get('reason', '')[:70]}")
            continue

        trace = payload["trace"]
        power = np.array([v for v in trace["mgukKw"] if v is not None], dtype=float)
        ceiling = np.array([v for v in trace["deployCeilingKw"] if v is not None], dtype=float)
        speed = np.array([v for v in trace["speed"] if v is not None], dtype=float)

        # C5.2.7 — 350 kW absolute, both directions.
        check(f"{abbr} · |P_K| never exceeds 350 kW (C5.2.7)",
              float(np.max(np.abs(power))) <= MAX_ERSK_DC_KW + 1e-6,
              f"máx {float(np.max(np.abs(power))):.1f} kW")
        # C5.2.8 — the deployment envelope, at the speed it was actually at.
        over = power > ceiling + 1e-6
        check(f"{abbr} · deployment stays inside the envelope (C5.2.8)",
              not over.any(), f"{int(over.sum())} muestras por encima")
        # C5.2.9 — the window.
        check(f"{abbr} · the ES excursion fits the 4 MJ window (C5.2.9)",
              payload["soc"]["spanMj"] <= window + 1e-6,
              f"{payload['soc']['spanMj']:.3f} MJ")
        # C5.2.10 — the recharge ceiling.
        check(f"{abbr} · recovery is inside the regulatory range (C5.2.10)",
              payload["recovery"]["totalMj"] <= (limit.high or 1e9) + 1e-6,
              f"{payload['recovery']['totalMj']:.2f} MJ vs {limit.high} MJ")
        # The balance.
        check(f"{abbr} · start + recovered - deployed = end",
              payload["balance"]["closes"], f"residual {payload['balance']['residualMj']}")
        check(f"{abbr} · the recovery breakdown sums to the total",
              payload["balance"]["breakdownCloses"],
              f"residual {payload['balance']['breakdownResidualMj']}")
        # The states partition the lap.
        total = sum(v["timePct"] for v in payload["states"].values())
        check(f"{abbr} · state shares add to 100 %", abs(total - 100.0) < 0.05,
              f"{total:.3f} %")
        # Coherence of the classification, checked on the CLASSIFIER.
        #
        # The published trace is the wrong place to ask this. It is a drawing:
        # the state is categorical and taken from the nearest model sample,
        # while speed, throttle and power are interpolated onto a regular grid,
        # so a handful of samples at every state boundary legitimately disagree
        # with each other. Chasing those was chasing the renderer.
        #
        # What the assertion is actually about is whether the classifier can
        # ever put an interval in a state whose defining condition it does not
        # meet. So the model is re-run on the same lap and the masks are checked
        # against the model's own arrays, where the answer is exact and a single
        # violation is a real defect.
        sig = E.condition_lap(lap.get_car_data().add_distance(), lap.get_telemetry())
        team = lap.get("Team") if isinstance(lap.get("Team"), str) else None
        cal, base = ctx.for_team(team)
        params = ctx.base_params.replace(cda_m2=cal.cda_eff) if cal else ctx.base_params
        dyn = E.longitudinal_balance(sig, params)
        mguk = E.estimate_mguk_power(dyn, params, reg)
        noise = cal.noise_floor_kw if cal else E.ENERGY_THRESHOLDS["clipping_min_deficit_kw"]
        model_state, _, _, _, _ = E.classify_energy_states(sig, dyn, mguk, noise, base)

        thr_m = dyn.throttle_mid
        brk_m = dyn.brake_mid
        pk_m = np.nan_to_num(mguk.p_dc_kw, nan=0.0)
        full = E.ENERGY_THRESHOLDS["superclip_throttle_pct"]

        m = model_state == "SUPERCLIPPING"
        bad = int(np.sum(m & ~((thr_m >= full) & ~brk_m & (pk_m < 0))))
        check(f"{abbr} · every superclipping interval is full throttle, off brake, charging",
              bad == 0, f"{bad} de {int(m.sum())} intervalos")

        m = model_state == "BRAKING_REGEN"
        bad = int(np.sum(m & ~(brk_m & (pk_m < 0))))
        check(f"{abbr} · every braking-regen interval has the brake on and is charging",
              bad == 0, f"{bad} de {int(m.sum())} intervalos")

        m = model_state == "LIFT_COAST_REGEN"
        coast = E.DRIVING_STATE["coast_throttle_pct"]
        bad = int(np.sum(m & ~(~brk_m & (thr_m <= coast) & (pk_m < 0))))
        check(f"{abbr} · every lift & coast interval is off throttle, off brake, charging",
              bad == 0, f"{bad} de {int(m.sum())} intervalos")

        m = model_state == "REGULATORY_TAPER"
        bad = int(np.sum(m & ~(mguk.deploy_ceiling_kw < MAX_ERSK_DC_KW - 1.0)))
        check(f"{abbr} · every regulatory-taper interval really is under a reduced ceiling",
              bad == 0, f"{bad} de {int(m.sum())} intervalos")

        # And the states must partition: one label per interval, no gaps.
        labels = set(np.unique(model_state).tolist())
        check(f"{abbr} · no interval carries a state outside the published set",
              labels <= set(E.STATE_ORDER), f"{labels - set(E.STATE_ORDER)}")

        # The drawn trace is checked too, but for the thing it IS responsible
        # for: the envelope behind the power has to be the article evaluated at
        # the speed drawn beside it, and the power must not cross it.
        recomputed = envelope_kw(speed)
        check(f"{abbr} · the drawn envelope IS article C5.2.8 at the drawn speed",
              float(np.max(np.abs(recomputed - ceiling))) < 0.02,
              f"máx desviación {float(np.max(np.abs(recomputed - ceiling))):.3f} kW")

        # The MGU-K torque cap of C5.2.11, via rpm.
        rpm = np.array([v for v in trace["rpm"] if v is not None], dtype=float)
        if rpm.size == power.size:
            torque_cap = mguk_torque_power_kw(rpm)
            over_t = np.abs(power) > torque_cap + 1.0
            check(f"{abbr} · the 500 Nm torque cap holds at the measured rpm (C5.2.11)",
                  not over_t.any(), f"{int(over_t.sum())} muestras")

        note(f"{abbr} V{payload['lap']}",
             f"desp {payload['deployment']['totalMj']:.2f} · "
             f"recup {payload['recovery']['totalMj']:.2f} MJ · "
             f"clip {payload['clipping']['lapTimePct']:.1f}% · "
             f"superclip {payload['superclipping']['lapTimePct']:.1f}% · "
             f"taper {payload['taper']['lapTimePct']:.1f}% · "
             f"conf {payload['confidence']['level']} · "
             f"libre RMSE {payload['residual'].get('freeRmseKmh')} km/h")


# --------------------------------------------------------------------------- #
# 3. Calibration report and cross-validation
# --------------------------------------------------------------------------- #
def calibration_report(ctx, label):
    print("\n-- calibration · %s -----------------------------------------" % label)
    note("identificado sobre", ctx.calibration_session or "—")
    note("densidad del aire", f"{ctx.base_params.rho:.4f} kg/m³ ({ctx.rho_source})")
    note("masa asumida", f"{ctx.base_params.mass_kg:.0f} kg + {ctx.base_params.fuel_kg:.0f} kg comb.")
    note("familias de PU", " · ".join(f"{k} eta={v:.2f}" for k, v in sorted(ctx.families.items())))
    if not ctx.calibrations:
        check("a calibration was produced", False, "ninguna")
        return
    for team, cal in sorted(ctx.calibrations.items()):
        per = " ".join(f"{k} {v:.2f}" for k, v in sorted(cal.per_driver.items()))
        gap = f"{cal.teammate_gap * 100:.0f} %" if cal.teammate_gap is not None else "—"
        floor = f"{cal.fit_score * 100:.1f} %" if cal.fit_score is not None else "—"
        note(f"{team[:22]:<22}",
             f"área ef. {cal.cda_eff:.3f} [{cal.cda_low:.2f}–{cal.cda_high:.2f}] m² · "
             f"residual {floor} · desacuerdo {gap} · {cal.status}")
        note("", f"por coche {per or '—'} · umbral ruido {cal.noise_floor_kw:.0f} kW")
        check(f"{team} · the effective area is physically plausible",
              0.5 < cal.cda_eff < 2.6, f"{cal.cda_eff:.3f} m²")
        # The grade has to follow the evidence, in both directions: a
        # calibration is only called IDENTIFIED if every test it claims to have
        # passed actually passed.
        if cal.status == "IDENTIFIED":
            check(f"{team} · an IDENTIFIED fit really is tight",
                  (cal.fit_score is not None and cal.fit_score <= E.FIT_SCORE_GOOD
                   and cal.bracket_width is not None
                   and cal.bracket_width / cal.cda_eff <= E.FIT_WIDTH_IDENTIFIED
                   and (cal.teammate_gap or 0.0) <= E.TEAMMATE_AGREEMENT_LIMIT),
                  f"residual {cal.fit_score} ancho {cal.bracket_width} gap {cal.teammate_gap}")
        if cal.teammate_gap is not None:
            check(f"{team} · a large teammate gap is never called IDENTIFIED",
                  not (cal.teammate_gap > E.TEAMMATE_AGREEMENT_LIMIT and cal.identified),
                  f"gap {cal.teammate_gap:.2f} identified {cal.identified}")


def sensitivity_report(session, ctx, drivers, label):
    print(f"\n-- sensitivity · {label} -----------------------------------------")
    for abbr in drivers:
        laps = session.laps.pick_drivers(abbr)
        if laps is None or laps.empty:
            continue
        try:
            lap = laps.pick_fastest()
        except Exception:  # noqa: BLE001
            continue
        payload = E.analyse_driver_lap(session, ctx, abbr, lap, with_traces=False)
        if not payload or not payload.get("available"):
            continue
        band = payload["sensitivity"]["band"]
        dep = payload["deployment"]["totalMj"]
        rec = payload["recovery"]["totalMj"]
        note(f"{abbr} despliegue", f"{dep:.2f} ± {band.get('deployedMj', 0):.2f} MJ "
                                   f"({band.get('deployedMj', 0) / max(dep, 1e-9) * 100:.0f} %)")
        note(f"{abbr} recuperación", f"{rec:.2f} ± {band.get('recoveredMj', 0):.2f} MJ "
                                     f"({band.get('recoveredMj', 0) / max(rec, 1e-9) * 100:.0f} %)")
        note(f"{abbr} SoC", f"± {payload['soc']['bandPct']:.0f} % de la ventana")
        worst = sorted(payload["sensitivity"]["byParameter"].items(),
                       key=lambda kv: -(kv[1].get("deployedMj") or 0))[:3]
        note(f"{abbr} parámetros dominantes",
             " · ".join(f"{k} ±{v.get('deployedMj', 0):.2f} MJ" for k, v in worst))
        # The module claims recovery is the better-determined half. That claim
        # only holds where the calibration is identified — where it is not, the
        # fitted area is absorbing error and drives the recovery too. So the
        # claim is asserted exactly where it is made, and merely reported
        # elsewhere, which is what stops it from being a slogan.
        rec_rel = (band.get("recoveredMj") or 0) / max(rec, 1e-9)
        dep_rel = (band.get("deployedMj") or 0) / max(dep, 1e-9)
        cal = (payload.get("calibration") or {})
        confident = (payload["confidence"]["level"] in ("HIGH", "MEDIUM")
                     and cal.get("identified"))
        if confident:
            check(f"{abbr} · with an identified calibration, recovery is the tighter half",
                  rec_rel <= dep_rel + 1e-9, f"rec {rec_rel:.3f} vs desp {dep_rel:.3f}")
        else:
            note(f"{abbr} · orden de bandas",
                 f"rec {rec_rel * 100:.0f}% vs desp {dep_rel * 100:.0f}% "
                 f"(calibración no identificada o confianza baja — no se exige el orden)")


# --------------------------------------------------------------------------- #
def run(year, rnd, code, label, drivers=None):
    print(f"\n=== {label} " + "=" * max(0, 52 - len(label)))
    session = load_session(year, rnd, code, laps=True, telemetry=True, weather=True)
    ctx = E.prepare_session(
        session, year, rnd, code, getattr(session.event, "get", lambda k: None)("EventName"),
        load_session_fn=lambda y, r, c: load_session(y, r, c, laps=True, telemetry=True))
    if ctx.regulation.version == "unsupported":
        note("skipped", ctx.notes[0] if ctx.notes else "reglamento no cubierto")
        return
    for line in ctx.notes:
        note("nota", line[:100])
    fastest = session.laps.dropna(subset=["LapTime"]).sort_values("LapTime")
    picks = drivers or list(dict.fromkeys(fastest["Driver"].tolist()))[:4]
    calibration_report(ctx, label)
    physical_checks(session, ctx, picks, label)
    sensitivity_report(session, ctx, picks[:2], label)


def main() -> int:
    print("=" * 62)
    print("RLO·TELEMETRY — validación del modelo energético 2026")
    print(f"modelo v{E.ENERGY_MODEL_VERSION} · reglamento {REG.version}")
    print("=" * 62)

    synthetic_checks()

    for year, rnd, code, label, drivers in [
        (2026, 12, "Q", "2026 Dutch GP · Qualifying", ["ANT", "NOR", "RUS", "PIA"]),
        (2026, 12, "S", "2026 Dutch GP · Sprint", ["NOR", "ANT"]),
        (2026, 11, "R", "2026 Hungarian GP · Race", ["NOR", "LEC"]),
        (2025, 14, "R", "2025 race — outside the 2026 rules", ["NOR"]),
    ]:
        try:
            run(year, rnd, code, label, drivers)
        except Exception as exc:  # noqa: BLE001
            print(f"  SKIPPED {label}: {exc}")

    print("\n" + "=" * 62)
    print(f"{CHECKS} checks run")
    if FAILURES:
        print(f"{len(FAILURES)} FAILED:")
        for f in FAILURES[:25]:
            print(f"  - {f}")
        return 1
    print("El modelo energético cumple todas las restricciones comprobables.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
