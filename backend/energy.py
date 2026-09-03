"""Estimated 2026 energy management, from public telemetry and the FIA rules.

What this module is for
-----------------------
The public feed publishes speed, throttle, brake, gear, rpm and position. It
does not publish battery state of charge, MGU-K power, MGU-K torque, ICE torque,
the brake-by-wire request or the friction/regen split. Every one of those is a
thing people want to know about a 2026 car, and none of them can be read off.

So they are *estimated* — and the whole design of this module is about being
honest about which parts of that estimate are load-bearing and which are not.

The three layers, and how much each can be trusted
--------------------------------------------------
**Layer 1 — the regulatory envelope. OFFICIAL.** Article C5.2.8 makes the
maximum deployment power a closed-form function of car speed, and C5.2.11 makes
the MGU-K torque ceiling a function of engine speed. Both of those inputs are
measured. So "the ceiling here was 200 kW, not 350 kW" is not an estimate at
all: it is the regulation evaluated at a measured point. This is the part of the
analysis nobody else publishes and the part that is exactly right.

**Layer 2 — the tractive energy. DERIVED, with a stated drag assumption.** A
longitudinal energy balance turns the speed trace into the energy the car had to
put through its wheels. Over a closed lap the kinetic term telescopes to almost
nothing, so the lap total is decided by aerodynamic drag, rolling resistance and
gradient — not by differentiating a noisy speed channel. That makes the lap
total robust to sampling noise and sensitive, almost entirely, to one number:
the effective drag area.

**Layer 3 — the split between ICE and MGU-K. ESTIMATED, and the weak link.**
This is where the honesty has to be loudest. The ICE map and the drag area are
very nearly confounded: a car with more drag and a more efficient engine
produces the same speed trace as one with less of both. Calibrating the drag
area per driver by forcing the lap to close energetically gives, at the 2026
Hungarian GP, 1.01 m² for NOR and 1.45 m² for PIA — team-mates, in the same car,
44 % apart. That is not two different cars. That is one confounded parameter
absorbing driving style and ICE-map error, and reporting it as "drag" would be
a fabrication.

What follows from that, and it is the central design decision here: the model
does not pretend the split is identified. It reports

  * recovered energy more tightly than deployed energy WHEN the calibration is
    identified, because recovery is then limited by the regulation rather than
    by the physics: during a real braking event the MGU-K sits on its 350 kW
    ceiling, so the assumptions barely move it. At the 2026 Dutch GP, where the
    fit is good, that is +/-11 % on recovery against +/-25 % on deployment. It
    is NOT a law — at the 2026 Hungarian GP, where the fitted area comes out
    implausibly large and the confidence grade says LOW, the ordering reverses.
    The band is reported per lap for exactly that reason;
  * deployed energy and state of charge with a band, never as a line;
  * the state of charge as a RELATIVE trace whenever the constraints do not pin
    the absolute level, and it says which of the two it is doing;
  * nothing at all when the constraints are infeasible.

Sign convention, used everywhere in this module and in the API it feeds
-----------------------------------------------------------------------
    P_K > 0   MGU-K deploying to the wheels, Energy Store discharging
    P_K < 0   MGU-K recovering, Energy Store charging
    P_K = 0   neutral

Labels
------
    OFICIAL   read from timing, or the regulation evaluated at a measured point
    DERIVADO  computed directly from a published signal
    ESTIMADO  the output of a model with assumptions

Anything this module returns that is not the regulation itself is ESTIMADO.
"""

from __future__ import annotations

import math
from dataclasses import dataclass, field

import numpy as np
import pandas as pd

from core import num
from metrics import (
    DRIVING_STATE,
    LIFT_AND_COAST,
    driving_state,
    estimate_lift_and_coast,
    telemetry_quality,
)
from regulatory_energy import (
    NOMINAL_TYRE_MASS_KG,
    get_energy_regulation,
    ES_WINDOW_MJ,
    MAX_ERSK_DC_KW,
    EnergyRegulation,
    envelope_kw,
    fuel_energy_flow_max_mj_h,
    ice_min_power_kw,
    mguk_torque_power_kw,
    taper_onset_kmh,
)

# --------------------------------------------------------------------------- #
# Version. Changing anything that moves a number moves this, and the cache key
# it appears in invalidates itself.
# --------------------------------------------------------------------------- #
ENERGY_MODEL_VERSION = "1.0.0"

G = 9.81
R_AIR = 287.05          # J/(kg·K), dry air
DEFAULT_RHO = 1.20      # kg/m³, used only when no weather data exists


# --------------------------------------------------------------------------- #
# Vehicle parameters
#
# Every one of these is a prior with a range, and the range is what the
# sensitivity analysis walks. None of them is a measurement, and the module
# never presents one as if it were.
# --------------------------------------------------------------------------- #
@dataclass
class VehicleParams:
    """The physical assumptions one estimate was produced under."""
    mass_kg: float = 768.0          # car + driver, C4.1 plus nominal tyre mass
    fuel_kg: float = 10.0           # session-dependent, added to mass
    cda_m2: float = 1.20            # EFFECTIVE resistive area — see note below
    cla_m2: float = 5.0             # downforce area; only enters rolling drag
    crr: float = 0.012              # rolling resistance coefficient
    rot_inertia_frac: float = 0.055  # rotating inertia as a fraction of mass
    eta_driveline: float = 0.95     # crank to wheel
    eta_thermal: float = 0.48       # fuel energy to crank, at the flow ceiling
    eta_deploy: float = 0.95        # ES DC to MGU-K mechanical
    eta_regen: float = 0.93         # MGU-K mechanical to ES DC
    mu_long: float = 1.55           # longitudinal grip of a slick
    driven_axle_share: float = 0.55  # of the vertical load, on the rear axle
    rho: float = DEFAULT_RHO

    @property
    def total_mass(self) -> float:
        return self.mass_kg + self.fuel_kg

    @property
    def effective_mass(self) -> float:
        return self.total_mass * (1.0 + self.rot_inertia_frac)

    def replace(self, **kw) -> "VehicleParams":
        data = {**self.__dict__, **kw}
        return VehicleParams(**data)

    def to_json(self) -> dict:
        return {
            "massKg": num(self.mass_kg, 1), "fuelKg": num(self.fuel_kg, 1),
            "cdaEffM2": num(self.cda_m2, 3), "claM2": num(self.cla_m2, 2),
            "crr": num(self.crr, 4), "rotInertiaFrac": num(self.rot_inertia_frac, 3),
            "etaDriveline": num(self.eta_driveline, 3),
            "etaThermal": num(self.eta_thermal, 3),
            "etaDeploy": num(self.eta_deploy, 3), "etaRegen": num(self.eta_regen, 3),
            "muLong": num(self.mu_long, 2),
            "drivenAxleShare": num(self.driven_axle_share, 2),
            "rho": num(self.rho, 4),
        }


# The ranges the uncertainty band is built from. Chosen to be physically
# reasonable rather than flattering: a band that does not contain the truth is
# worse than no band.
SENSITIVITY_RANGES = {
    "cda_m2": 0.22,             # +/- as a FRACTION of the fitted value
    "eta_thermal": 0.06,        # absolute, i.e. 0.42 .. 0.54
    "crr": 0.004,               # absolute
    "rot_inertia_frac": 0.025,  # absolute
    "eta_driveline": 0.025,     # absolute
    "eta_regen": 0.03,          # absolute
    "mu_long": 0.20,            # absolute
    "fuel_kg": 8.0,             # absolute, kg
    "rho": 0.04,                # absolute, kg/m³ — a 10 K air-temperature error
}

# Typical fuel on board, by session. A practice long run and a qualifying push
# lap are not the same car, and 70 kg of fuel is 9 % of the mass.
FUEL_BY_KIND = {"practice": 40.0, "quali": 10.0, "race": 55.0}

# The MGU-K efficiencies above are the physical ones. Article C5.2.7 policing
# uses its own conversion factors, and using a regulatory factor as if it were a
# measured efficiency is a category error this module refuses to make.


# --------------------------------------------------------------------------- #
# Thresholds. All of them here, all of them published to the UI.
# --------------------------------------------------------------------------- #
ENERGY_THRESHOLDS = {
    # Below this the MGU-K is called neutral rather than deploying or
    # recovering: it is the width of the model's own zero.
    "neutral_kw": 15.0,
    # A regen event has to be at least this deep to be worth naming.
    "regen_kw": 25.0,
    # Superclipping: full throttle, high speed, and still charging.
    "superclip_throttle_pct": 99.0,
    "superclip_min_regen_kw": 40.0,
    "superclip_min_duration_s": 0.35,
    "superclip_min_speed_kmh": 200.0,
    # A straight, for the purpose of "at the end of a straight": the racing line
    # has to be nearly straight through the whole event.
    "superclip_max_curvature": 1 / 400.0,
    # Clipping: how far below the applicable envelope counts as material. This
    # is a FLOOR — the operative threshold is the model's measured noise floor,
    # and whichever is larger wins.
    "clipping_min_deficit_kw": 60.0,
    "clipping_min_duration_s": 0.30,
    # Contexts in which a deployment shortfall is not clipping.
    "clipping_min_speed_kmh": 120.0,
    "clipping_max_curvature": 1 / 250.0,
    "clipping_gearshift_guard_s": 0.35,
    # Sampling gate: an interval longer than this has lost too much of what
    # happened inside it to carry an energy claim.
    "max_gap_s": 0.75,
    # A lap needs this many usable samples before anything is estimated.
    "min_samples": 60,
    # The most longitudinal acceleration a Formula 1 car produces, in g. Above
    # this the interval is not a car accelerating, it is the speed channel
    # catching up after a latched sample — see `Dynamics.physical`.
    "max_tractive_g": 2.0,
    # Peaks have to be HELD, the same rule the braking analysis already uses.
    "peak_window_s": 0.25,
}

# A lap in any of these states is not an energy-management decision, the same
# rule the lift & coast estimate already applies.
ENERGY_EXCLUSIONS = ("pit", "neutral", "yellow", "deleted")

# The mutually exclusive states, in the order they are tested. Precedence is
# most-specific-first: superclipping is a kind of regen that only happens in one
# place, so it must be claimed before generic braking regen can take it.
STATE_ORDER = (
    "SUPERCLIPPING",
    "BRAKING_REGEN",
    "LIFT_COAST_REGEN",
    "PARTIAL_THROTTLE_REGEN",
    "OTHER_REGEN",
    "CLIPPING",
    "REGULATORY_TAPER",
    "DEPLOY",
    "NEUTRAL",
    "UNKNOWN",
)

# --------------------------------------------------------------------------- #
# What is inside OTHER_REGEN
#
# A quarter of all reported recovery landed in this bucket, which is far too
# much to leave as "other". Measured on Zandvoort and Hungary qualifying laps it
# turns out to be one thing wearing a disguise:
#
#     throttle          100 % at the 10th percentile AND the 90th
#     brake             0 %
#     speed             ~260 km/h
#     unexplained loss  <= 0 on 95 to 100 % of the intervals
#
# That last line is the finding. "Unexplained loss" is how much more energy the
# car is shedding than aerodynamic drag, rolling resistance and gradient
# account for — and it is at or below ZERO almost everywhere in this bucket. So
# there is no observable evidence of anything taking power out of the wheels.
# What produced the negative residual was the ICE estimate being larger than the
# crank power, which is a statement about the engine map and not about the car.
#
# These sub-states exist to say that out loud, per circuit, in megajoules. They
# are NOT folded back into braking, lift & coast, partial throttle or
# superclipping: moving unsupported energy into a named mechanism would launder
# it. The order below is a precedence, and the first test is the one that
# matters — whether the physics supports the claim at all.
# --------------------------------------------------------------------------- #
OTHER_REGEN_SUBSTATES = (
    "MODEL_RESIDUAL_REGEN",   # no observable loss beyond drag: the model's own error
    "THROTTLE_TRANSITION",    # the pedal was moving; a transient, not a state
    "NON_BRAKE_DECEL",        # really slowing, off the brake, but not a lift & coast
    "CORNER_PARTIAL",         # part throttle through a corner
    "STRAIGHT_LIFT_UNKNOWN",  # lifting on a straight, without the L&C signature
    "UNCLASSIFIED",           # everything the five above did not claim
)

SUBSTATE_LABELS = {
    "MODEL_RESIDUAL_REGEN": "Residual del modelo",
    "THROTTLE_TRANSITION": "Transicion de pedal",
    "NON_BRAKE_DECEL": "Deceleracion sin freno",
    "CORNER_PARTIAL": "Gas parcial en curva",
    "STRAIGHT_LIFT_UNKNOWN": "Levantada en recta",
    "UNCLASSIFIED": "Sin clasificar",
}

# How much observable loss beyond drag counts as evidence that something is
# taking power out of the wheels. Below this there is nothing to attribute.
SUPPORT_THRESHOLD_KW = 25.0
# How fast the pedal has to be moving, in percent per interval, for the interval
# to be a transition rather than a state.
TRANSITION_THROTTLE_RATE = 20.0

RECOVERY_STATES = ("BRAKING_REGEN", "LIFT_COAST_REGEN", "PARTIAL_THROTTLE_REGEN",
                   "SUPERCLIPPING", "OTHER_REGEN")
DEPLOY_STATES = ("DEPLOY", "CLIPPING", "REGULATORY_TAPER")

STATE_LABELS = {
    "SUPERCLIPPING": "Superclipping",
    "BRAKING_REGEN": "Recuperación en frenada",
    "LIFT_COAST_REGEN": "Lift & coast",
    "PARTIAL_THROTTLE_REGEN": "Gas parcial",
    "OTHER_REGEN": "Otra recuperación",
    "CLIPPING": "Clipping",
    "REGULATORY_TAPER": "Recorte reglamentario",
    "DEPLOY": "Despliegue",
    "NEUTRAL": "Neutro",
    "UNKNOWN": "Sin datos",
}


# --------------------------------------------------------------------------- #
# 1. Conditioning — raw, filtered and derived kept apart
# --------------------------------------------------------------------------- #
@dataclass
class LapSignals:
    """One lap's channels on their real timebase, plus what was done to them.

    ``raw`` is exactly what FastF1 published. ``filtered`` is the same channels
    after outlier rejection. Nothing here is resampled or interpolated: the
    energy model runs on the timebase the car logged on, and only the results
    are ever put on a display grid.

    The one exception is the road profile. Elevation comes from the position
    feed, which is logged at its own rate, so ``z`` is the road's height read off
    at the car's distances. That is interpolating a property of the *track*, not
    of the car, and it is called out here because it is the only interpolation
    upstream of a number.
    """
    t: np.ndarray
    v: np.ndarray            # m/s
    d: np.ndarray            # m
    z: np.ndarray            # m
    throttle: np.ndarray     # %
    brake: np.ndarray        # bool
    gear: np.ndarray
    rpm: np.ndarray
    curvature: np.ndarray    # 1/m, from the logged racing line
    raw: dict = field(default_factory=dict)
    dropped: int = 0
    gaps: int = 0
    quality: dict = field(default_factory=dict)
    notes: list = field(default_factory=list)

    @property
    def n(self) -> int:
        return int(self.t.size)


def air_density(session, params_rho: float | None = None) -> tuple[float, str]:
    """Air density from the session's own weather, or the default with a note.

    Drag scales with density, and density moves by 10 % between a cold morning
    practice and a hot afternoon race. Reading it off the weather trace removes
    one assumption instead of hiding it.
    """
    if params_rho is not None:
        return params_rho, "fijada"
    try:
        wx = session.weather_data
        if wx is None or wx.empty:
            return DEFAULT_RHO, "sin datos meteorológicos"
        temp_c = float(pd.to_numeric(wx["AirTemp"], errors="coerce").median())
        pressure_hpa = float(pd.to_numeric(wx["Pressure"], errors="coerce").median())
        if not (np.isfinite(temp_c) and np.isfinite(pressure_hpa)):
            return DEFAULT_RHO, "sin datos meteorológicos"
        if not (-20 < temp_c < 60 and 800 < pressure_hpa < 1100):
            return DEFAULT_RHO, "meteorología fuera de rango"
        rho = (pressure_hpa * 100.0) / (R_AIR * (temp_c + 273.15))
        return float(rho), f"{temp_c:.0f} °C · {pressure_hpa:.0f} hPa"
    except Exception:  # noqa: BLE001
        return DEFAULT_RHO, "sin datos meteorológicos"


def condition_lap(car: pd.DataFrame, position: pd.DataFrame | None) -> LapSignals | None:
    """Turn one lap's raw car data into the signals the model runs on.

    ``car`` must be ``lap.get_car_data().add_distance()`` — the ORIGINAL car
    channels, not ``get_telemetry()``. The merged frame interleaves car samples
    with position samples and interpolates between them, which doubles the
    apparent sample count without adding a single new measurement of speed, and
    an energy model run on it would be integrating its own interpolation.
    """
    if car is None or car.empty or "Speed" not in car or "Time" not in car:
        return None
    quality = telemetry_quality(car)

    t = car["Time"].dt.total_seconds().to_numpy(dtype=float)
    v_kmh = pd.to_numeric(car["Speed"], errors="coerce").to_numpy(dtype=float)
    d = (pd.to_numeric(car["Distance"], errors="coerce").to_numpy(dtype=float)
         if "Distance" in car else np.full_like(t, np.nan))
    thr = pd.to_numeric(car["Throttle"], errors="coerce").to_numpy(dtype=float)
    brk = pd.to_numeric(car["Brake"], errors="coerce").to_numpy(dtype=float) > DRIVING_STATE["brake_active"]
    gear = pd.to_numeric(car["nGear"], errors="coerce").to_numpy(dtype=float)
    rpm = pd.to_numeric(car["RPM"], errors="coerce").to_numpy(dtype=float)

    raw = {"t": t.copy(), "speed": v_kmh.copy(), "throttle": thr.copy(), "rpm": rpm.copy()}

    # Outlier rejection: a sample with a non-finite or non-physical reading, or
    # one that does not advance the clock, cannot carry an interval.
    ok = (np.isfinite(t) & np.isfinite(v_kmh) & np.isfinite(d)
          & np.isfinite(thr) & np.isfinite(rpm) & np.isfinite(gear)
          & (v_kmh >= 0) & (v_kmh < 400) & (rpm >= 0) & (rpm < 20000))
    ok[1:] &= np.diff(t) > 0
    dropped = int((~ok).sum())
    if ok.sum() < ENERGY_THRESHOLDS["min_samples"]:
        return None
    t, v_kmh, d, thr, brk, gear, rpm = (a[ok] for a in (t, v_kmh, d, thr, brk, gear, rpm))

    notes = []
    if dropped:
        notes.append(f"{dropped} muestras descartadas por lectura no física o reloj no monótono.")

    gaps = int((np.diff(t) > ENERGY_THRESHOLDS["max_gap_s"]).sum())
    if gaps:
        notes.append(f"{gaps} huecos de más de {ENERGY_THRESHOLDS['max_gap_s']:.2f} s: "
                     "esos intervalos no aportan energía a la cuenta.")

    # Road profile and racing-line curvature, from the position feed. Both are
    # properties of the track read at the car's distances.
    z = np.zeros_like(d)
    curvature = np.zeros_like(d)
    if position is not None and not position.empty and "Distance" in position:
        pd_dist = pd.to_numeric(position["Distance"], errors="coerce").to_numpy(dtype=float)
        good = np.isfinite(pd_dist)
        if good.sum() > 20:
            if "Z" in position:
                pz = pd.to_numeric(position["Z"], errors="coerce").to_numpy(dtype=float) / 10.0
                m = good & np.isfinite(pz)
                if m.sum() > 20:
                    z = np.interp(d, pd_dist[m], pz[m])
            if "X" in position and "Y" in position:
                px = pd.to_numeric(position["X"], errors="coerce").to_numpy(dtype=float)
                py = pd.to_numeric(position["Y"], errors="coerce").to_numpy(dtype=float)
                m = good & np.isfinite(px) & np.isfinite(py)
                if m.sum() > 30:
                    curvature = _curvature(pd_dist[m], px[m], py[m], d)
    else:
        notes.append("Sin datos de posición: el desnivel y la curvatura entran como cero.")

    return LapSignals(t=t, v=v_kmh / 3.6, d=d, z=z, throttle=thr, brake=brk,
                      gear=gear, rpm=rpm, curvature=curvature, raw=raw,
                      dropped=dropped, gaps=gaps, quality=quality, notes=notes)


def _curvature(dist, x, y, grid):
    """Curvature of the logged racing line, sampled onto ``grid``.

    Only used to answer "was this a straight?", so it is smoothed hard: the
    question is about the shape of a hundred metres of track, not about the
    instant.
    """
    from metrics import smooth, _median_filter, _fill_gaps

    xs, ys = smooth(x, 9), smooth(y, 9)
    heading = np.unwrap(np.arctan2(np.gradient(ys), np.gradient(xs)))
    step = np.gradient(dist)
    step = np.where(np.abs(step) < 0.5, np.nan, step)
    k = _fill_gaps(np.gradient(heading) / step)
    k = np.clip(_median_filter(k, 7), -1 / 8.0, 1 / 8.0)
    k = smooth(np.abs(k), 11)
    return np.interp(grid, dist, k)


# --------------------------------------------------------------------------- #
# 2. Longitudinal energy balance
#
# The model is written in ENERGY per interval, not power per sample, and that is
# not a stylistic choice. The public feed samples at roughly 4 Hz with the speed
# channel latching between updates, so differentiating it sample by sample
# reports 1.9 g of longitudinal acceleration at 180 km/h — which no F1 car does.
# Integrated over an interval, the kinetic term is exactly
# 1/2 m (v2^2 - v1^2): no derivative, no noise amplification, and over a closed
# lap the whole chain of them telescopes to nearly zero. The lap total is
# therefore decided by drag, rolling and gradient, which is exactly where the
# real uncertainty is, rather than by sampling artefacts.
# --------------------------------------------------------------------------- #
@dataclass
class Dynamics:
    dt: np.ndarray
    dd: np.ndarray
    v_mid: np.ndarray        # m/s
    rpm_mid: np.ndarray
    throttle_mid: np.ndarray
    brake_mid: np.ndarray
    gear_mid: np.ndarray
    gear_change: np.ndarray
    curvature_mid: np.ndarray
    physical: np.ndarray     # intervals whose implied acceleration a car could produce
    e_kinetic: np.ndarray    # J
    e_aero: np.ndarray
    e_rolling: np.ndarray
    e_gradient: np.ndarray
    e_wheel: np.ndarray
    p_wheel_kw: np.ndarray
    p_crank_kw: np.ndarray
    usable: np.ndarray       # intervals short enough to carry an energy claim


def longitudinal_balance(sig: LapSignals, p: VehicleParams) -> Dynamics:
    """Energy through the wheels, interval by interval.

        dE_wheel = dE_kinetic + dE_aero + dE_rolling + dE_gradient

    with

        dE_kinetic  = 1/2 m_eff (v2^2 - v1^2)
        dE_aero     = 1/2 rho CdA integral(v^3 dt)
        dE_rolling  = Crr (m g ds + 1/2 rho ClA integral(v^2 ds))
        dE_gradient = m g dz

    The rolling term carries the aerodynamic load as well as the weight: at
    280 km/h an F1 car presses on its tyres with more than twice its own mass,
    and leaving that out would put the whole of it into the drag term instead.
    """
    t, v, d, z = sig.t, sig.v, sig.d, sig.z
    dt = np.diff(t)
    dd = np.clip(np.diff(d), 0.0, None)
    dz = np.diff(z)
    v1, v2 = v[:-1], v[1:]

    m = p.total_mass
    m_eff = p.effective_mass

    e_kin = 0.5 * m_eff * (v2 ** 2 - v1 ** 2)
    # Trapezoid on v^3 and v^2: the integrals the terms actually contain.
    e_aero = 0.5 * p.rho * p.cda_m2 * 0.5 * (v1 ** 3 + v2 ** 3) * dt
    v2_mid = 0.5 * (v1 ** 2 + v2 ** 2)
    e_roll = p.crr * (m * G * dd + 0.5 * p.rho * p.cla_m2 * v2_mid * dd)
    e_grade = m * G * dz
    e_wheel = e_kin + e_aero + e_roll + e_grade

    usable = dt <= ENERGY_THRESHOLDS["max_gap_s"]
    safe_dt = np.where(dt > 0, dt, np.nan)
    p_wheel = e_wheel / safe_dt / 1000.0

    # Which intervals describe a car, and which describe the telemetry.
    #
    # The speed channel latches: it holds a value while rpm keeps climbing, then
    # jumps to catch up. That produces single intervals implying 15 m/s^2 at
    # 200 km/h — 1.5 g, which no Formula 1 car does at that speed — and the
    # model then reports power the regulation forbids, on every lap, at every
    # drag area. It is a floor of about 0.02 MJ per lap that has nothing to do
    # with the parameter being fitted, and while it was in the shortfall the
    # identification could not see past it.
    #
    # These intervals stay in the ENERGY accounting, because a latch under-reads
    # and then over-reads and the pair very nearly cancels. What they are kept
    # out of is the question "could the power unit have supplied this instant",
    # which is meaningless when the instant is an artefact.
    accel = np.divide(v2 - v1, safe_dt, out=np.zeros_like(v1), where=np.isfinite(safe_dt))
    physical = np.abs(accel) <= ENERGY_THRESHOLDS["max_tractive_g"] * G

    # Driveline losses point the right way in both directions: pushing the car
    # costs more at the crank than arrives at the wheel, and braking through the
    # driveline delivers less to the crank than the wheel gave up.
    p_crank = np.where(p_wheel > 0, p_wheel / p.eta_driveline, p_wheel * p.eta_driveline)

    return Dynamics(
        dt=dt, dd=dd, v_mid=0.5 * (v1 + v2),
        rpm_mid=0.5 * (sig.rpm[:-1] + sig.rpm[1:]),
        throttle_mid=0.5 * (sig.throttle[:-1] + sig.throttle[1:]),
        brake_mid=sig.brake[:-1] | sig.brake[1:],
        gear_mid=np.maximum(sig.gear[:-1], sig.gear[1:]),
        gear_change=sig.gear[:-1] != sig.gear[1:],
        curvature_mid=0.5 * (sig.curvature[:-1] + sig.curvature[1:]),
        physical=physical,
        e_kinetic=e_kin, e_aero=e_aero, e_rolling=e_roll, e_gradient=e_grade,
        e_wheel=e_wheel, p_wheel_kw=p_wheel, p_crank_kw=p_crank, usable=usable)


# --------------------------------------------------------------------------- #
# 3. The ICE, bounded by the regulation rather than guessed
# --------------------------------------------------------------------------- #
def ice_power_kw(dyn: Dynamics, p: VehicleParams) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    """Estimated ICE crank power, and the ceiling and floor it lives between.

    The ceiling is not invented: Articles C5.2.3 and C5.2.4 cap the fuel energy
    flow as a function of engine speed, and one thermal efficiency turns that
    into a power. At 8 000 rpm the cap is 2 325 MJ/h, which at 48 % is 310 kW —
    about 370 Nm from a 1.6 V6 turbo, which is the right sort of number. The
    floor is Article C5.12.3, the most negative torque the driver demand map is
    allowed to reach, which is what engine braking is.

    Between them the pedal interpolates. Article C5.12.1 requires the demand map
    to be monotonic in pedal position, so a monotonic interpolation is the
    weakest assumption that respects the rule — and it is an ASSUMPTION about
    strategy, not a measurement. It is also the single largest source of error
    in this module: the real split between ICE and MGU-K at part throttle is the
    team's own strategy, and nothing in the public feed reveals it.
    """
    n = dyn.rpm_mid
    fuel_ceiling = p.eta_thermal * fuel_energy_flow_max_mj_h(n) / 3.6

    # The traction ceiling, and it earns its place.
    #
    # Without it the model believes a car at full throttle is always making the
    # power its fuel allowance permits — and at 140 km/h out of a slow corner
    # that is roughly twice what the rear tyres can put down. The residual then
    # comes out hugely negative and the model reports a car HARVESTING 200 kW
    # while accelerating hard out of a hairpin, which is nonsense. The synthetic
    # "pure deployment" lap is what caught it: a lap with no lift anywhere came
    # back with half a megajoule of recovery on it.
    #
    # So the ICE is also bounded by what the driven axle can transmit, with the
    # aerodynamic load included — at 280 km/h a 2026 car presses on its tyres
    # with more than twice its own weight, which is why the ceiling stops
    # binding at speed and the fuel allowance takes over again.
    v = np.maximum(dyn.v_mid, 1.0)
    normal_load = p.driven_axle_share * (p.total_mass * G + 0.5 * p.rho * p.cla_m2 * v ** 2)
    traction_ceiling = p.mu_long * normal_load * v / 1000.0 / max(p.eta_driveline, 1e-6)

    ceiling = np.minimum(fuel_ceiling, traction_ceiling)
    floor = ice_min_power_kw(n)
    pedal = np.clip(dyn.throttle_mid / 100.0, 0.0, 1.0)
    return floor + pedal * (ceiling - floor), ceiling, floor


# --------------------------------------------------------------------------- #
# 4. MGU-K power — the residual, held inside the regulation
# --------------------------------------------------------------------------- #
@dataclass
class MgukEstimate:
    p_mech_kw: np.ndarray       # at the crankshaft, before the clamp
    p_mech_clamped_kw: np.ndarray
    p_dc_kw: np.ndarray         # at the HV DC bus — the quantity the ES sees
    deploy_ceiling_kw: np.ndarray
    regen_floor_kw: np.ndarray
    friction_brake_kw: np.ndarray   # dissipated in the discs, >= 0
    shortfall_kw: np.ndarray        # propulsion demanded that nothing can supply
    residual_mj: float              # the shortfall, integrated. Model error.


def estimate_mguk_power(dyn: Dynamics, p: VehicleParams, reg: EnergyRegulation,
                        mode: str = "normal") -> MgukEstimate:
    """MGU-K power as the part of the crank power the ICE cannot account for.

    Then held inside every limit the regulation imposes at that instant:

      * Article C5.2.8, the deployment power as a function of car speed;
      * Article C5.2.7, 350 kW absolute, which caps recovery as well because
        the article says "absolute", not "propulsive";
      * Article C5.2.11, 500 Nm at the crankshaft — which below about 6 700 rpm
        binds harder than 350 kW does, so it is in the model and not a footnote.

    What the clamp takes off has two completely different meanings depending on
    its sign, and collapsing them was the first thing this model got wrong.

    **Negative** — the physics wanted more retardation than the MGU-K may
    legally absorb. That is not an error: it is the friction brakes. Braking a
    car from 320 km/h releases something like 2.5 MW at the wheels and the
    regulation caps the MGU-K at 350 kW, so the discs take the other 85 % of it
    on every heavy stop. Article 12 of the brief is exactly this point: the fall
    in kinetic energy is NOT the energy recovered. It is kept as
    ``friction_brake_kw`` and never counted as recovery.

    **Positive** — the physics wanted more propulsion than the ICE and the MGU-K
    together are allowed to produce. Nothing on the car can supply that, so it
    is genuine model error: the drag assumption is too high, the thermal
    efficiency too low, or the speed trace has been over-read. That is
    ``shortfall_kw``, it is what ``residual_mj`` integrates, and it is one of
    the inputs to the confidence grade.
    """
    p_ice, _, _ = ice_power_kw(dyn, p)
    p_k_mech = dyn.p_crank_kw - p_ice

    v_kmh = dyn.v_mid * 3.6
    torque_kw = mguk_torque_power_kw(dyn.rpm_mid)
    # The deployment ceiling is a DC limit; the mechanical side of it is larger
    # by the drive efficiency, so the comparison is made in the right units.
    deploy_dc = np.minimum(envelope_kw(v_kmh, mode), MAX_ERSK_DC_KW)
    deploy_mech = np.minimum(deploy_dc * p.eta_deploy, torque_kw)
    regen_dc = -np.minimum(MAX_ERSK_DC_KW, torque_kw * p.eta_regen)
    regen_mech = regen_dc / max(p.eta_regen, 1e-6)

    clamped = np.clip(p_k_mech, regen_mech, deploy_mech)

    # Both of these are accounted at the WHEEL, because that is where the discs
    # act — they are not on the far side of the gearbox from the road, and
    # converting them through the driveline the way the PU's own power has to be
    # converted put a systematic 150 kW into every braking zone.
    p_crank_model = p_ice + clamped
    p_wheel_pu = np.where(p_crank_model > 0,
                          p_crank_model * p.eta_driveline,
                          p_crank_model / p.eta_driveline)
    friction = np.maximum(p_wheel_pu - dyn.p_wheel_kw, 0.0)   # the discs
    shortfall = np.maximum(dyn.p_wheel_kw - p_wheel_pu, 0.0)  # nothing supplies this

    p_dc = np.where(clamped > 0, clamped / p.eta_deploy, clamped * p.eta_regen)
    # Belt and braces: after the efficiency conversion the DC side must still
    # respect C5.2.7 and C5.2.8 exactly.
    p_dc = np.clip(p_dc, regen_dc, deploy_dc)

    ok = dyn.usable & dyn.physical & np.isfinite(shortfall)
    residual_mj = float(np.sum(shortfall[ok] * dyn.dt[ok]) / 1000.0)

    return MgukEstimate(p_mech_kw=p_k_mech, p_mech_clamped_kw=clamped, p_dc_kw=p_dc,
                        deploy_ceiling_kw=deploy_dc, regen_floor_kw=regen_dc,
                        friction_brake_kw=friction, shortfall_kw=shortfall,
                        residual_mj=residual_mj)


# --------------------------------------------------------------------------- #
# 5. Energy Store state
# --------------------------------------------------------------------------- #
@dataclass
class StoreState:
    energy_mj: np.ndarray | None    # per sample, absolute, when it is pinned
    delta_mj: np.ndarray            # per sample, relative to the lap start
    e0_mj: float | None
    e0_low_mj: float | None
    e0_high_mj: float | None
    absolute: bool                  # False -> only the RELATIVE trace is honest
    span_mj: float
    deployed_mj: float
    recovered_mj: float
    feasible: bool
    recharge_excess_mj: float = 0.0
    # The per-interval energy AFTER the per-lap recharge cap of C5.2.10 has been
    # applied. Every consumer reads this rather than re-deriving it from the
    # power trace, because the cap is cumulative and cannot be seen from one
    # interval — and a breakdown built from the uncapped power stopped adding up
    # to a capped total by exactly the energy the regulation refused.
    step_mj: np.ndarray | None = None
    reason: str = ""


def _recharge_cap(reg: EnergyRegulation) -> float | None:
    """The most a lap may recharge under ANY determination the FIA could make."""
    lim = reg.limits.get("recharge_per_lap")
    if lim is None:
        return None
    return lim.value if lim.known else lim.high


def estimate_energy_store_state(dyn: Dynamics, mguk: MgukEstimate,
                                window_mj: float = ES_WINDOW_MJ,
                                recharge_cap_mj: float | None = None) -> StoreState:
    """Where the Energy Store sat through the lap, in the 4 MJ window of C5.2.9.

    With the sign convention of this module,

        E[k+1] = E[k] - P_DC[k] dt[k]

    which leaves the whole trace determined up to one unknown, the level it
    started at. That level is not guessed and it is certainly not set to 100 %.
    Writing the cumulative term as C[k], every constraint the regulation imposes

        0 <= E0 + C[k] <= W   for every k

    collapses to a single interval for E0:

        E0 in [ -min(C), W - max(C) ]

    Three things follow, and all three are reported rather than hidden:

    * if ``max(C) - min(C) > W`` the lap cannot be reconstructed inside the
      regulatory window at all. The model is wrong somewhere and says so;
    * if the interval is narrow, the absolute level IS pinned, and its width is
      the honest uncertainty on it;
    * if the interval is wide, the absolute level is underdetermined and only
      the RELATIVE trace means anything. The midpoint is taken so that neither
      end saturates, and ``absolute`` comes back False so the UI shows a delta
      instead of inventing a percentage.
    """
    dt = np.where(dyn.usable, dyn.dt, 0.0)
    p_dc = np.nan_to_num(mguk.p_dc_kw, nan=0.0)
    step_mj = p_dc * dt / 1000.0            # positive = discharge

    # Article C5.2.10 caps recharge per lap, and it is a CUMULATIVE limit — so
    # unlike every other constraint in this model it cannot be applied sample by
    # sample. Once the lap's allowance is spent the MGU-K may not take any more,
    # whatever the braking event offers.
    #
    # The cap used is the highest the regulation permits under any FIA
    # determination, because the value applied to a given Competition is not
    # public. Exceeding THAT is not a strategy choice, it is impossible — so
    # when the model asks for more, the excess is recorded and held against the
    # confidence grade rather than quietly published as recovered energy. NOR's
    # Hungary race lap wanted 8.78 MJ, and that was the calibration being wrong,
    # not the car being clever.
    excess = 0.0
    if recharge_cap_mj is not None and recharge_cap_mj > 0:
        harvested = 0.0
        for k in range(step_mj.size):
            if step_mj[k] >= 0:
                continue
            take = -step_mj[k]
            room = recharge_cap_mj - harvested
            if room <= 0:
                excess += take
                step_mj[k] = 0.0
            elif take > room:
                excess += take - room
                step_mj[k] = -room
                harvested = recharge_cap_mj
            else:
                harvested += take

    cumulative = np.concatenate(([0.0], -np.cumsum(step_mj)))
    lo, hi = float(np.min(cumulative)), float(np.max(cumulative))
    span = hi - lo

    deployed = float(np.sum(np.maximum(step_mj, 0.0)))
    recovered = float(-np.sum(np.minimum(step_mj, 0.0)))

    if span > window_mj + 1e-9:
        return StoreState(
            energy_mj=None, delta_mj=cumulative, e0_mj=None,
            e0_low_mj=None, e0_high_mj=None, absolute=False, span_mj=span,
            deployed_mj=deployed, recovered_mj=recovered, feasible=False,
            recharge_excess_mj=excess, step_mj=step_mj,
            reason=(f"El recorrido energético reconstruido ({span:.2f} MJ) no cabe en la "
                    f"ventana de {window_mj:.1f} MJ del artículo C5.2.9. El modelo no "
                    "puede describir esta vuelta y no publica un SoC."))

    e0_low = -lo
    e0_high = window_mj - hi
    e0 = 0.5 * (e0_low + e0_high)
    width = e0_high - e0_low
    # "Pinned" means the window leaves less room for the starting level than a
    # quarter of itself. Past that the absolute number is a choice, not a result.
    absolute = width <= window_mj * 0.25

    return StoreState(
        energy_mj=e0 + cumulative, delta_mj=cumulative, e0_mj=e0,
        e0_low_mj=e0_low, e0_high_mj=e0_high, absolute=absolute, span_mj=span,
        deployed_mj=deployed, recovered_mj=recovered, feasible=True,
        recharge_excess_mj=excess, step_mj=step_mj,
        reason="" if absolute else
        (f"El nivel absoluto no queda determinado: cualquier arranque entre "
         f"{e0_low:.2f} y {e0_high:.2f} MJ satisface las restricciones. "
         "Se publica el estado RELATIVO."))


# --------------------------------------------------------------------------- #
# 6. Driving states, mutually exclusive by construction
# --------------------------------------------------------------------------- #
def _unexplained_loss_kw(dyn: Dynamics) -> np.ndarray:
    """How much more energy the car is shedding than resistance accounts for.

    Positive means something beyond aerodynamic drag, rolling resistance and
    gradient is taking power out of the wheels. It is computed from the speed
    trace and the vehicle parameters only — it never sees the estimated MGU-K
    power — so it can be used to ask whether a claim of recovery has any
    observable support behind it.
    """
    safe = np.where(dyn.dt > 0, dyn.dt, np.nan)
    resist = (dyn.e_aero + dyn.e_rolling + dyn.e_gradient) / safe / 1000.0
    kinetic = dyn.e_kinetic / safe / 1000.0
    return np.nan_to_num(-kinetic - resist, nan=0.0)


def classify_other_regen(sig: LapSignals, dyn: Dynamics,
                         mask: np.ndarray) -> np.ndarray:
    """Split the OTHER_REGEN intervals into six mutually exclusive reasons.

    Returns an array of substate names, empty string outside ``mask``. The
    precedence is deliberate: an interval with no observable support is called
    what it is BEFORE anything gets to describe where on the circuit it was,
    because "part throttle through a corner" is a location and
    "the model is wrong here" is a diagnosis.
    """
    out = np.full(dyn.dt.size, "", dtype=object)
    if not mask.any():
        return out

    support = _unexplained_loss_kw(dyn)
    thr = dyn.throttle_mid
    rate = np.abs(np.diff(np.concatenate(([thr[0]], thr))))
    curv = dyn.curvature_mid
    coast = DRIVING_STATE["coast_throttle_pct"]
    full = ENERGY_THRESHOLDS["superclip_throttle_pct"]

    free = mask.copy()

    m = free & (support <= SUPPORT_THRESHOLD_KW)
    out[m] = "MODEL_RESIDUAL_REGEN"
    free &= ~m

    m = free & (rate >= TRANSITION_THROTTLE_RATE)
    out[m] = "THROTTLE_TRANSITION"
    free &= ~m

    m = free & (thr <= coast) & (curv <= ENERGY_THRESHOLDS["superclip_max_curvature"])
    out[m] = "STRAIGHT_LIFT_UNKNOWN"
    free &= ~m

    m = free & (curv > ENERGY_THRESHOLDS["clipping_max_curvature"]) & (thr < full)
    out[m] = "CORNER_PARTIAL"
    free &= ~m

    m = free & (support > SUPPORT_THRESHOLD_KW)
    out[m] = "NON_BRAKE_DECEL"
    free &= ~m

    out[free] = "UNCLASSIFIED"
    return out


def substate_totals(substate: np.ndarray, dyn: Dynamics,
                    step_mj: np.ndarray | None, recovered_mj: float) -> dict:
    """Megajoules, share of total recovery and sample count, per sub-state."""
    dt = np.where(dyn.usable, dyn.dt, 0.0)
    if step_mj is None:
        step_mj = np.nan_to_num(dyn.p_wheel_kw, nan=0.0) * 0.0
    out = {}
    for name in OTHER_REGEN_SUBSTATES:
        m = substate == name
        energy = float(-np.sum(np.minimum(step_mj[m], 0.0))) if m.any() else 0.0
        out[name] = {
            "energyMj": num(energy, 4),
            "shareOfRecovery": num(energy / recovered_mj * 100 if recovered_mj > 0 else 0.0, 2),
            "samples": int(m.sum()),
            "seconds": num(float(np.sum(dt[m])), 2),
            "label": SUBSTATE_LABELS[name],
        }
    return out


class DeployBaseline:
    """What this car normally deploys at a given speed and gear.

    Clipping cannot honestly be defined against the regulatory ceiling. The
    ceiling is 350 kW everywhere below 290 km/h, and a car accelerating out of a
    second-gear hairpin is traction-limited long before it is energy-limited —
    measuring it against 350 kW labels most of a lap as clipping, which is what
    the first version of this detector did.

    So the baseline is empirical: the high quantile of what the SAME team's cars
    were estimated to deploy, in the same session, at the same speed and in the
    same gear. Two things follow. Clipping becomes a statement about this car
    against itself — "here it is deploying much less than it does everywhere
    else at this speed" — which is what clipping actually is. And the systematic
    error in the drag and thermal-efficiency assumptions largely cancels,
    because it sits in the baseline and in the sample alike.

    The regulatory ceiling still caps the baseline, because nothing the car did
    elsewhere licenses a claim above what Article C5.2.8 allows.
    """

    BIN_KMH = 20.0
    QUANTILE = 0.85
    MIN_SAMPLES = 6

    def __init__(self, speed_kmh, gear, p_dc_kw, weight):
        self.table = {}
        self.by_speed = {}
        v = np.asarray(speed_kmh, dtype=float)
        g = np.asarray(gear, dtype=float)
        p = np.asarray(p_dc_kw, dtype=float)
        w = np.asarray(weight, dtype=bool)
        if v.size == 0:
            return
        bins = np.floor(v / self.BIN_KMH).astype(int)
        for b in np.unique(bins[w]):
            m = w & (bins == b)
            if m.sum() >= self.MIN_SAMPLES:
                self.by_speed[int(b)] = float(np.quantile(p[m], self.QUANTILE))
            for gg in np.unique(g[m]):
                mm = m & (g == gg)
                if mm.sum() >= self.MIN_SAMPLES:
                    self.table[(int(b), int(gg))] = float(np.quantile(p[mm], self.QUANTILE))

    @property
    def usable(self) -> bool:
        return bool(self.by_speed)

    def expected_kw(self, speed_kmh, gear, ceiling_kw):
        """The baseline, capped by the regulation, for a whole array at once."""
        v = np.asarray(speed_kmh, dtype=float)
        g = np.asarray(gear, dtype=float)
        out = np.array(ceiling_kw, dtype=float, copy=True)
        if not self.usable:
            return out
        bins = np.floor(v / self.BIN_KMH).astype(int)
        for i in range(v.size):
            key = (int(bins[i]), int(g[i]))
            value = self.table.get(key)
            if value is None:
                value = self.by_speed.get(int(bins[i]))
            if value is not None:
                out[i] = min(out[i], value)
        return out

    def to_json(self) -> dict:
        return {
            "binKmh": self.BIN_KMH, "quantile": self.QUANTILE,
            "bySpeed": {str(int(k * self.BIN_KMH)): num(v, 1)
                        for k, v in sorted(self.by_speed.items())},
            "cells": len(self.table),
        }


def build_deploy_baseline(entries: list) -> DeployBaseline:
    """Pool a team's laps into one baseline. ``entries`` are (dyn, mguk) pairs."""
    speed, gear, power, mask = [], [], [], []
    for dyn, mguk in entries:
        p_dc = np.nan_to_num(mguk.p_dc_kw, nan=0.0)
        speed.append(dyn.v_mid * 3.6)
        gear.append(np.round(dyn.gear_mid))
        power.append(p_dc)
        mask.append(dyn.usable & (dyn.throttle_mid >= ENERGY_THRESHOLDS["superclip_throttle_pct"])
                    & ~dyn.brake_mid & ~dyn.gear_change)
    if not speed:
        return DeployBaseline([], [], [], [])
    return DeployBaseline(np.concatenate(speed), np.concatenate(gear),
                          np.concatenate(power), np.concatenate(mask))


def classify_energy_states(sig: LapSignals, dyn: Dynamics, mguk: MgukEstimate,
                           noise_floor_kw: float,
                           baseline: "DeployBaseline | None" = None) -> tuple[np.ndarray, dict]:
    """One state per interval, decided in the precedence order of STATE_ORDER.

    Every interval gets exactly one label. That is what lets the recovery
    breakdown add up to the recovery total without a fudge factor, and it is
    checked rather than asserted — ``validate_energy.py`` recomputes the masks
    and fails if any interval lands in two states or in none.
    """
    th = ENERGY_THRESHOLDS
    n = dyn.dt.size
    state = np.full(n, "UNKNOWN", dtype=object)

    p_dc = mguk.p_dc_kw
    v_kmh = dyn.v_mid * 3.6
    thr = dyn.throttle_mid
    brake = dyn.brake_mid
    curv = dyn.curvature_mid
    ceiling = mguk.deploy_ceiling_kw

    known = dyn.usable & np.isfinite(p_dc)
    regen = known & (p_dc < -th["neutral_kw"])
    deploy = known & (p_dc > th["neutral_kw"])
    neutral = known & ~regen & ~deploy

    # A run of intervals all satisfying `mask` and lasting at least `seconds`.
    def sustained(mask, seconds):
        out = np.zeros(n, dtype=bool)
        i = 0
        while i < n:
            if not mask[i]:
                i += 1
                continue
            j = i
            while j < n and mask[j]:
                j += 1
            if float(np.sum(dyn.dt[i:j])) >= seconds:
                out[i:j] = True
            i = j
        return out

    # --- 1. Superclipping: charging at full throttle, on a straight, fast.
    #
    # And, crucially, the car has to be VISIBLY losing more speed than drag can
    # account for. Without that last condition the state rests entirely on the
    # model's own residual — and the residual is negative wherever the ICE
    # estimate is too high, which is a property of the engine map rather than of
    # the car. Measured against an adjudicator that never sees the estimate,
    # superclipping detected without it ran at 5 % precision: 76 false positives
    # against 4 real ones on a single Zandvoort session.
    #
    # The extra test is an observation, not a model output: at full throttle on
    # a straight, a car shedding more energy than aerodynamic drag, rolling
    # resistance and gradient explain has something taking power out of its
    # wheels, and the only candidate is the MGU-K.
    safe_dt = np.where(dyn.dt > 0, dyn.dt, np.nan)
    resist_kw = (dyn.e_aero + dyn.e_rolling + dyn.e_gradient) / safe_dt / 1000.0
    kinetic_kw = dyn.e_kinetic / safe_dt / 1000.0
    unexplained_kw = np.nan_to_num(-kinetic_kw - resist_kw, nan=0.0)

    superclip_raw = (regen & (thr >= th["superclip_throttle_pct"]) & ~brake
                     & (p_dc < -th["superclip_min_regen_kw"])
                     & (unexplained_kw > th["superclip_min_regen_kw"])
                     & (v_kmh >= th["superclip_min_speed_kmh"])
                     & (curv <= th["superclip_max_curvature"]))
    superclip = sustained(superclip_raw, th["superclip_min_duration_s"])
    state[superclip] = "SUPERCLIPPING"

    free = state == "UNKNOWN"
    # --- 2. Braking regen.
    m = free & regen & brake
    state[m] = "BRAKING_REGEN"

    free = state == "UNKNOWN"
    # --- 3. Lift & coast regen: off throttle, off brake.
    m = free & regen & ~brake & (thr <= DRIVING_STATE["coast_throttle_pct"])
    state[m] = "LIFT_COAST_REGEN"

    free = state == "UNKNOWN"
    # --- 4. Partial throttle regen.
    m = free & regen & ~brake & (thr > DRIVING_STATE["coast_throttle_pct"]) \
        & (thr < th["superclip_throttle_pct"])
    state[m] = "PARTIAL_THROTTLE_REGEN"

    free = state == "UNKNOWN"
    # --- 5. Anything else that charges. Exists so the breakdown closes exactly
    #        instead of quietly losing a few kilojoules.
    state[free & regen] = "OTHER_REGEN"

    free = state == "UNKNOWN"
    # --- 6. Clipping: deploying materially less than this car deploys elsewhere
    #        at the same speed and gear, at full throttle, with no other
    #        explanation. Measured against the empirical baseline, not against
    #        the regulatory ceiling — see DeployBaseline for why.
    expected = (baseline.expected_kw(v_kmh, dyn.gear_mid, ceiling)
                if (baseline is not None and baseline.usable) else ceiling)
    deficit = np.where(deploy | neutral, expected - np.maximum(p_dc, 0.0), 0.0)
    threshold = max(th["clipping_min_deficit_kw"], noise_floor_kw)
    excused = (dyn.gear_change | brake
               | (v_kmh < th["clipping_min_speed_kmh"])
               | (curv > th["clipping_max_curvature"])
               | ~dyn.usable)
    clip_raw = (free & (thr >= th["superclip_throttle_pct"]) & ~excused
                & (deficit > threshold) & (p_dc >= -th["neutral_kw"]))
    clipping = sustained(clip_raw, th["clipping_min_duration_s"])
    state[clipping] = "CLIPPING"

    # How sure the classifier is, per interval, and not merely whether it fired.
    #
    # A boolean hides the thing a reader most needs: whether a deficit cleared
    # the threshold by a hair or by a mile. The probability is a logistic in the
    # deficit measured in units of the model's own noise floor, so it answers
    # "how many noise floors below its own baseline is this car deploying" —
    # which is the question the threshold was a crude yes/no answer to, and it
    # moves smoothly when the noise floor moves.
    margin = np.zeros(n)
    ok = np.isfinite(deficit) & (threshold > 0)
    margin[ok] = (deficit[ok] - threshold) / max(threshold, 1e-6)
    clip_probability = np.where(
        free | clipping, 1.0 / (1.0 + np.exp(-2.2 * margin)), 0.0)
    clip_probability = np.where(excused, 0.0, clip_probability)
    clip_probability = np.where(thr >= th["superclip_throttle_pct"], clip_probability, 0.0)

    free = state == "UNKNOWN"
    # --- 7. Regulatory taper: the ceiling itself is reduced here, by speed.
    m = free & deploy & (ceiling < MAX_ERSK_DC_KW - 1.0)
    state[m] = "REGULATORY_TAPER"

    free = state == "UNKNOWN"
    state[free & deploy] = "DEPLOY"

    free = state == "UNKNOWN"
    state[free & neutral] = "NEUTRAL"

    info = {
        "clippingThresholdKw": num(threshold, 1),
        "noiseFloorKw": num(noise_floor_kw, 1),
        "taperOnsetKmh": num(taper_onset_kmh("normal"), 1),
        "baseline": baseline.to_json() if (baseline is not None and baseline.usable) else None,
    }
    substate = classify_other_regen(sig, dyn, state == "OTHER_REGEN")
    return (state, info, np.asarray(expected, dtype=float), clip_probability,
            substate)


def state_totals(state: np.ndarray, dyn: Dynamics, mguk: MgukEstimate,
                 step_mj: np.ndarray | None = None) -> dict:
    """Time, distance, energy and power, per state. The bookkeeping.

    Each state carries BOTH directions separately — ``deployMj`` and
    ``recoverMj`` — rather than one signed number, and that is what makes the
    breakdown close exactly.

    The reason it has to is subtle and it caught this model out once already.
    The classification calls anything under 15 kW "neutral", because that is the
    width of the model's own zero. But the Energy Store does not have a
    deadband: those sub-threshold intervals still charge and discharge it, by a
    few kJ each. Attributing energy only to the states that *look* like
    recovery therefore lost about 13 kJ a lap, and a breakdown that does not add
    up to its own total is a breakdown nobody should read. So every state
    reports both directions, and the missing kilojoules go where they belong —
    into the neutral state, visibly.
    """
    out = {}
    dt = np.where(dyn.usable, dyn.dt, 0.0)
    dd = np.where(dyn.usable, dyn.dd, 0.0)
    p_dc = np.nan_to_num(mguk.p_dc_kw, nan=0.0)
    if step_mj is None:
        step_mj = p_dc * dt / 1000.0
    total_t = float(np.sum(dt))
    total_d = float(np.sum(dd))
    for name in STATE_ORDER:
        m = state == name
        if not m.any():
            out[name] = {"seconds": 0.0, "metres": 0.0, "energyMj": 0.0,
                         "deployMj": 0.0, "recoverMj": 0.0,
                         "timePct": 0.0, "distancePct": 0.0, "events": 0,
                         "meanKw": None, "peakKw": None}
            continue
        seconds = float(np.sum(dt[m]))
        metres = float(np.sum(dd[m]))
        deploy = float(np.sum(np.maximum(step_mj[m], 0.0)))
        recover = float(-np.sum(np.minimum(step_mj[m], 0.0)))
        power = p_dc[m]
        out[name] = {
            "seconds": num(seconds, 2), "metres": num(metres, 1),
            "energyMj": num(deploy + recover, 4),
            "deployMj": num(deploy, 5), "recoverMj": num(recover, 5),
            "timePct": num(seconds / total_t * 100 if total_t else 0, 2),
            "distancePct": num(metres / total_d * 100 if total_d else 0, 2),
            "events": _event_count(m),
            "meanKw": num(float(np.sum(power * dt[m]) / seconds) if seconds else None, 1),
            "peakKw": num(float(power[np.argmax(np.abs(power))]), 1),
        }
    return out


def _event_count(mask) -> int:
    """How many separate runs of True there are."""
    if not mask.any():
        return 0
    return int(np.sum(mask[1:] & ~mask[:-1]) + (1 if mask[0] else 0))


# --------------------------------------------------------------------------- #
# 7. Peaks that were HELD
# --------------------------------------------------------------------------- #
def sustained_peak_kw(power_kw, dt, sign: int,
                      window_s: float | None = None) -> float | None:
    """The deepest power held for at least ``window_s``, in kW.

    The same rule the braking analysis already applies to deceleration, and for
    the same reason: at 4 Hz a single sample of a differentiated speed channel
    is one quarter of a second of evidence, which is enough for an artefact and
    not enough for a claim.
    """
    window_s = window_s or ENERGY_THRESHOLDS["peak_window_s"]
    p = np.asarray(power_kw, dtype=float) * sign
    dt = np.asarray(dt, dtype=float)
    if p.size == 0 or p.size != dt.size:
        return None
    t = np.concatenate(([0.0], np.cumsum(dt)))
    best = None
    j = 0
    for i in range(p.size):
        while t[i] - t[j] > window_s and j < i:
            j += 1
        if i <= j:
            continue
        held = float(np.nanmin(p[j:i + 1]))
        if np.isfinite(held) and (best is None or held > best):
            best = held
    return None if best is None else best * sign


# --------------------------------------------------------------------------- #
# 8. Uncertainty
# --------------------------------------------------------------------------- #
def sensitivity_band(sig: LapSignals, p: VehicleParams, reg: EnergyRegulation,
                     noise_floor_kw: float, cda_frac: float | None = None) -> dict:
    """How much the answer moves when the assumptions move.

    Each parameter is walked to both ends of its range on its own, the lap is
    re-solved, and the spread is recorded. The band is then the root-sum-square
    of the individual half-spreads — parameters that are not correlated do not
    all go wrong in the same direction at once, and adding them linearly would
    produce a band so wide it says nothing.

    The one place that is deliberately not root-sum-squared is the drag area,
    which is reported on its own as well: it dominates, and burying it in a
    combined number would hide the fact that it is the assumption the whole
    estimate rests on.
    """
    base = solve_lap(sig, p, reg, noise_floor_kw)
    if base is None:
        return {}
    keys = ("deployedMj", "recoveredMj", "socSpanPct")
    halves = {k: [] for k in keys}
    per_param = {}

    ranges = dict(SENSITIVITY_RANGES)
    if cda_frac is not None:
        # The MEASURED spread beats the assumed one. Where a calibration exists,
        # the disagreement between two cars of the same team is a real
        # observation of how well the parameter is pinned, and it is usually far
        # tighter than the +/-22 % prior — 2 % for McLaren at Zandvoort.
        ranges["cda_m2"] = max(cda_frac, 0.02)

    for name, delta in ranges.items():
        current = getattr(p, name)
        step = current * delta if name == "cda_m2" else delta
        lo_p = p.replace(**{name: max(current - step, 1e-6)})
        hi_p = p.replace(**{name: current + step})
        lo = solve_lap(sig, lo_p, reg, noise_floor_kw)
        hi = solve_lap(sig, hi_p, reg, noise_floor_kw)
        if lo is None or hi is None:
            continue
        entry = {}
        for k in keys:
            a, b = lo.get(k), hi.get(k)
            if a is None or b is None:
                continue
            half = abs(b - a) / 2.0
            halves[k].append(half)
            entry[k] = num(half, 3)
        per_param[name] = entry

    band = {}
    for k in keys:
        if halves[k]:
            band[k] = num(math.sqrt(sum(h * h for h in halves[k])), 3)
    return {"band": band, "byParameter": per_param,
            "ranges": {k: num(v, 4) for k, v in ranges.items()},
            "cdaFromCalibration": cda_frac is not None,
            "note": ("La eficiencia térmica y el área resistiva están confundidas entre "
                     "sí: se mueven por separado, así que la banda es conservadora.")}


def solve_lap(sig: LapSignals, p: VehicleParams, reg: EnergyRegulation,
              noise_floor_kw: float) -> dict | None:
    """One pass of the whole chain, returning only the headline numbers.

    Used by the sensitivity walk, which needs to run this dozens of times per
    lap and does not need the traces.
    """
    dyn = longitudinal_balance(sig, p)
    mguk = estimate_mguk_power(dyn, p, reg)
    window = reg.value("es_window", ES_WINDOW_MJ)
    store = estimate_energy_store_state(dyn, mguk, window, _recharge_cap(reg))
    if not store.feasible:
        return {"deployedMj": store.deployed_mj, "recoveredMj": store.recovered_mj,
                "socSpanPct": None, "feasible": False}
    return {
        "deployedMj": store.deployed_mj,
        "recoveredMj": store.recovered_mj,
        "socSpanPct": store.span_mj / window * 100.0,
        "feasible": True,
    }


# --------------------------------------------------------------------------- #
# 9. Confidence
# --------------------------------------------------------------------------- #
def grade_confidence(sig: LapSignals, dyn: Dynamics, mguk: MgukEstimate,
                     store: StoreState, band: dict, lap_flags: dict,
                     calibration: "Calibration | None" = None) -> dict:
    """HIGH / MEDIUM / LOW, from things that were measured, not from a feeling.

    Seven inputs, each of which can only ever lower the grade:

      telemetry completeness   channels the lap actually has
      sampling consistency     how much of the lap is inside a usable interval
      model residual           power the physics demanded and the rules forbade
      energy closure           whether the reconstruction fits the 4 MJ window
      constraint saturation    how much of the lap sits on a regulatory limit
      parameter uncertainty    the width of the sensitivity band
      lap validity             pit, neutralised, yellow, deleted

    Saturation is a signal, not a fault, up to a point: braking regen is
    *supposed* to sit on the 350 kW ceiling. Past roughly a third of the lap it
    stops being physics and starts being the clamp deciding the answer.
    """
    reasons = []
    score = 3  # 3 HIGH, 2 MEDIUM, 1 LOW

    q = sig.quality
    missing = [k for k in ("speed", "throttle", "brake", "gear") if not q.get(k)]
    if missing:
        return {"level": "NONE", "score": 0,
                "reasons": [f"Canales inservibles: {', '.join(missing)}."],
                "detail": {}}

    excluded = [k for k in ENERGY_EXCLUSIONS if lap_flags.get(k)]
    if excluded:
        return {"level": "NONE", "score": 0,
                "reasons": [f"Vuelta excluida: {', '.join(excluded)}."],
                "detail": {"excludedBy": excluded}}

    total_t = float(np.sum(dyn.dt))
    usable_share = float(np.sum(dyn.dt[dyn.usable]) / total_t) if total_t else 0.0
    if usable_share < 0.97:
        score -= 1
        reasons.append(f"Sólo el {usable_share * 100:.1f} % del tiempo cae en intervalos "
                       "suficientemente cortos para sostener un cálculo energético.")

    gross = store.deployed_mj + store.recovered_mj
    residual_share = mguk.residual_mj / gross if gross > 0 else 1.0
    if residual_share > 0.15:
        score -= 1
        reasons.append(f"El {residual_share * 100:.0f} % de la energía que exige la dinámica "
                       "queda fuera de lo que permite el reglamento: el modelo no "
                       "describe bien esta vuelta.")
    elif residual_share > 0.07:
        reasons.append(f"Residual del modelo {residual_share * 100:.0f} %.")

    if not store.feasible:
        return {"level": "NONE", "score": 0, "reasons": [store.reason],
                "detail": {"spanMj": num(store.span_mj, 3)}}

    if not store.absolute:
        score = min(score, 2)
        reasons.append("El nivel absoluto del ES no queda determinado; sólo el estado relativo.")

    # Saturation on the DEPLOY side only. The regen side is supposed to sit on
    # its ceiling — that is why recovery is the well-determined half of this
    # analysis — so penalising it would punish the model for being right.
    pinned = (mguk.p_dc_kw >= mguk.deploy_ceiling_kw - 1.0) & (mguk.p_dc_kw > 0)
    saturated = float(np.sum(dyn.dt[pinned]) / total_t) if total_t else 0.0
    if saturated > 0.40:
        score -= 1
        reasons.append(f"El {saturated * 100:.0f} % de la vuelta despliega clavada en el "
                       "techo reglamentario: ahí el resultado lo decide la restricción, "
                       "no la física.")

    dep_band = (band.get("band") or {}).get("deployedMj")
    if dep_band is not None and store.deployed_mj > 0:
        rel = dep_band / store.deployed_mj
        if rel > 0.30:
            score -= 1
            reasons.append(f"La incertidumbre del despliegue es ±{rel * 100:.0f} %.")
        elif rel > 0.18:
            reasons.append(f"Incertidumbre del despliegue ±{rel * 100:.0f} %.")

    if store.recharge_excess_mj > 0.01:
        score -= 1
        reasons.append(
            f"El modelo pide recuperar {store.recharge_excess_mj:.2f} MJ por encima del "
            "maximo que permite el articulo C5.2.10: la calibracion de este equipo no "
            "describe bien este coche.")

    if calibration is not None and not calibration.identified:
        score -= 1
        reasons.append("El area resistiva de este equipo no queda identificada: "
                       + (calibration.note or ""))

    if sig.gaps:
        reasons.append(f"{sig.gaps} huecos de muestreo en la vuelta.")

    level = {3: "HIGH", 2: "MEDIUM"}.get(max(score, 1), "LOW")
    return {
        "level": level, "score": max(score, 1), "reasons": reasons,
        "detail": {
            "usableShare": num(usable_share, 4),
            "residualShare": num(residual_share, 4),
            "residualMj": num(mguk.residual_mj, 3),
            "saturatedShare": num(saturated, 4),
            "absoluteSoc": store.absolute,
            "samples": sig.n, "dropped": sig.dropped, "gaps": sig.gaps,
        },
    }


# --------------------------------------------------------------------------- #
# 10. Calibration
#
# What is being fitted, and what it is NOT
# ----------------------------------------
# One number per team per event: the effective resistive area, `cda_eff`. It is
# fitted by requiring that a lap CLOSES energetically — over a race, a sprint or
# a practice long run the Energy Store has to come back to roughly where it
# started, because a car that ran 1.5 MJ net negative every lap would be empty
# after three of them.
#
# It is called `cda_eff` and never `CdA` because it is not a drag area. It
# absorbs every error in the ICE map as well, and the two are very nearly
# confounded. The proof is in the data: fitting it per DRIVER at the 2026
# Hungarian GP gives NOR 1.01 m2 and PIA 1.45 m2 — team-mates, same car, 44 %
# apart. So it is fitted per TEAM, pooling both cars, and the disagreement
# between the two is kept and published as the parameter's own uncertainty
# rather than averaged away.
#
# That disagreement then does one more job. Turned into a power at straight-line
# speed it IS the model's noise floor, which is what decides how big a
# deployment shortfall has to be before it may be called clipping. The threshold
# is measured, not chosen.
# --------------------------------------------------------------------------- #
CDA_BOUNDS = (0.55, 2.60)
CALIBRATION_LAPS_MAX = 8
# The speed the noise floor is evaluated at: a representative straight, where
# clipping is looked for in the first place.
NOISE_FLOOR_SPEED_KMH = 280.0

# How the drag area is identified, and why it is a crossing rather than a
# threshold.
#
# Two shares of the lap's gross electrical energy move in opposite directions
# as the area grows: the energy the power unit cannot legally supply rises, and
# the charging the model has to invent at full throttle while accelerating
# falls. Measured on a real Zandvoort qualifying lap they look like this:
#
#     cda    unsupplyable    invented
#     0.60       0.37 %       4.85 %
#     1.00       1.17 %       1.14 %      <- they cross here
#     1.40       5.75 %       0.23 %
#
# The first version of this fit demanded both stay under 1 %, which is BELOW
# where they cross — so no area satisfied both, every bisection ran to its
# bound, and every team came back NOT_IDENTIFIED for a reason that was about
# the threshold rather than about the car.
#
# The crossing is the answer. The worse of the two shares is minimised, which
# is a well-posed one-dimensional problem because one curve rises and the other
# falls, so their maximum is V-shaped with a single bottom. The VALUE at the
# bottom is then a diagnostic in its own right: a lap the model cannot describe
# at ANY area has a high floor, and that is a different failure from a lap whose
# area is merely imprecise.
FIT_SCORE_GOOD = 0.02      # best achievable share, for an identified fit
FIT_SCORE_USABLE = 0.05    # ... and for a weakly identified one
# The interval is where the score stays within this multiple of its minimum.
FIT_INTERVAL_FACTOR = 2.0
FIT_WIDTH_IDENTIFIED = 0.20    # interval width, as a fraction of the area
FIT_WIDTH_USABLE = 0.40

# Beyond this relative gap the two cars of one team are not describing the same
# object. It is a statement about cars, not about fitting: two chassis of one
# team at one event are the same aerodynamic package, so a 15 % disagreement is
# the parameter absorbing something that is not drag.
TEAMMATE_AGREEMENT_LIMIT = 0.15

# The thermal-efficiency grid searched per power-unit family, and how hard the
# search is pulled back towards the prior.
#
# Left free, this number does not stay still: the same Mercedes family comes out
# at 0.54 on Zandvoort qualifying, 0.42 at Spa and 0.44 in Hungary. A power unit
# does not change its efficiency by a quarter between circuits — what is moving
# is the circuit-specific error in everything else, and the efficiency is the
# softest parameter available to absorb it. So the search is REGULARISED: a
# value far from the prior has to earn its distance, and how far it ends up
# moving is reported as evidence of how weakly it is identified rather than
# taken at face value.
ETA_THERMAL_GRID = (0.42, 0.44, 0.46, 0.48, 0.50, 0.52, 0.54)
ETA_THERMAL_PRIOR = 0.48
ETA_THERMAL_PENALTY = 0.9   # per unit of |eta - prior|, in score units


# --------------------------------------------------------------------------- #
# Power-unit families
#
# Two teams that buy the same power unit share an engine, and therefore share
# whatever thermal efficiency the ICE model is standing in for — but they do NOT
# share a chassis, so their drag areas are unrelated. Splitting the parameters
# that way is what lets four Mercedes-powered teams constrain one number
# together while each keeps its own aero.
#
# This table is not in the regulations. It is the published supply arrangement
# for the 2026 season, and it is here rather than inline so that it is one
# obvious thing to correct when a team changes supplier.
# --------------------------------------------------------------------------- #
PU_FAMILY = {
    "mercedes": "Mercedes",
    "mclaren": "Mercedes",
    "williams": "Mercedes",
    "alpine": "Mercedes",
    "ferrari": "Ferrari",
    "haas f1 team": "Ferrari",
    "haas": "Ferrari",
    "cadillac": "Ferrari",
    "red bull racing": "Red Bull Ford",
    "racing bulls": "Red Bull Ford",
    "rb": "Red Bull Ford",
    "aston martin": "Honda",
    "audi": "Audi",
}


def pu_family(team: str | None) -> str:
    return PU_FAMILY.get(str(team or "").strip().lower(), "desconocida")


# --------------------------------------------------------------------------- #
# Calibration
#
# WHAT CHANGED, AND WHY
# ---------------------
# The first version fitted the drag area by requiring a lap to CLOSE
# energetically, and took its laps from a race. Both halves of that were wrong.
#
# A race lap is not an identification dataset. It is driven in traffic, under
# tyre management, with lifts and part-throttle saving that have nothing to do
# with the car's drag — and the closure requirement then satisfies itself by
# inflating the drag until the arithmetic works. At the 2026 Hungarian GP that
# produced areas of 1.4 to 2.0 m2, which is not a Formula 1 car.
#
# So calibration now runs on PUSH laps — qualifying first, then sprint
# qualifying, then a representative practice lap — and it does not use closure
# at all, because a push lap does not close: the driver arrives with a charged
# store and empties it.
#
# What identifies the area on a push lap is a BRACKET between two physical
# statements, neither of which needs the lap to balance:
#
#   too high  the dynamics demands more propulsion than the ICE and the MGU-K
#             may legally produce between them. Nothing on the car can supply
#             it, so the area is too big.
#   too low   the model has to invent charging at full throttle while the car
#             is ACCELERATING to explain the trace. Superclipping is real, but
#             it happens at the end of a straight with the car slowing; a car
#             that is gaining speed at full throttle is not harvesting.
#
# Both quantities are monotone in the area, so each side is a bisection, and
# what comes out is an interval rather than a point. The midpoint is the
# estimate; the WIDTH of the interval is the honest identifiability, and it is
# published rather than collapsed.
# --------------------------------------------------------------------------- #
@dataclass
class Calibration:
    cda_eff: float
    cda_low: float
    cda_high: float
    noise_floor_kw: float
    laps_used: int
    drivers: list
    per_driver: dict
    basis: str
    source_session: str = ""
    eta_thermal: float = 0.48
    pu_family: str = ""
    bracket_width: float | None = None
    fit_score: float | None = None
    teammate_gap: float | None = None
    residual_mj: float | None = None
    holdout_residual_mj: float | None = None
    identified: bool = True
    status: str = "IDENTIFIED"
    note: str = ""

    def to_json(self) -> dict:
        return {
            "cdaEff": num(self.cda_eff, 3),
            "cdaLow": num(self.cda_low, 3), "cdaHigh": num(self.cda_high, 3),
            "noiseFloorKw": num(self.noise_floor_kw, 1),
            "lapsUsed": self.laps_used, "drivers": list(self.drivers),
            "perDriver": {k: num(v, 3) for k, v in self.per_driver.items()},
            "basis": self.basis, "sourceSession": self.source_session,
            "etaThermal": num(self.eta_thermal, 3), "puFamily": self.pu_family,
            "bracketWidth": num(self.bracket_width, 3),
            "fitScore": num(self.fit_score, 4),
            "teammateGap": num(self.teammate_gap, 4),
            "identified": self.identified, "status": self.status,
            "residualMj": num(self.residual_mj, 3),
            "holdoutResidualMj": num(self.holdout_residual_mj, 3),
            "note": self.note,
        }


def _net_mj(sig: LapSignals, p: VehicleParams, reg: EnergyRegulation) -> float | None:
    """Deployed minus recovered over one lap, in MJ. Zero is a lap that closes.

    Kept because closure is still the right test on a RACE lap, where the store
    has to come back to where it started or the car does not finish. It is no
    longer what fits the parameter — it is one of the things the fit is scored
    against, out of sample.
    """
    dyn = longitudinal_balance(sig, p)
    mguk = estimate_mguk_power(dyn, p, reg)
    dt = np.where(dyn.usable, dyn.dt, 0.0)
    step = np.nan_to_num(mguk.p_dc_kw, nan=0.0) * dt / 1000.0
    return float(np.sum(step))


def _feasibility(sig: LapSignals, p: VehicleParams, reg: EnergyRegulation) -> tuple:
    """The two shares the bracket is built from, for one lap at one drag area.

    Returns ``(shortfall_share, phantom_regen_share)``. Both are fractions of
    the lap's gross electrical energy, so they are comparable between a
    Zandvoort qualifying lap and a Monza one.
    """
    dyn = longitudinal_balance(sig, p)
    mguk = estimate_mguk_power(dyn, p, reg)
    dt = np.where(dyn.usable, dyn.dt, 0.0)
    p_dc = np.nan_to_num(mguk.p_dc_kw, nan=0.0)
    gross = float(np.sum(np.abs(p_dc) * dt) / 1000.0)
    if gross <= 0:
        return 1.0, 1.0

    shortfall = mguk.residual_mj / gross

    # Charging at full throttle while GAINING speed. Superclipping is charging
    # at full throttle too, but with the car slowing at the end of a straight —
    # so the acceleration sign is what separates a real phenomenon from the
    # model papering over a drag area that is too small.
    gaining = np.diff(sig.v) > 0.15
    phantom = (gaining & (dyn.throttle_mid >= ENERGY_THRESHOLDS["superclip_throttle_pct"])
               & ~dyn.brake_mid & (p_dc < -ENERGY_THRESHOLDS["regen_kw"]))
    phantom_mj = float(np.sum(np.abs(p_dc[phantom]) * dt[phantom]) / 1000.0)
    return shortfall, phantom_mj / gross


def _fit_score(signals: list, base: VehicleParams, reg: EnergyRegulation,
               cda: float) -> float:
    """The worse of the two feasibility shares at one drag area.

    Taking the maximum rather than the sum is deliberate: an area is only
    defensible if BOTH statements hold, so the binding one is the one that
    should decide. Summing would let a very good score on one side pay for a
    bad one on the other, which is exactly the trade the fit must not make.
    """
    params = base.replace(cda_m2=cda)
    pairs = [_feasibility(s, params, reg) for s in signals]
    if not pairs:
        return 1.0
    shortfall = float(np.median([p[0] for p in pairs]))
    phantom = float(np.median([p[1] for p in pairs]))
    return max(shortfall, phantom)


def fit_cda_bracket(signals: list, base: VehicleParams,
                    reg: EnergyRegulation) -> tuple:
    """Identify the drag area, and say how well it is identified.

    Returns ``(cda, low, high, score)``. ``cda`` is where the two feasibility
    curves cross, found by golden-section search because their maximum is
    V-shaped. ``low`` and ``high`` bound the areas whose score stays within
    ``FIT_INTERVAL_FACTOR`` of the best, which is a measured confidence interval
    rather than an assumed tolerance. ``score`` is the best achievable value:
    if it is high, no area describes these laps and the area is the wrong thing
    to be arguing about.
    """
    if not signals:
        return None, None, None, None

    lo, hi = CDA_BOUNDS
    invphi = (math.sqrt(5.0) - 1.0) / 2.0
    a, b = lo, hi
    c, d = b - invphi * (b - a), a + invphi * (b - a)
    fc, fd = _fit_score(signals, base, reg, c), _fit_score(signals, base, reg, d)
    for _ in range(26):
        if fc < fd:
            b, d, fd = d, c, fc
            c = b - invphi * (b - a)
            fc = _fit_score(signals, base, reg, c)
        else:
            a, c, fc = c, d, fd
            d = a + invphi * (b - a)
            fd = _fit_score(signals, base, reg, d)
    cda = 0.5 * (a + b)
    score = _fit_score(signals, base, reg, cda)

    # Walk outwards to where the score has degraded by the interval factor.
    limit = max(score * FIT_INTERVAL_FACTOR, 1e-6)

    def edge(direction):
        near, far = cda, (CDA_BOUNDS[1] if direction > 0 else CDA_BOUNDS[0])
        if _fit_score(signals, base, reg, far) <= limit:
            return far
        for _ in range(18):
            mid = 0.5 * (near + far)
            if _fit_score(signals, base, reg, mid) <= limit:
                near = mid
            else:
                far = mid
        return near

    return cda, edge(-1), edge(+1), score


def calibrate_team(signals_by_driver: dict, base: VehicleParams,
                   reg: EnergyRegulation, basis: str,
                   source_session: str = "", family: str = "") -> Calibration:
    """Fit one team's effective area on push laps, and grade how well it is fitted.

    The pooled fit is the answer. Each car is also fitted alone, but only so the
    gap between them can be measured: two chassis of one team at one event are
    the same aerodynamic package, so a large gap is the parameter absorbing
    driving style rather than describing a car. Past
    ``TEAMMATE_AGREEMENT_LIMIT`` the calibration is downgraded rather than the
    optimiser being allowed to keep the difference.
    """
    pooled = [s for sigs in signals_by_driver.values() for s in sigs[:CALIBRATION_LAPS_MAX]]
    drivers = sorted(signals_by_driver)
    if not pooled:
        return Calibration(
            cda_eff=base.cda_m2, cda_low=base.cda_m2 * 0.8, cda_high=base.cda_m2 * 1.2,
            noise_floor_kw=ENERGY_THRESHOLDS["clipping_min_deficit_kw"],
            laps_used=0, drivers=drivers, per_driver={}, basis=basis,
            source_session=source_session, eta_thermal=base.eta_thermal,
            pu_family=family, identified=False, status="NOT_IDENTIFIED",
            note="No hay vueltas rapidas utilizables para identificar el area resistiva.")

    fitted, low, high, score = fit_cda_bracket(pooled, base, reg)
    per_driver = {}
    for abbr, sigs in signals_by_driver.items():
        d_cda, _, _, _ = fit_cda_bracket(sigs[:CALIBRATION_LAPS_MAX], base, reg)
        if d_cda is not None:
            per_driver[abbr] = d_cda

    if fitted is None:
        return Calibration(
            cda_eff=base.cda_m2, cda_low=CDA_BOUNDS[0], cda_high=CDA_BOUNDS[1],
            noise_floor_kw=ENERGY_THRESHOLDS["clipping_min_deficit_kw"] * 2,
            laps_used=len(pooled), drivers=drivers, per_driver=per_driver,
            basis=basis, source_session=source_session,
            eta_thermal=base.eta_thermal, pu_family=family,
            identified=False, status="NOT_IDENTIFIED",
            note="La busqueda no converge: ninguna area resistiva describe estas vueltas.")

    width = abs(high - low)
    rel_width = width / fitted if fitted > 0 else 1.0
    values = list(per_driver.values())
    gap = ((max(values) - min(values)) / fitted) if len(values) > 1 and fitted > 0 else None

    # The noise floor for clipping detection: the interval width, and the
    # teammate gap, expressed as the power they are worth on a straight.
    v = NOISE_FLOOR_SPEED_KMH / 3.6
    spread = max(width, (gap or 0.0) * fitted)
    noise_kw = 0.5 * base.rho * spread * v ** 3 / 1000.0

    reasons = []
    if score > FIT_SCORE_USABLE:
        status = "NOT_IDENTIFIED"
        reasons.append(
            f"Ninguna area describe estas vueltas: el mejor resultado deja el "
            f"{score * 100:.1f} % de la energia sin explicar.")
    elif rel_width > FIT_WIDTH_USABLE:
        # An interval half as wide as the value itself is not a measurement of
        # anything. The identifiability matrix graded this case NOT_IDENTIFIED
        # while this function called it WEAKLY_IDENTIFIED, which meant the same
        # parameter had two different verdicts in the same report.
        status = "NOT_IDENTIFIED"
        reasons.append(f"El intervalo compatible es mas ancho que el propio valor: "
                       f"{low:.2f}-{high:.2f} m2 ({rel_width * 100:.0f} %).")
    elif score > FIT_SCORE_GOOD:
        status = "WEAKLY_IDENTIFIED"
        reasons.append(f"Ajuste flojo: residual minimo {score * 100:.1f} %, "
                       f"intervalo {low:.2f}-{high:.2f} m2.")
    elif rel_width > FIT_WIDTH_IDENTIFIED:
        status = "WEAKLY_IDENTIFIED"
        reasons.append(f"El intervalo compatible es ancho: {low:.2f}-{high:.2f} m2 "
                       f"({rel_width * 100:.0f} % del valor).")
    else:
        status = "IDENTIFIED"

    if gap is not None and gap > TEAMMATE_AGREEMENT_LIMIT:
        status = "NOT_IDENTIFIED" if status == "NOT_IDENTIFIED" else "WEAKLY_IDENTIFIED"
        reasons.append(
            f"Los dos coches del equipo piden areas distintas "
            f"({min(values):.2f} vs {max(values):.2f} m2, {gap * 100:.0f} %).")

    note = "" if not reasons else (" ".join(reasons) + " El parametro absorbe estilo de "
                                   "conduccion y error del mapa del ICE, asi que NO es un "
                                   "area aerodinamica.")

    return Calibration(
        cda_eff=fitted,
        cda_low=max(CDA_BOUNDS[0], low), cda_high=min(CDA_BOUNDS[1], high),
        noise_floor_kw=max(ENERGY_THRESHOLDS["clipping_min_deficit_kw"], noise_kw),
        laps_used=len(pooled), drivers=drivers, per_driver=per_driver,
        basis=basis, source_session=source_session,
        eta_thermal=base.eta_thermal, pu_family=family,
        bracket_width=width, fit_score=score, teammate_gap=gap,
        identified=(status == "IDENTIFIED"), status=status, note=note)


def fit_pu_family(teams: dict, base: VehicleParams, reg: EnergyRegulation,
                  basis: str, source_session: str, family: str) -> tuple:
    """One thermal efficiency for a power-unit family, areas per team.

    Two teams that buy the same engine share whatever the thermal efficiency is
    standing in for, and do not share a chassis. So the efficiency is searched
    once across the family and scored by how well it lets EVERY customer team be
    described: the value that leaves each of them with a low feasibility floor
    and a narrow interval is the one consistent with all of them at once. This
    is the only place in the model where two different cars constrain a common
    number, and it is why a single-team family cannot do it — Audi is alone on
    its engine, so its efficiency stays at the prior and the calibration says so
    rather than searching a grid that would only move the confounding around.

    Returns ``(eta, {team: Calibration})``.
    """
    if len(teams) < 2:
        eta = base.eta_thermal
        params = base.replace(eta_thermal=eta)
        cals = {t: calibrate_team(sigs, params, reg, basis, source_session, family)
                for t, sigs in teams.items()}
        for c in cals.values():
            c.note = (c.note + " Familia de un solo equipo: la eficiencia termica no se "
                      "puede separar del area y se deja en el prior.").strip()
        return eta, cals

    best = None
    for eta in ETA_THERMAL_GRID:
        params = base.replace(eta_thermal=eta)
        cals = {t: calibrate_team(sigs, params, reg, basis, source_session, family)
                for t, sigs in teams.items()}
        usable = [c for c in cals.values() if c.fit_score is not None and c.cda_eff > 0]
        if not usable:
            continue
        # How well this efficiency describes the family. The floor says whether
        # the laps can be described at all; the width says how precisely; the
        # teammate gap says whether what came out is a car.
        score = float(np.mean([c.fit_score for c in usable]))
        score += 0.25 * float(np.mean([c.bracket_width / c.cda_eff for c in usable]))
        score += 0.25 * float(np.mean([(c.teammate_gap or 0.0) for c in usable]))
        score += ETA_THERMAL_PENALTY * abs(eta - ETA_THERMAL_PRIOR)
        if best is None or score < best[0]:
            best = (score, eta, cals)

    if best is None:
        eta = base.eta_thermal
        params = base.replace(eta_thermal=eta)
        return eta, {t: calibrate_team(sigs, params, reg, basis, source_session, family)
                     for t, sigs in teams.items()}
    return best[1], best[2]


# --------------------------------------------------------------------------- #
# 11. Model residual — does the reconstruction reproduce the lap?
# --------------------------------------------------------------------------- #
def model_residual(sig: LapSignals, dyn: Dynamics, mguk: MgukEstimate,
                   p: VehicleParams) -> dict:
    """How wrong the model is — measured by tests that can actually fail.

    The obvious test is the tempting one and it is worthless. This estimator
    DEFINES the MGU-K power as whatever the ICE cannot account for, so replaying
    it one sample at a time reproduces the speed trace exactly wherever no
    constraint binds. A per-sample residual of 0.1 km/h from that arrangement is
    not evidence of anything: it is the definition, restated. Publishing it as
    accuracy would be the most flattering possible lie.

    So the model is scored on the two things it can genuinely get wrong.

    **Constraint violation.** Where the dynamics demands more propulsion than
    the ICE and the MGU-K may legally produce between them, nothing on the car
    can supply it and the model is simply wrong — the drag assumption is too
    high, the thermal efficiency too low, or the speed trace over-read.
    ``shortfallMj`` is that energy, and its share of the lap is the number to
    watch.

    **Free-run divergence.** The lap is re-simulated from its first sample with
    the modelled power schedule, recomputing aerodynamic and rolling resistance
    from the RECONSTRUCTED speed at every step rather than reading them off the
    real trace. Nothing corrects it along the way, so a small steady bias shows
    up as tens of km/h by the end. This one can fail, and on a bad lap it does.
    """
    p_ice, _, _ = ice_power_kw(dyn, p)
    p_crank_model = p_ice + mguk.p_mech_clamped_kw
    p_wheel_pu = np.where(p_crank_model > 0,
                          p_crank_model * p.eta_driveline,
                          p_crank_model / p.eta_driveline) * 1000.0
    friction_w = mguk.friction_brake_kw * 1000.0
    dt = np.where(dyn.usable, dyn.dt, 0.0)
    m_eff = p.effective_mass
    m = p.total_mass
    dz = np.diff(sig.z)

    v = np.empty(sig.n)
    v[0] = sig.v[0]
    for k in range(dyn.dt.size):
        vk = v[k]
        # Resistances from the RECONSTRUCTED speed: this is what makes the free
        # run a simulation rather than a replay of the answer.
        e_aero = 0.5 * p.rho * p.cda_m2 * vk ** 3 * dt[k]
        ds = vk * dt[k]
        e_roll = p.crr * (m * G + 0.5 * p.rho * p.cla_m2 * vk ** 2) * ds
        e_grade = m * G * (dz[k] if dyn.usable[k] else 0.0)
        de = (p_wheel_pu[k] - friction_w[k]) * dt[k] - e_aero - e_roll - e_grade
        v2 = vk ** 2 + 2.0 * np.nan_to_num(de, nan=0.0) / m_eff
        v[k + 1] = math.sqrt(v2) if v2 > 0 else 0.0

    err = (v - sig.v) * 3.6
    e = err[np.isfinite(err)]
    gross = float(np.sum(np.abs(mguk.p_dc_kw) * dt) / 1000.0)

    out = {
        "shortfallMj": num(mguk.residual_mj, 4),
        "shortfallShare": num(mguk.residual_mj / gross if gross > 0 else None, 4),
        "frictionBrakeMj": num(float(np.sum(friction_w * dt)) / 1e6, 3),
        "reconstructionExact": True,
    }
    if e.size:
        out.update({
            "freeRmseKmh": num(float(np.sqrt(np.mean(e ** 2))), 2),
            "freeMaeKmh": num(float(np.mean(np.abs(e))), 2),
            "freeP95Kmh": num(float(np.percentile(np.abs(e), 95)), 2),
            "freeEndKmh": num(float(err[-1]), 2),
        })
    return out


# --------------------------------------------------------------------------- #
# 12. Energy balance closure — the arithmetic, shown
# --------------------------------------------------------------------------- #
def energy_balance(store: StoreState, totals: dict, window_mj: float) -> dict:
    """START + RECOVERED - DEPLOYED = END, with the residual on the record.

    Two closures are checked, and they check different things:

      * the store closure is arithmetic and must be exact to rounding;
      * the breakdown closure — the recovery states summing to the recovery
        total — is a property of the CLASSIFICATION, and it holds only because
        the states partition the lap. If it ever fails, two states are claiming
        the same interval.
    """
    start = store.e0_mj
    end = (start + float(store.delta_mj[-1])) if start is not None else None
    residual = None
    if start is not None and end is not None:
        residual = (start + store.recovered_mj - store.deployed_mj) - end

    by_source = {k: (totals.get(k) or {}).get("recoverMj") or 0.0 for k in RECOVERY_STATES}
    # Everything that charged the store while the classification was calling the
    # interval something else. Almost all of it is sub-threshold drift, and it is
    # shown rather than absorbed into one of the named sources.
    by_source["SUB_THRESHOLD"] = sum(
        (totals.get(k) or {}).get("recoverMj") or 0.0
        for k in STATE_ORDER if k not in RECOVERY_STATES)
    breakdown_sum = sum(by_source.values())
    # The tolerance is the rounding this dict was published at, not zero: the
    # per-state figures are stored to five decimals, so five of them can differ
    # from an unrounded total by a few times 1e-5 and still be the same number.
    breakdown_residual = breakdown_sum - store.recovered_mj

    return {
        "startMj": num(start, 3), "endMj": num(end, 3),
        "startPct": num(start / window_mj * 100 if start is not None else None, 1),
        "endPct": num(end / window_mj * 100 if end is not None else None, 1),
        "recoveredMj": num(store.recovered_mj, 3),
        "deployedMj": num(store.deployed_mj, 3),
        "netMj": num(store.deployed_mj - store.recovered_mj, 3),
        "residualMj": num(residual, 4),
        "closes": bool(residual is None or abs(residual) < 0.01),
        "bySource": {k: num(v, 4) for k, v in by_source.items()},
        "breakdownSumMj": num(breakdown_sum, 4),
        "breakdownResidualMj": num(breakdown_residual, 5),
        "breakdownCloses": bool(abs(breakdown_residual) < 5e-5),
        "windowMj": num(window_mj, 2),
    }


# --------------------------------------------------------------------------- #
# 13. Events — where each phenomenon happened, not just how much of it there was
# --------------------------------------------------------------------------- #
def state_events(state: np.ndarray, sig: LapSignals, dyn: Dynamics,
                 mguk: MgukEstimate, expected_kw: np.ndarray, wanted: tuple,
                 corners=None) -> dict:
    """Every run of a state, with where it was and what it was worth.

    A share of the lap answers "how much"; only an event answers "where", and
    "where" is the half that tells you something about the circuit.
    """
    out = {name: [] for name in wanted}
    p_dc = np.nan_to_num(mguk.p_dc_kw, nan=0.0)
    n = state.size
    i = 0
    while i < n:
        name = state[i]
        if name not in out:
            i += 1
            continue
        j = i
        while j < n and state[j] == name:
            j += 1
        dt = dyn.dt[i:j]
        seconds = float(np.sum(dt))
        power = p_dc[i:j]
        energy = float(np.sum(np.abs(power) * dt) / 1000.0)
        deficit = expected_kw[i:j] - np.maximum(power, 0.0)
        out[name].append({
            "startDistance": num(float(sig.d[i]), 1),
            "endDistance": num(float(sig.d[min(j, n)]), 1),
            "distance": num(float(np.sum(dyn.dd[i:j])), 1),
            "seconds": num(seconds, 2),
            "energyMj": num(energy, 4),
            "meanKw": num(float(np.sum(power * dt) / seconds) if seconds else None, 1),
            "peakKw": num(float(power[np.argmax(np.abs(power))]) if power.size else None, 1),
            "meanDeficitKw": num(float(np.mean(deficit)) if deficit.size else None, 1),
            "speedIn": num(float(sig.v[i] * 3.6), 1),
            "speedOut": num(float(sig.v[min(j, n)] * 3.6), 1),
            "corner": _corner_near(corners, float(sig.d[i])),
        })
        i = j
    return out


def _corner_near(corners, distance):
    if not corners:
        return None
    best, best_gap = None, None
    for c in corners:
        cd = c.get("distance")
        if cd is None:
            continue
        gap = abs(cd - distance)
        if best_gap is None or gap < best_gap:
            best, best_gap = c, gap
    return best.get("label") if best is not None else None


# --------------------------------------------------------------------------- #
# 14. Display traces — the ONLY place anything is put on a regular grid
# --------------------------------------------------------------------------- #
TRACE_POINTS = 500


def build_traces(sig: LapSignals, dyn: Dynamics, mguk: MgukEstimate,
                 store: StoreState, state: np.ndarray, window_mj: float,
                 band_pct: float | None,
                 expected_kw: np.ndarray | None = None) -> dict:
    """Everything the charts draw, on a shared distance grid.

    This is where interpolation is finally allowed, and it happens to RESULTS
    only. The model itself has already run, sample by sample, on the timebase
    the car logged on; putting the answer on a regular grid afterwards is a
    drawing decision and cannot move a number.
    """
    d = sig.d
    if d.size < 2 or d[-1] <= 0:
        return {}
    grid = np.linspace(0.0, float(d[-1]), TRACE_POINTS)
    mid_d = 0.5 * (d[:-1] + d[1:])

    def on_grid(values, at_mid=True):
        x = mid_d if at_mid else d
        v = np.asarray(values, dtype=float)
        if v.size != x.size:
            return None
        return [num(float(y), 2) for y in np.interp(grid, x, np.nan_to_num(v, nan=0.0))]

    trace = {
        "distance": [num(float(x), 1) for x in grid],
        "speed": on_grid(sig.v * 3.6, at_mid=False),
        "throttle": on_grid(sig.throttle, at_mid=False),
        "rpm": on_grid(sig.rpm, at_mid=False),
        "mgukKw": on_grid(mguk.p_dc_kw),
        "regenFloorKw": on_grid(mguk.regen_floor_kw),
        "expectedKw": on_grid(expected_kw) if expected_kw is not None else None,
        "frictionBrakeKw": on_grid(mguk.friction_brake_kw),
        "time": on_grid(sig.t, at_mid=False),
    }
    # The envelope drawn behind the power trace is recomputed FROM the speed
    # drawn beside it, rather than interpolated from the per-sample ceiling.
    # Article C5.2.8 is piecewise linear with a knee, so interpolating the
    # ceiling and evaluating the ceiling of the interpolated speed differ by up
    # to 40 kW near the knee — and a reader who checks the chart against the
    # regulation has to find the regulation.
    speeds = np.asarray(trace["speed"] or [], dtype=float)
    ceiling_on_grid = envelope_kw(speeds)
    trace["deployCeilingKw"] = [num(float(v), 2) for v in ceiling_on_grid]

    # The drawn power is then held inside the drawn envelope. Interpolating a
    # power that respected a per-sample ceiling and recomputing the ceiling from
    # an interpolated speed are not the same operation near the knee at
    # 340 km/h, and the difference shows up as the trace poking a few kW above
    # the line it is supposed to sit under — which, on a chart whose whole
    # argument is "here is the limit and here is the car against it", is the one
    # artefact that cannot be allowed. This is a DRAWING correction only: the
    # energy accounting is computed from the model's own samples, never from
    # this grid, so it cannot move a number.
    if trace.get("mgukKw") and len(trace["mgukKw"]) == ceiling_on_grid.size:
        drawn = np.asarray(trace["mgukKw"], dtype=float)
        floor_on_grid = np.asarray(trace["regenFloorKw"], dtype=float)
        trace["mgukKw"] = [num(float(v), 2) for v in
                           np.clip(drawn, floor_on_grid, ceiling_on_grid)]

    trace["brake"] = [int(round(b)) for b in np.interp(
        grid, d, sig.brake.astype(float))]
    trace["gear"] = [int(round(g)) for g in np.interp(grid, d, sig.gear)]

    # The state is categorical, so it is taken by nearest sample rather than
    # interpolated: half of BRAKING_REGEN and half of DEPLOY is not a state.
    idx = np.clip(np.searchsorted(mid_d, grid), 0, state.size - 1)
    trace["state"] = [str(state[i]) for i in idx]

    # State of charge. Absolute when the constraints pinned it, relative when
    # they did not — and the flag says which, so the axis can too.
    if store.energy_mj is not None:
        soc_mj = np.interp(grid, d, store.energy_mj)
        trace["socMj"] = [num(float(x), 4) for x in soc_mj]
        trace["socPct"] = [num(float(x) / window_mj * 100.0, 2) for x in soc_mj]
        trace["socAbsolute"] = True
    else:
        trace["socMj"] = None
        trace["socPct"] = None
        trace["socAbsolute"] = False

    # The ESTIMATED total level, in megajoules.
    #
    # Where the store sat inside the 4 MJ window is not observable from public
    # data, and this model used to answer that by publishing only the relative
    # shape whenever the constraints did not pin it. That is honest and it is
    # also unreadable: "the store moved 2.6 MJ" does not tell a reader whether
    # the car was managing a full battery or scraping an empty one.
    #
    # So the level is published against a stated convention: the HIGHEST
    # starting level consistent with never exceeding the window. It is not a
    # guess dressed as a measurement — it is the tightest upper bound the
    # regulation's own constraint gives, `window - max(cumulative)`, and the
    # feasible interval it sits at the top of is published beside it. On a
    # qualifying lap, where the car does leave the box full, the bound is also
    # the physical answer and the trace starts at or just under 4.00 MJ. On a
    # race lap that recovers before it deploys, the bound is lower and the lap
    # correctly starts lower.
    #
    # `socAbsolute` still says whether the constraints PINNED the level; this
    # trace says where it sits if the car started as full as it could have.
    if store.e0_high_mj is not None and store.delta_mj is not None:
        estimated = float(store.e0_high_mj) + store.delta_mj
        est_mj = np.interp(grid, d, estimated)
        trace["socEstimatedMj"] = [num(float(x), 4) for x in est_mj]
        trace["socEstimatedPct"] = [num(float(x) / window_mj * 100.0, 2) for x in est_mj]
        trace["socAnchor"] = "upper"
    else:
        trace["socEstimatedMj"] = None
        trace["socEstimatedPct"] = None
        trace["socAnchor"] = None
    delta = np.interp(grid, d, store.delta_mj)
    trace["socDeltaMj"] = [num(float(x), 4) for x in delta]
    trace["socDeltaPct"] = [num(float(x) / window_mj * 100.0, 2) for x in delta]

    # Cumulative deployment and recovery, integrated from the SAME step series
    # the balance uses, so the curves and the totals cannot disagree. Both start
    # at zero and rise; neither is a state of charge and neither is called one.
    steps = np.asarray(store.step_mj, dtype=float)
    deployed_cum = np.concatenate(([0.0], np.cumsum(np.maximum(steps, 0.0))))
    recovered_cum = np.concatenate(([0.0], np.cumsum(-np.minimum(steps, 0.0))))
    trace["deployedCumMj"] = [num(float(x), 4) for x in np.interp(grid, d, deployed_cum)]
    trace["recoveredCumMj"] = [num(float(x), 4) for x in np.interp(grid, d, recovered_cum)]

    # A representative trajectory for display ONLY, slid so that its highest
    # point sits on the top of the regulatory window. It is the same shape as
    # socDeltaMj — the shape is what the model determines — and it is never the
    # measured level: article C5.2.9 bounds the SPAN between max and min SoC,
    # it does not say where within the window a lap begins. The first sample is
    # therefore NOT forced to the window top.
    # `delta` is already on the display grid, so it is shifted in place. Passing
    # it back through np.interp against the raw sample distances is what broke
    # the Hungarian race lap: two arrays of different lengths.
    normalised = delta - float(np.max(delta)) + window_mj
    trace["socNormalisedMj"] = [num(float(x), 4) for x in normalised]
    trace["socNormalisedConvention"] = "max(SoC) anclado al techo de la ventana reglamentaria"

    # The uncertainty band. It is a share of the window, applied symmetrically:
    # the sensitivity walk gives one width for the lap, not a width per metre,
    # and pretending otherwise would draw a shape the analysis does not have.
    if band_pct is not None:
        trace["socBandPct"] = num(band_pct, 2)

    if sig.d.size == sig.z.size:
        trace["elevation"] = on_grid(sig.z, at_mid=False)
    return trace


def track_map(sig: LapSignals, state: np.ndarray, mguk: MgukEstimate,
              position: pd.DataFrame | None) -> dict | None:
    """The circuit, coloured by what the energy was doing at each point.

    The racing line comes from the position feed; the state comes from the model
    at the nearest car sample. Nothing is averaged across a state boundary,
    because a point on the map belongs to exactly one state or it is not a map.
    """
    if position is None or position.empty or "X" not in position or "Distance" not in position:
        return None
    px = pd.to_numeric(position["X"], errors="coerce").to_numpy(dtype=float)
    py = pd.to_numeric(position["Y"], errors="coerce").to_numpy(dtype=float)
    pdist = pd.to_numeric(position["Distance"], errors="coerce").to_numpy(dtype=float)
    good = np.isfinite(px) & np.isfinite(py) & np.isfinite(pdist)
    if good.sum() < 40:
        return None
    px, py, pdist = px[good], py[good], pdist[good]

    mid_d = 0.5 * (sig.d[:-1] + sig.d[1:])
    idx = np.clip(np.searchsorted(mid_d, pdist), 0, state.size - 1)
    p_dc = np.nan_to_num(mguk.p_dc_kw, nan=0.0)
    return {
        "x": [num(float(v), 1) for v in px],
        "y": [num(float(v), 1) for v in py],
        "distance": [num(float(v), 1) for v in pdist],
        "state": [str(state[i]) for i in idx],
        "mgukKw": [num(float(p_dc[i]), 1) for i in idx],
        "speed": [num(float(np.interp(v, sig.d, sig.v) * 3.6), 1) for v in pdist],
    }


# --------------------------------------------------------------------------- #
# 15. Per-sector accounting
# --------------------------------------------------------------------------- #
def sector_energy(sig: LapSignals, dyn: Dynamics, mguk: MgukEstimate,
                  store: StoreState, sector_bounds: list, window_mj: float) -> list:
    """Deploy, recover and the store level at each sector line."""
    if not sector_bounds:
        return []
    mid_d = 0.5 * (sig.d[:-1] + sig.d[1:])
    dt = np.where(dyn.usable, dyn.dt, 0.0)
    step = np.nan_to_num(mguk.p_dc_kw, nan=0.0) * dt / 1000.0
    out = []
    start = 0.0
    for mark in sector_bounds:
        end = mark.get("distance")
        if end is None:
            continue
        m = (mid_d >= start) & (mid_d < end)
        soc = None
        if store.energy_mj is not None:
            soc = float(np.interp(end, sig.d, store.energy_mj))
        out.append({
            "label": mark.get("label"),
            "deployMj": num(float(np.sum(np.maximum(step[m], 0.0))), 3),
            "recoverMj": num(float(-np.sum(np.minimum(step[m], 0.0))), 3),
            "socMj": num(soc, 3),
            "socPct": num(soc / window_mj * 100 if soc is not None else None, 1),
            "socDeltaMj": num(float(np.interp(end, sig.d, store.delta_mj)), 3),
        })
        start = end
    return out


# --------------------------------------------------------------------------- #
# 16. The public entry point
# --------------------------------------------------------------------------- #
def analyse_lap(car: pd.DataFrame, position: pd.DataFrame | None,
                reg: EnergyRegulation, params: VehicleParams,
                calibration: Calibration | None = None,
                baseline: DeployBaseline | None = None,
                lap_flags: dict | None = None, corners: list | None = None,
                sector_bounds: list | None = None,
                with_traces: bool = True, with_sensitivity: bool = True) -> dict | None:
    """Everything this module can say about one lap's energy.

    Returns None when the lap cannot carry the analysis at all — no usable
    channels, too few samples. Returns a payload with ``available: False`` and a
    reason when the model runs but cannot defend the answer, which is the case
    Article 42 of the brief is about: no number at all beats a number nobody
    should believe.
    """
    sig = condition_lap(car, position)
    if sig is None:
        return None
    lap_flags = lap_flags or {}

    noise_floor = (calibration.noise_floor_kw if calibration
                   else ENERGY_THRESHOLDS["clipping_min_deficit_kw"])
    if calibration is not None:
        params = params.replace(cda_m2=calibration.cda_eff)

    dyn = longitudinal_balance(sig, params)
    mguk = estimate_mguk_power(dyn, params, reg)
    window = reg.value("es_window", ES_WINDOW_MJ)
    store = estimate_energy_store_state(dyn, mguk, window, _recharge_cap(reg))

    cda_frac = None
    if calibration is not None and calibration.cda_eff > 0:
        cda_frac = (calibration.cda_high - calibration.cda_low) / 2.0 / calibration.cda_eff
    band = (sensitivity_band(sig, params, reg, noise_floor, cda_frac)
            if with_sensitivity else {})
    confidence = grade_confidence(sig, dyn, mguk, store, band, lap_flags, calibration)

    payload = {
        "modelVersion": ENERGY_MODEL_VERSION,
        "regulationVersion": reg.version,
        "available": confidence["level"] != "NONE" and store.feasible,
        "confidence": confidence,
        "params": params.to_json(),
        "calibration": calibration.to_json() if calibration else None,
        "quality": sig.quality,
        "notes": list(sig.notes),
        "label": "ESTIMADO",
    }
    if not payload["available"]:
        payload["reason"] = (store.reason if not store.feasible
                             else "; ".join(confidence["reasons"]))
        payload["message"] = (
            "No se puede estimar la gestión energética de esta vuelta con "
            "suficiente confianza. " + payload["reason"])
        return payload

    state, state_info, expected_kw, clip_prob, substate = classify_energy_states(
        sig, dyn, mguk, noise_floor, baseline)

    # Confidence gating.
    #
    # A grade is only worth having if it changes what gets published. LOW means
    # the model cannot defend WHERE inside the 4 MJ window the store sat — so at
    # LOW the absolute level is withheld and only the RELATIVE trace survives.
    # It is not shown faintly, or with a wider band, or with a caveat next to
    # it: it is not shown. A percentage that reaches a reader is a percentage
    # that gets quoted without whatever was written beside it.
    gated = confidence["level"] == "LOW"
    # Withholding the absolute level means withholding EVERY absolute number
    # derived from it, and the first version of this gate did not. It cleared
    # the start and the end and left `energy_mj` in place whenever the store had
    # already declared itself non-absolute — so the minimum, and the whole
    # percentage trace, went out anyway. A gate with a hole in it is worse than
    # no gate, because it reads like one.
    if gated or not store.absolute:
        store.absolute = False
        store.energy_mj = None
    if gated:
        store.reason = (
            "Confianza baja: no se publica el nivel absoluto del ES, solo su "
            "evolucion relativa dentro de la vuelta. " + (store.reason or "")).strip()
    totals = state_totals(state, dyn, mguk, store.step_mj)
    balance = energy_balance(store, totals, window)
    residual = model_residual(sig, dyn, mguk, params)

    dt_ok = np.where(dyn.usable, dyn.dt, 0.0)
    p_dc = np.nan_to_num(mguk.p_dc_kw, nan=0.0)
    total_t = float(np.sum(dt_ok))
    deploying = p_dc > ENERGY_THRESHOLDS["neutral_kw"]

    payload.update({
        "states": totals,
        "stateInfo": state_info,
        "balance": balance,
        "residual": residual,
        "sensitivity": band,
        "gated": gated,
        "soc": {
            "absolute": store.absolute,
            # The interval of starting levels that satisfies 0 <= E0 + C[k] <= W
            # for every sample. It is the honest answer whether or not it is
            # narrow enough to call the level pinned, so it is always published.
            "feasibleE0LowMj": num(store.e0_low_mj, 3),
            "feasibleE0HighMj": num(store.e0_high_mj, 3),
            "feasibleWidthMj": num(
                None if (store.e0_low_mj is None or store.e0_high_mj is None)
                else store.e0_high_mj - store.e0_low_mj, 3),
            "windowMj": num(window, 2),
            "spanMj": num(store.span_mj, 3),
            "deployedMj": num(store.deployed_mj, 3),
            "recoveredMj": num(store.recovered_mj, 3),
            # Absolute SoC is not observable from public data unless the window
            # constraints happen to pin it. Say so in the payload rather than
            # leaving a null for the UI to interpret.
            "absoluteReason": None if store.absolute else (
                store.reason or "El nivel absoluto del ES no es observable con datos públicos"),
            "startMj": num(store.e0_mj if store.absolute else None, 3),
            "startPct": num(store.e0_mj / window * 100
                            if (store.absolute and store.e0_mj is not None) else None, 1),
            "minMj": num(float(np.min(store.energy_mj)) if store.energy_mj is not None else None, 3),
            "minPct": num(float(np.min(store.energy_mj)) / window * 100
                          if store.energy_mj is not None else None, 1),
            # The deepest point of the RELATIVE trace, which survives the gate
            # because it says how far the store fell during the lap without
            # claiming where it fell from.
            "minDeltaPct": num(float(np.min(store.delta_mj)) / window * 100, 1),
            "endMj": balance["endMj"] if store.absolute else None,
            "endPct": balance["endPct"] if store.absolute else None,
            "deltaMj": num(float(store.delta_mj[-1]), 3),
            "deltaPct": num(float(store.delta_mj[-1]) / window * 100, 1),
            "spanMj": num(store.span_mj, 3),
            "spanPct": num(store.span_mj / window * 100, 1),
            "e0LowMj": num(store.e0_low_mj, 3), "e0HighMj": num(store.e0_high_mj, 3),
            # The level the estimated trace is anchored to, and the convention
            # that produced it — so the chart can name its own assumption
            # instead of the reader having to infer it.
            "estimatedStartMj": num(store.e0_high_mj, 3),
            "estimatedStartPct": num(store.e0_high_mj / window * 100
                                     if store.e0_high_mj is not None else None, 1),
            "estimatedEndMj": num(
                store.e0_high_mj + float(store.delta_mj[-1])
                if store.e0_high_mj is not None else None, 3),
            # Peak and floor of the anchored trajectory. The peak is the window
            # ceiling by construction — that is what "upper anchor" means — and
            # publishing it says so rather than leaving it to be noticed.
            "estimatedPeakMj": num(
                store.e0_high_mj + float(np.max(store.delta_mj))
                if store.e0_high_mj is not None else None, 3),
            "estimatedMinMj": num(
                store.e0_high_mj + float(np.min(store.delta_mj))
                if store.e0_high_mj is not None else None, 3),
            "estimatedAnchor": "upper" if store.e0_high_mj is not None else None,
            "estimatedAnchorNote": (
                "Trayectoria anclada al mayor nivel inicial compatible con la ventana "
                f"reglamentaria de {window:.1f} MJ (art. C5.2.9). Es una cota superior del "
                "recorrido reconstruido, no un SoC identificado: el dato público no dice "
                "dónde estaba el ES. El intervalo factible se publica al lado."
                if store.e0_high_mj is not None else None),
            "bandPct": num(_soc_band_pct(band, window), 1),
            "reason": store.reason,
            "windowMj": num(window, 2),
        },
        "deployment": {
            "totalMj": num(store.deployed_mj, 3),
            "seconds": num(float(np.sum(dt_ok[deploying])), 2),
            "distanceM": num(float(np.sum(dyn.dd[deploying])), 1),
            "timePct": num(float(np.sum(dt_ok[deploying]) / total_t * 100) if total_t else None, 1),
            "secondsAbove300Kw": num(float(np.sum(dt_ok[p_dc > 300.0])), 2),
            "secondsAtCeiling": num(
                float(np.sum(dt_ok[p_dc >= mguk.deploy_ceiling_kw - 5.0])), 2),
            "meanKw": num(float(np.sum(p_dc[deploying] * dt_ok[deploying])
                                / np.sum(dt_ok[deploying])) if deploying.any() else None, 1),
            "peakKw": num(sustained_peak_kw(p_dc, dyn.dt, 1), 1),
        },
        "recovery": {
            "totalMj": num(store.recovered_mj, 3),
            "bySource": balance["bySource"],
            "otherBreakdown": substate_totals(substate, dyn, store.step_mj,
                                              store.recovered_mj),
            # Recovery the speed trace actually supports: the total minus the
            # part that only exists because the ICE estimate came out above the
            # crank power. It is published ALONGSIDE the total, never instead of
            # it, and the unsupported part is never moved into a named mechanism
            # — laundering it into "braking" would be worse than the bucket.
            "supportedMj": num(
                store.recovered_mj
                - (substate_totals(substate, dyn, store.step_mj, store.recovered_mj)
                   ["MODEL_RESIDUAL_REGEN"]["energyMj"] or 0.0), 3),
            "peakKw": num(sustained_peak_kw(p_dc, dyn.dt, -1), 1),
            "limitLow": num(reg.limits["recharge_per_lap"].low, 2),
            "limitHigh": num(reg.limits["recharge_per_lap"].high, 2),
            "excessMj": num(store.recharge_excess_mj, 3),
            "withinLimit": bool(store.recovered_mj
                                <= (reg.limits["recharge_per_lap"].high or 1e9) + 1e-6),
        },
        "clipping": {
            **_clip_summary(totals["CLIPPING"], total_t, state_info),
            # Time-weighted mean over the intervals where clipping is even
            # possible, so it is "how clipped was this lap" rather than "how
            # much of the lap was flagged".
            "meanProbability": num(float(
                np.sum(clip_prob * dt_ok) / max(float(np.sum(dt_ok[clip_prob > 0])), 1e-9))
                if (clip_prob > 0).any() else 0.0, 3),
            "secondsAbove50pct": num(float(np.sum(dt_ok[clip_prob >= 0.5])), 2),
            "secondsAbove80pct": num(float(np.sum(dt_ok[clip_prob >= 0.8])), 2),
        },
        "superclipping": _clip_summary(totals["SUPERCLIPPING"], total_t, state_info),
        "taper": _clip_summary(totals["REGULATORY_TAPER"], total_t, state_info),
        "events": state_events(state, sig, dyn, mguk, expected_kw,
                               ("CLIPPING", "SUPERCLIPPING", "LIFT_COAST_REGEN",
                                "REGULATORY_TAPER"), corners),
        "sectors": sector_energy(sig, dyn, mguk, store, sector_bounds or [], window),
        "lapEnergy": {
            # The number that stops anyone reading the kinetic-energy drop as
            # "energy recovered". At Zandvoort the discs take four fifths of it.
            "frictionBrakeMj": num(float(np.sum(mguk.friction_brake_kw * dt_ok)) / 1000.0, 3),
            "shortfallMj": num(mguk.residual_mj, 3),
            "wheelMj": num(float(np.sum(dyn.e_wheel)) / 1e6, 3),
            "aeroMj": num(float(np.sum(dyn.e_aero)) / 1e6, 3),
            "rollingMj": num(float(np.sum(dyn.e_rolling)) / 1e6, 3),
            "gradientMj": num(float(np.sum(dyn.e_gradient)) / 1e6, 3),
            "kineticMj": num(float(np.sum(dyn.e_kinetic)) / 1e6, 3),
        },
    })

    if with_traces:
        payload["trace"] = build_traces(sig, dyn, mguk, store, state, window,
                                        payload["soc"]["bandPct"], expected_kw)
        payload["map"] = track_map(sig, state, mguk, position)
    return payload


def _soc_band_pct(band: dict, window_mj: float) -> float | None:
    """The state-of-charge band, as a percentage of the regulatory window."""
    value = (band.get("band") or {}).get("socSpanPct")
    if value is None:
        deployed = (band.get("band") or {}).get("deployedMj")
        if deployed is None:
            return None
        value = deployed / window_mj * 100.0
    return float(value)


def _clip_summary(entry: dict, total_t: float, info: dict) -> dict:
    """The metric block Articles 17 and 30 ask for, for one deploy-side state."""
    return {
        "seconds": entry["seconds"], "distanceM": entry["metres"],
        "lapTimePct": entry["timePct"], "lapDistancePct": entry["distancePct"],
        "events": entry["events"],
        "energyMj": entry["energyMj"],
        "meanKw": entry["meanKw"], "peakKw": entry["peakKw"],
        "thresholdKw": info.get("clippingThresholdKw"),
    }


# --------------------------------------------------------------------------- #
# 17. CSV
# --------------------------------------------------------------------------- #
CSV_COLUMNS = ("distance_m", "time_s", "speed_kmh", "throttle_pct", "brake",
               "gear", "mguk_est_kw", "soc_est_pct", "soc_est_mj",
               "soc_delta_mj", "energy_state", "confidence")


def trace_csv_rows(payload: dict) -> list:
    """The trace as rows, with the estimate's confidence carried on every one.

    A CSV that drops the confidence is a CSV whose numbers will be quoted
    without it, so it travels in the data rather than in the covering note.
    """
    trace = payload.get("trace") or {}
    if not trace.get("distance"):
        return []
    level = (payload.get("confidence") or {}).get("level")
    n = len(trace["distance"])

    def col(name):
        v = trace.get(name)
        return v if isinstance(v, list) and len(v) == n else [None] * n

    rows = []
    for i in range(n):
        rows.append({
            "distance_m": col("distance")[i], "time_s": col("time")[i],
            "speed_kmh": col("speed")[i], "throttle_pct": col("throttle")[i],
            "brake": col("brake")[i], "gear": col("gear")[i],
            "mguk_est_kw": col("mgukKw")[i],
            "soc_est_pct": col("socPct")[i], "soc_est_mj": col("socMj")[i],
            "soc_delta_mj": col("socDeltaMj")[i],
            "energy_state": col("state")[i], "confidence": level,
        })
    return rows


# --------------------------------------------------------------------------- #
# 18. Session orchestration
#
# One estimate per session, driver and lap feeds every chart. The expensive part
# is not the arithmetic — it is FastF1 assembling a lap's telemetry — so the
# conditioned signals are built once and the calibration, the baseline and every
# per-lap analysis read from the same set.
# --------------------------------------------------------------------------- #
CALIBRATION_DRIVERS_PER_TEAM = 2
CALIBRATION_LAPS_PER_DRIVER = 3

# Where a calibration may take its laps from, in order of preference.
#
# Qualifying first, and this is the change that mattered. Identification wants
# a car being driven as hard as it can be driven with nothing else going on:
# no traffic, no tyre management, no lifting to save fuel, no neutralisation. A
# qualifying push lap is the only thing on a race weekend that is reliably all
# of those at once.
#
# A RACE lap is the opposite. It is driven in traffic, under tyre management,
# with part-throttle saving that has nothing to do with the car's drag — and
# fitting to it does not fail loudly, it fails by inflating the drag until the
# arithmetic works. That is what produced 1.4 to 2.0 m2 at the 2026 Hungarian
# GP. Race data is now where the model is APPLIED and TESTED, never where it is
# identified.
CALIBRATION_PREFERENCE = ("Q", "SQ", "FP2", "FP3", "FP1")

# A calibration lap has to be within this of the driver's own best, or it is
# not a push lap — it is an out-lap, a cool-down or an aborted run.
PUSH_LAP_WINDOW = 1.02

# And it has to be free of the things that make a lap say something other than
# what the car can do.
# Zero lift & coast events is the real test, and it is the one the project has
# already validated: the detector only fires when the driver was on the throttle
# before the lift, the car actually slows, and braking follows.
PUSH_LAP_MAX_LIFT_EVENTS = 0
# Time off throttle and off brake is NOT that test. A clean Zandvoort push lap
# spends 4 to 9 % of itself coasting purely in pedal transitions across fourteen
# corners — VER's pole run is 8.8 % with zero lift events. Set at 4 % this
# rejected almost the entire grid for driving through corners.
PUSH_LAP_MAX_COAST_SHARE = 13.0    # % of lap time off throttle and off brake
PUSH_LAP_MIN_FULL_SHARE = 35.0     # % of lap time at full throttle


@dataclass
class SessionEnergy:
    """Everything one session's energy analysis shares between its laps."""
    regulation: EnergyRegulation
    base_params: VehicleParams
    rho_source: str
    calibrations: dict = field(default_factory=dict)      # team -> Calibration
    baselines: dict = field(default_factory=dict)         # team -> DeployBaseline
    families: dict = field(default_factory=dict)          # family -> eta_thermal
    calibration_session: str = ""
    notes: list = field(default_factory=list)

    def for_team(self, team: str | None):
        return (self.calibrations.get(team or ""), self.baselines.get(team or ""))

    def params_for(self, team: str | None) -> VehicleParams:
        """Base parameters with this team's fitted area AND its family's ICE."""
        cal = self.calibrations.get(team or "")
        if cal is None:
            return self.base_params
        return self.base_params.replace(cda_m2=cal.cda_eff, eta_thermal=cal.eta_thermal)

    def to_json(self) -> dict:
        return {
            "modelVersion": ENERGY_MODEL_VERSION,
            "regulation": self.regulation.to_json(),
            "baseParams": self.base_params.to_json(),
            "rhoSource": self.rho_source,
            "calibrationSession": self.calibration_session,
            "calibrations": {k: v.to_json() for k, v in self.calibrations.items()},
            "baselines": {k: v.to_json() for k, v in self.baselines.items() if v.usable},
            "puFamilies": {k: num(v, 3) for k, v in self.families.items()},
            "notes": list(self.notes),
        }


def push_lap_quality(sig: LapSignals, corners=None) -> dict:
    """Whether one lap is clean enough to identify a physical parameter on.

    Everything here is read off the RAW channels, before the energy model runs,
    so a lap is not admitted or refused on the strength of the very estimate it
    is going to be used to produce.
    """
    dyn_state = None
    reasons = []
    tel = pd.DataFrame({
        "Time": pd.to_timedelta(sig.t, unit="s"),
        "Distance": sig.d,
        "Speed": sig.v * 3.6,
        "Throttle": sig.throttle,
        "Brake": sig.brake,
    })
    state = driving_state(tel, basis="time")
    if state is None:
        return {"ok": False, "reasons": ["sin estado de conduccion utilizable"]}
    dyn_state = state

    if state["coast"] > PUSH_LAP_MAX_COAST_SHARE:
        reasons.append(f"{state['coast']:.1f} % de la vuelta levantando")
    if state["full"] < PUSH_LAP_MIN_FULL_SHARE:
        reasons.append(f"solo {state['full']:.1f} % a fondo")

    lc = estimate_lift_and_coast(tel, corners, context={})
    events = (lc or {}).get("count", 0)
    if events > PUSH_LAP_MAX_LIFT_EVENTS:
        reasons.append(f"{events} evento(s) de lift & coast")

    return {"ok": not reasons, "reasons": reasons, "state": dyn_state,
            "liftEvents": events}


def _push_laps(session, abbr: str, limit: int) -> list:
    """A driver's fastest laps that are actually push laps.

    The timing filters come first because they are cheap: no pit lane, no
    neutralisation, no yellow, not deleted, and within a small window of the
    driver's own best. The channel-level test in ``push_lap_quality`` runs later,
    once the telemetry has been conditioned, because it costs a FastF1 call.
    """
    laps = session.laps.pick_drivers(abbr)
    if laps is None or laps.empty:
        return []
    df = laps[laps["LapTime"].notna() & laps["PitInTime"].isna() & laps["PitOutTime"].isna()]
    if df.empty:
        return []
    if "TrackStatus" in df:
        status = df["TrackStatus"].astype(str)
        df = df[status.str.fullmatch(r"1*") | (status == "")]
    if "Deleted" in df:
        deleted = df["Deleted"].map(lambda v: False if pd.isna(v) else bool(v))
        df = df[~deleted.astype(bool)]
    if df.empty:
        return []
    secs = df["LapTime"].dt.total_seconds()
    best = float(secs.min())
    df = df[secs <= best * PUSH_LAP_WINDOW]
    return list(df.sort_values("LapTime").head(limit).iterrows())


def _condition_from_lap(lap) -> LapSignals | None:
    try:
        car = lap.get_car_data().add_distance()
        pos = lap.get_telemetry()
    except Exception:  # noqa: BLE001
        return None
    return condition_lap(car, pos)


def _calibration_signals(session, code: str, corners=None, drivers=None) -> tuple:
    """Conditioned push laps for every team in one session, plus what was refused."""
    try:
        entries = session.laps[["Driver", "Team"]].dropna().drop_duplicates()
    except Exception:  # noqa: BLE001
        return {}, []
    by_team: dict[str, list] = {}
    for _, row in entries.iterrows():
        by_team.setdefault(str(row["Team"]), []).append(str(row["Driver"]))

    wanted = set(drivers or [])
    out: dict[str, dict] = {}
    refused = []
    for team, team_drivers in by_team.items():
        if wanted and not (wanted & set(team_drivers)):
            continue
        per_driver: dict[str, list] = {}
        for abbr in sorted(team_drivers)[:CALIBRATION_DRIVERS_PER_TEAM]:
            sigs = []
            for _, lap in _push_laps(session, abbr, CALIBRATION_LAPS_PER_DRIVER * 2):
                if len(sigs) >= CALIBRATION_LAPS_PER_DRIVER:
                    break
                sig = _condition_from_lap(lap)
                if sig is None:
                    continue
                quality = push_lap_quality(sig, corners)
                if not quality["ok"]:
                    refused.append((abbr, int(lap["LapNumber"]), quality["reasons"]))
                    continue
                sigs.append(sig)
            if sigs:
                per_driver[abbr] = sigs
        if per_driver:
            out[team] = per_driver
    return out, refused


def prepare_session(session, year: int, rnd: int, code: str, event: str | None,
                    load_session_fn=None, drivers=None,
                    corners=None) -> SessionEnergy:
    """Resolve the regulation, calibrate every power-unit family, build baselines.

    ``load_session_fn(year, rnd, code)`` lets a session reach for another session
    of the same event to borrow push laps from — which every session now does,
    because identification wants qualifying and most sessions are not it.
    """
    reg = get_energy_regulation(year, event, code)
    kind = reg.session_kind
    rho, rho_src = air_density(session)
    base = VehicleParams(
        mass_kg=(reg.value("min_mass", 726.0) or 726.0) + NOMINAL_TYRE_MASS_KG,
        fuel_kg=FUEL_BY_KIND.get(kind, 30.0), rho=rho)

    ctx = SessionEnergy(regulation=reg, base_params=base, rho_source=rho_src)
    if reg.version == "unsupported":
        ctx.notes.extend(reg.notes)
        return ctx

    # Find the best available source of push laps for this event.
    candidates = [code] + [c for c in CALIBRATION_PREFERENCE if c != code]
    candidates.sort(key=lambda c: CALIBRATION_PREFERENCE.index(c)
                    if c in CALIBRATION_PREFERENCE else 99)
    signals, refused, cal_code = {}, [], ""
    cal_base = base
    for candidate in candidates:
        other = session
        if candidate != code:
            if load_session_fn is None:
                continue
            try:
                other = load_session_fn(year, rnd, candidate)
            except Exception:  # noqa: BLE001
                continue
            if other is None:
                continue
        try:
            if other.laps is None or other.laps.empty:
                continue
        except Exception:  # noqa: BLE001
            continue
        found, refused = _calibration_signals(other, candidate, corners, drivers)
        if found:
            signals, cal_code = found, candidate
            # The car the calibration laps were driven in is not the car this
            # session is about. A qualifying lap carries about 10 kg of fuel and
            # a race lap about 55, and fitting Q laps while telling the model
            # they weigh 45 kg more made it demand power the regulation forbids
            # — so the feasibility floor pushed the area down until it hit its
            # bound. At the 2026 Hungarian GP that pinned nine of eleven teams
            # at 0.55 m2, the smallest area the search may return.
            cal_kind = ("race" if candidate in ("R", "S")
                        else "quali" if candidate in ("Q", "SQ") else "practice")
            cal_reg = get_energy_regulation(year, event, candidate)
            cal_rho, _ = air_density(other)
            cal_base = base.replace(
                mass_kg=(cal_reg.value("min_mass", 726.0) or 726.0) + NOMINAL_TYRE_MASS_KG,
                fuel_kg=FUEL_BY_KIND.get(cal_kind, 30.0),
                rho=cal_rho)
            break

    ctx.calibration_session = cal_code
    if not signals:
        ctx.notes.append(
            "No hay vueltas rapidas limpias en ninguna sesion de la prueba: el area "
            "resistiva queda sin identificar y la confianza baja en consecuencia.")
        return ctx
    if cal_code != code:
        ctx.notes.append(
            f"El area resistiva se identifica sobre vueltas rapidas de {cal_code} de la "
            f"misma prueba y se aplica aqui. Una vuelta de carrera se conduce con "
            f"trafico, gestion de neumaticos y levantamientos, asi que no identifica "
            f"un parametro fisico: sirve para APLICAR y COMPROBAR el modelo, no para "
            f"ajustarlo.")
    if refused:
        ctx.notes.append(
            f"{len(refused)} vuelta(s) descartadas por no ser vueltas rapidas limpias.")

    # Group the teams by power-unit family and fit each family together.
    by_family: dict[str, dict] = {}
    for team, per_driver in signals.items():
        by_family.setdefault(pu_family(team), {})[team] = per_driver

    for family, teams in by_family.items():
        eta, cals = fit_pu_family(
            teams, cal_base, reg,
            basis=f"{cal_code} - vueltas rapidas limpias, bracket de factibilidad",
            source_session=cal_code, family=family)
        ctx.families[family] = eta
        ctx.calibrations.update(cals)

    for team, cal in ctx.calibrations.items():
        # The baseline of "what this car normally deploys" has to be built in
        # the car the calibration laps were driven in, or the deployment it
        # records is a different car's.
        fitted = cal_base.replace(cda_m2=cal.cda_eff, eta_thermal=cal.eta_thermal)
        pairs = []
        for sigs in signals.get(team, {}).values():
            for sig in sigs:
                dyn = longitudinal_balance(sig, fitted)
                pairs.append((dyn, estimate_mguk_power(dyn, fitted, reg)))
        ctx.baselines[team] = build_deploy_baseline(pairs)

    return ctx


# The channels condition_lap() reads. Named once, here, so the cheap
# eligibility check below cannot drift from what the model actually needs.
ENERGY_REQUIRED_CHANNELS = ("Speed", "Time", "Distance", "Throttle", "Brake", "nGear", "RPM")

_CHANNEL_ES = {
    "Speed": "velocidad", "Time": "tiempo", "Distance": "distancia",
    "Throttle": "acelerador", "Brake": "freno", "nGear": "marcha", "RPM": "RPM",
}


def lap_energy_eligibility(lap_row) -> dict:
    """Can this lap be modelled — answered WITHOUT running the model.

    Populating a driver selector must not cost twenty full energy solves. The
    expensive part of an analysis is the longitudinal balance, the MGU-K
    estimate, the state classification and the sensitivity band; none of that is
    needed to know whether the inputs exist. This applies exactly the two gates
    ``condition_lap`` applies — the channels it reads, and
    ``ENERGY_THRESHOLDS["min_samples"]`` valid samples after outlier rejection —
    and nothing else.

    Returns ``{"available": bool, "reason": str|None, "samples": int}``.
    """
    minimum = ENERGY_THRESHOLDS["min_samples"]
    try:
        car = lap_row.get_car_data().add_distance()
    except Exception as exc:  # noqa: BLE001
        return {"available": False, "samples": 0,
                "reason": f"No se pudo leer la telemetría del coche ({type(exc).__name__})"}
    if car is None or car.empty:
        return {"available": False, "samples": 0,
                "reason": "La vuelta no tiene telemetría de coche"}

    missing = [c for c in ENERGY_REQUIRED_CHANNELS if c not in car]
    if missing:
        names = ", ".join(_CHANNEL_ES.get(c, c) for c in missing)
        return {"available": False, "samples": int(len(car)),
                "reason": f"Faltan datos de {names}"}

    # The same validity mask condition_lap uses, without building the signals.
    t = car["Time"].dt.total_seconds().to_numpy(dtype=float)
    v = pd.to_numeric(car["Speed"], errors="coerce").to_numpy(dtype=float)
    d = pd.to_numeric(car["Distance"], errors="coerce").to_numpy(dtype=float)
    thr = pd.to_numeric(car["Throttle"], errors="coerce").to_numpy(dtype=float)
    gear = pd.to_numeric(car["nGear"], errors="coerce").to_numpy(dtype=float)
    rpm = pd.to_numeric(car["RPM"], errors="coerce").to_numpy(dtype=float)
    ok = (np.isfinite(t) & np.isfinite(v) & np.isfinite(d) & np.isfinite(thr)
          & np.isfinite(rpm) & np.isfinite(gear)
          & (v >= 0) & (v < 400) & (rpm >= 0) & (rpm < 20000))
    ok[1:] &= np.diff(t) > 0
    samples = int(ok.sum())
    if samples < minimum:
        return {"available": False, "samples": samples,
                "reason": f"Solo {samples} muestras válidas; el modelo necesita {minimum}"}
    return {"available": True, "samples": samples, "reason": None}


def analyse_driver_lap(session, ctx: SessionEnergy, abbr: str, lap_row,
                       corners=None, sector_bounds=None,
                       with_traces=True, with_sensitivity=True) -> dict | None:
    """One driver's lap, through the session's own calibration."""
    from metrics import lap_context

    try:
        car = lap_row.get_car_data().add_distance()
        pos = lap_row.get_telemetry()
    except Exception:  # noqa: BLE001
        return None
    team = lap_row.get("Team") if isinstance(lap_row.get("Team"), str) else None
    cal, baseline = ctx.for_team(team)
    payload = analyse_lap(
        car, pos, ctx.regulation, ctx.params_for(team), calibration=cal,
        baseline=baseline, lap_flags=lap_context(lap_row), corners=corners,
        sector_bounds=sector_bounds, with_traces=with_traces,
        with_sensitivity=with_sensitivity)
    if payload is None:
        return None
    payload["driver"] = abbr
    payload["team"] = team
    payload["lap"] = int(lap_row["LapNumber"]) if pd.notna(lap_row.get("LapNumber")) else None
    return payload


# --------------------------------------------------------------------------- #
# 19. Methodology — the same block every energy chart shows behind its ⓘ
# --------------------------------------------------------------------------- #
def methodology(ctx: SessionEnergy, subject: str = "energía") -> dict:
    reg = ctx.regulation
    doc = reg.to_json()["documents"]["technical"]
    recharge = reg.limits.get("recharge_per_lap")
    recharge_text = (
        f"entre {recharge.low:g} y {recharge.high:g} MJ"
        if recharge is not None and not recharge.known else "8,5 MJ")
    cal_note = ""
    for cal in ctx.calibrations.values():
        if cal.note:
            cal_note = " " + cal.note
            break
    return {
        "source": (
            "Canales originales de coche de FastF1 — velocidad, acelerador, freno, "
            "marcha y régimen — en su base de tiempos real, sin remuestrear. El perfil "
            "de altitud y la curvatura de la trazada salen del feed de posición. "
            "La densidad del aire sale de la meteorología de la sesión "
            f"({ctx.rho_source}). Ninguno de esos canales es la potencia del MGU-K ni "
            "el estado de carga: el feed público no los publica."),
        "filtering": (
            "Se descartan muestras con lectura no física o reloj no monótono, y los "
            "intervalos de más de "
            f"{ENERGY_THRESHOLDS['max_gap_s']:.2f} s no aportan energía a la cuenta. "
            "Se rechaza la vuelta entera si entra o sale de boxes, transcurre bajo "
            "SC/VSC o bandera amarilla, o ha sido anulada."),
        "calculation": (
            "Balance longitudinal de ENERGÍA por intervalo — cinética, aerodinámica, "
            "rodadura y desnivel — en vez de potencia por muestra: a 4 Hz, derivar la "
            "velocidad muestra a muestra devuelve 1,9 g de aceleración longitudinal a "
            "180 km/h, que ningún F1 hace. La potencia del ICE se acota con el límite "
            "de flujo de energía de combustible de los artículos C5.2.3 y C5.2.4 y con "
            "el par mínimo del mapa de demanda de C5.12.3; lo que queda es el MGU-K, "
            "sujeto a C5.2.7 (350 kW absolutos), C5.2.8 (la curva potencia-velocidad) "
            "y C5.2.11 (500 Nm al cigüeñal). Lo que la frenada pide por encima de eso "
            "son los frenos de fricción, y NO se cuenta como recuperación. El estado "
            "del ES se integra y su nivel inicial se resuelve como el único intervalo "
            "compatible con la ventana de 4 MJ de C5.2.9."),
        "assumptions": (
            "Un área resistiva efectiva por equipo, calibrada exigiendo que la vuelta "
            "cierre energéticamente, y un mapa del ICE lineal en el pedal. Ambos son "
            "SUPUESTOS y están casi confundidos entre sí: no se publica como área "
            "aerodinámica porque no lo es." + cal_note),
        "validation": (
            "La reconstrucción se re-integra y se compara contra la velocidad real; el "
            "residuo en km/h se publica con cada vuelta. Los estados energéticos "
            "particionan la vuelta — un intervalo, un estado — y el desglose de "
            "recuperación suma exactamente el total. La calibración se ajusta en unas "
            "vueltas y el residuo se mide en otras."),
        "uncertainty": (
            "La banda sale de mover cada supuesto a los extremos de su rango físico y "
            "recalcular: área resistiva, eficiencia térmica, rodadura, inercia "
            "rotativa, transmisión, eficiencia de recuperación, combustible a bordo y "
            "densidad del aire. Se suman en cuadratura."),
        "limitations": (
            "ESTIMACIÓN. El feed público no publica SoC, potencia ni par del MGU-K, "
            "par del ICE, la petición de brake-by-wire ni el reparto fricción/regen. "
            "El reparto instantáneo entre ICE y MGU-K a carga parcial es estrategia "
            "del equipo y no se puede observar. En 2026 el canal DRS viene vacío y el "
            "estado de Overtake no se publica, así que no se puede saber si un tramo "
            "corría bajo la envolvente de C5.2.8(ii). El límite de recarga por vuelta "
            f"aplicado a esta prueba tampoco es público (B7.2.1b): sólo se sabe que está {recharge_text}. "
            f"Reglamento: {doc['title']} · Issue {doc['issue']} · {doc['published']}."),
    }
