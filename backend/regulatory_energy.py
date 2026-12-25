"""The 2026 energy envelope, resolved per session — never hard-coded per number.

The 2026 rules do not give Formula 1 one energy envelope. They give it a
*framework*, and the numbers that actually apply to a car on a given Saturday
come from three different places:

* **Section C (Technical)** carries the limits that hold everywhere and always:
  350 kW of ERS-K DC power, a 4 MJ Energy Store window, the deployment power
  curve as a function of car speed, the 500 Nm MGU-K torque cap.
* **Section B (Sporting), Article B7.2.1(b)** hands the FIA the right to publish
  a *per-Competition* set of limits four weeks before each event — adjusted
  deployment curves, the recharge cap for that circuit, the sectors where the
  Race/Sprint power-limited curve applies, the Detection and Activation lines.
* **Article C5.2.10(i)–(ii)** then lets that per-Competition document cut the
  recharge cap from 8.5 MJ to 7 MJ, and cut it again — to no less than 4 MJ —
  for Sprint Qualifying and Qualifying only.

Two consequences drive the whole design of this module.

**Hard-coding "8.5 MJ" would be wrong.** It is the ceiling of a range whose
applied value changes by circuit and by session. Article B7.2.1(c) even caps how
often it may be cut: twelve Competitions a season, of which at most four below
5 MJ. So a qualifying session at an unknown circuit has a recharge limit of
"between 4 and 8.5 MJ", and saying 8.5 would be inventing a fact.

**The per-Competition document is not public.** B7.2.1(b) provides it to
Competitors, not to the world. So for any specific event this module can resolve
the *framework* exactly and the *applied value* only as a range. Every limit it
returns therefore carries a ``basis``:

    REGULATION          written in the regulations, applies universally
    REGULATION_DEFAULT  the regulation's own default, which a per-event FIA
                        document is permitted to reduce
    NOT_PUBLISHED       decided per Competition in a document that is not public

The UI is expected to show a NOT_PUBLISHED limit as a range, or not at all —
never as a number with a decimal point.

Source documents, both read on 2026-08-22 from fia.com:

    FIA 2026 Formula 1 Regulations — Section C [Technical], Issue 20,
        published 5 August 2026.
    FIA 2026 Formula 1 Regulations — Section B [Sporting], Issue 08,
        published 5 August 2026.
"""

from __future__ import annotations

from dataclasses import dataclass, field, asdict

import re
import unicodedata

import numpy as np

# --------------------------------------------------------------------------- #
# Provenance
# --------------------------------------------------------------------------- #
REGULATION_VERSION = "2026-C20-B08"

DOCUMENTS = {
    "technical": {
        "title": "FIA 2026 Formula 1 Regulations — Section C [Technical]",
        "issue": "20",
        "published": "2026-08-05",
        "url": ("https://www.fia.com/system/files/documents/"
                "fia_2026_f1_regulations_-_section_c_technical_-_iss_20_-_2026-08-05.pdf"),
    },
    "sporting": {
        "title": "FIA 2026 Formula 1 Regulations — Section B [Sporting]",
        "issue": "08",
        "published": "2026-08-05",
        "url": ("https://www.fia.com/system/files/documents/"
                "fia_2026_f1_regulations_-_section_b_sporting_-_iss_08_-_2026-08-05_7.pdf"),
    },
}

# How a number got here.
REGULATION = "REGULATION"                   # universal, written in the regs
REGULATION_DEFAULT = "REGULATION_DEFAULT"   # the default a per-event doc may cut
NOT_PUBLISHED = "NOT_PUBLISHED"             # per-Competition, not public


@dataclass(frozen=True)
class Limit:
    """One limit, with where it came from and how much to trust it.

    ``value`` is None exactly when the applied number is not knowable from
    public documents. In that case ``low``/``high`` bound it, and any caller
    that renders a single number instead of the range is lying.
    """
    value: float | None
    unit: str
    basis: str
    article: str
    document: str = "technical"
    low: float | None = None
    high: float | None = None
    note: str = ""

    @property
    def known(self) -> bool:
        return self.value is not None

    def to_json(self) -> dict:
        doc = DOCUMENTS[self.document]
        return {
            "value": self.value, "unit": self.unit, "basis": self.basis,
            "article": self.article, "low": self.low, "high": self.high,
            "note": self.note,
            "source": f"{doc['title']} · Issue {doc['issue']} · {doc['published']}",
            "url": doc["url"],
        }


# --------------------------------------------------------------------------- #
# C5.2.8 — the deployment power envelope, as a function of car speed
#
# Written verbatim as the regulation writes it: a list of (upper speed bound in
# km/h, intercept kW, slope kW per km/h). Below the first bound the first row
# applies. This is transcribed rather than fitted, so a change of Issue is a
# change of one table.
# --------------------------------------------------------------------------- #
# C5.2.8(i) — Overtake not active. Note the 350 kW absolute cap of C5.2.7 is
# what holds below 290 km/h: 1800 - 5*290 = 350.
ENVELOPE_NORMAL = ((340.0, 1800.0, -5.0), (345.0, 6900.0, -20.0), (np.inf, 0.0, 0.0))
# C5.2.8(ii) — Overtake active. 7100 - 20*337.5 = 350, so full power holds to
# 337.5 km/h before the taper begins.
ENVELOPE_OVERTAKE = ((355.0, 7100.0, -20.0), (np.inf, 0.0, 0.0))
# C5.2.8(iii) — Race/Sprint, on specified circuit sectors, during a power
# limited period. Which sectors those are is B7.2.1(b)(xii): not public.
ENVELOPE_POWER_LIMITED = ((310.0, 250.0, 0.0), (340.0, 1800.0, -5.0),
                          (345.0, 6900.0, -20.0), (np.inf, 0.0, 0.0))

ENVELOPES = {
    "normal": (ENVELOPE_NORMAL, "C5.2.8(i)"),
    "overtake": (ENVELOPE_OVERTAKE, "C5.2.8(ii)"),
    "power_limited": (ENVELOPE_POWER_LIMITED, "C5.2.8(iii)"),
}

# C5.2.7 — the absolute DC power of the ERS-K, in BOTH directions. It is what
# caps recovery too: the regulation says "absolute", not "propulsive".
MAX_ERSK_DC_KW = 350.0

# C5.2.9 — the Energy Store window this whole model lives inside.
ES_WINDOW_MJ = 4.0

# C5.2.10 — recharge per lap, measured at the CU-K HV DC Bus.
RECHARGE_DEFAULT_MJ = 8.5           # the regulation's own default
RECHARGE_CIRCUIT_REDUCED_MJ = 7.0   # C5.2.10(i)
RECHARGE_QUALI_FLOOR_MJ = 4.0       # C5.2.10(ii), "no less than"
RECHARGE_OVERTAKE_BONUS_MJ = 0.5    # C5.2.10(iii)

# C5.2.11 — MGU-K mechanical torque, referred to crankshaft speed. Below roughly
# 6 700 rpm this binds harder than the 350 kW cap, which is why it is in the
# model rather than in a footnote.
MAX_MGUK_TORQUE_NM = 500.0

# C5.2.12 — no MGU-K propulsion below this speed from a standing start.
MGUK_START_SPEED_KMH = 50.0

# C5.2.3 / C5.2.4 — the fuel energy flow ceiling, which is what bounds the ICE.
FUEL_ENERGY_FLOW_MAX_MJ_H = 3000.0
FUEL_FLOW_RPM_KNEE = 10500.0
FUEL_FLOW_SLOPE = 0.27              # MJ/h per rpm
FUEL_FLOW_INTERCEPT = 165.0         # MJ/h

# C5.12.3 — the floor of the driver torque demand map, i.e. how much the engine
# is allowed to brake the car. Nm as a function of engine speed.
ICE_MIN_TORQUE_SLOPE = -0.0027
ICE_MIN_TORQUE_INTERCEPT = -30.0

# C4.1 — minimum mass, in kg, PLUS the Nominal Tyre Mass. The tyre mass is
# published by the tyre supplier each season (C4.7) and is not in the
# regulations, so it is carried separately and labelled as an estimate.
MIN_MASS_QUALI_KG = 726.0
MIN_MASS_OTHER_KG = 724.0
NOMINAL_TYRE_MASS_KG = 44.0         # ESTIMATE: gives the widely quoted 768 kg


def envelope_kw(speed_kmh, mode: str = "normal"):
    """Maximum ERS-K DC power that may propel the car, in kW, at these speeds.

    Vectorised over ``speed_kmh``. The 350 kW cap of C5.2.7 is applied on top,
    because C5.2.8 is written as an *additional* limit, not a replacement.
    """
    v = np.asarray(speed_kmh, dtype=float)
    rows, _ = ENVELOPES.get(mode, ENVELOPES["normal"])
    out = np.zeros_like(v)
    lower = -np.inf
    for upper, intercept, slope in rows:
        band = (v >= lower) & (v < upper)
        out[band] = intercept + slope * v[band]
        lower = upper
    return np.clip(out, 0.0, MAX_ERSK_DC_KW)


def taper_onset_kmh(mode: str = "normal") -> float:
    """Speed at which the envelope stops being a flat 350 kW and starts falling.

    Solved from the table rather than written down twice, so it cannot drift out
    of step with it.
    """
    rows, _ = ENVELOPES.get(mode, ENVELOPES["normal"])
    for _, intercept, slope in rows:
        if slope < 0:
            v = (MAX_ERSK_DC_KW - intercept) / slope
            if np.isfinite(v):
                return float(v)
    return float("inf")


def mguk_torque_power_kw(rpm):
    """The 500 Nm torque cap expressed as a power, in kW, at these engine speeds.

    C5.2.11 refers the torque to crankshaft speed, and C5.18.2 makes the MGU-K
    permanently linked to the crankshaft at a fixed ratio — so engine rpm, which
    the public feed does publish, is the right speed to use.
    """
    n = np.asarray(rpm, dtype=float)
    omega = n * 2.0 * np.pi / 60.0
    return MAX_MGUK_TORQUE_NM * omega / 1000.0


def fuel_energy_flow_max_mj_h(rpm):
    """Fuel energy flow ceiling, MJ/h, from C5.2.3 and C5.2.4."""
    n = np.asarray(rpm, dtype=float)
    below = FUEL_FLOW_SLOPE * n + FUEL_FLOW_INTERCEPT
    return np.minimum(FUEL_ENERGY_FLOW_MAX_MJ_H,
                      np.where(n < FUEL_FLOW_RPM_KNEE, below, FUEL_ENERGY_FLOW_MAX_MJ_H))


def ice_min_power_kw(rpm):
    """Most negative power the ICE may produce (engine braking), from C5.12.3."""
    n = np.asarray(rpm, dtype=float)
    torque = ICE_MIN_TORQUE_SLOPE * n + ICE_MIN_TORQUE_INTERCEPT
    omega = n * 2.0 * np.pi / 60.0
    return torque * omega / 1000.0


# --------------------------------------------------------------------------- #
# The resolved envelope for one session
# --------------------------------------------------------------------------- #
@dataclass
class EnergyRegulation:
    year: int
    event: str | None
    session: str
    session_kind: str
    version: str = REGULATION_VERSION
    limits: dict = field(default_factory=dict)
    envelope_modes: tuple = ("normal",)
    notes: list = field(default_factory=list)
    # Which limits, if any, a verified per-Competition override replaced.
    # Empty means no override is configured — NOT that the default applies.
    event_overrides: list = field(default_factory=list)

    def limit(self, name: str) -> Limit | None:
        return self.limits.get(name)

    def value(self, name: str, default=None):
        lim = self.limits.get(name)
        return lim.value if (lim and lim.known) else default

    def deploy_envelope_kw(self, speed_kmh, mode: str = "normal"):
        return envelope_kw(speed_kmh, mode)

    def to_json(self) -> dict:
        return {
            "version": self.version,
            "year": self.year, "event": self.event,
            "session": self.session, "sessionKind": self.session_kind,
            "limits": {k: v.to_json() for k, v in self.limits.items()},
            "envelopeModes": list(self.envelope_modes),
            "notes": list(self.notes),
            "documents": DOCUMENTS,
            "envelopeCurve": _envelope_curve_json(self.envelope_modes),
        }


def _envelope_curve_json(modes) -> dict:
    """The envelope as points, so the UI can draw it behind the power trace."""
    speeds = np.arange(0.0, 361.0, 2.5)
    out = {"speed": [round(float(v), 1) for v in speeds]}
    for mode in modes:
        out[mode] = [round(float(p), 1) for p in envelope_kw(speeds, mode)]
    return out


# --------------------------------------------------------------------------- #
# Per-Competition overrides
#
# Article B7.2.1(b) hands the applied recharge figure, the adjusted curves and
# the designated sectors to the TEAMS, in a document that is not published. That
# is why `recharge_per_lap` carries a range rather than a number, and it is why
# this table is EMPTY: there is nowhere public to read the per-event value from.
#
# The table exists so that a value which DOES become publicly verifiable can be
# added in one place, without touching the resolver or the UI. An entry must
# carry a citation that a reader can check; "a prompt said so" is not one.
#
# Key:  (season, canonical event key, session kind)  ->  {limit name: Limit}
# Use `from_round` inside an entry when a change applies from a given round
# onward, so a mid-season regulation change is representable rather than
# retro-applied to the whole year.
# --------------------------------------------------------------------------- #
EVENT_ENERGY_OVERRIDES: dict[tuple[int, str, str], dict] = {}


def canonical_event_key(event: str | None) -> str | None:
    """Lowercase, punctuation-free event identity, matching the telemetry keys."""
    if not isinstance(event, str) or not event.strip():
        return None
    ascii_value = unicodedata.normalize("NFKD", event).encode("ascii", "ignore").decode("ascii")
    return re.sub(r"[^a-z0-9]+", "-", ascii_value.lower()).strip("-") or None


def event_energy_override(year: int, event: str | None, session_kind: str,
                          round_number: int | None = None) -> dict:
    """Any publicly verifiable per-Competition override for this session.

    Returns an empty dict when none is configured — which is the current state
    for every event. Callers must treat "no override" as "the applied value is
    not public", never as "the default applies".
    """
    key = (int(year), canonical_event_key(event) or "", str(session_kind))
    entry = EVENT_ENERGY_OVERRIDES.get(key)
    if not entry:
        return {}
    from_round = entry.get("from_round")
    if from_round is not None and (round_number is None or int(round_number) < int(from_round)):
        return {}
    return {name: limit for name, limit in entry.items()
            if name not in ("from_round", "source")}


def get_energy_regulation(year: int, event: str | None = None,
                          session: str = "R", round_number: int | None = None) -> EnergyRegulation:
    """Resolve the energy envelope that applies to one session.

    ``session`` is the RLO session code (FP1/FP2/FP3/SQ/S/Q/R). The result is
    session-aware in three ways the regulations actually are:

    * the recharge cap has a different floor in Qualifying and Sprint
      Qualifying (C5.2.10(ii)) than in every other session;
    * Overtake exists only in a Race or Sprint (B7.2.2), so a qualifying lap
      cannot use the C5.2.8(ii) envelope;
    * the C5.2.8(iii) power-limited curve applies only in a Race or Sprint, and
      only on sectors the FIA names per Competition.

    Years other than 2026 are refused rather than approximated: this module
    transcribes one rule set, and pretending it describes 2025 would be the
    exact failure mode it exists to prevent.
    """
    code = str(session or "R").upper()
    if code in ("R", "S"):
        kind = "race"
    elif code in ("Q", "SQ"):
        kind = "quali"
    else:
        kind = "practice"

    if int(year) != 2026:
        return EnergyRegulation(
            year=int(year), event=event, session=code, session_kind=kind,
            version="unsupported",
            limits={},
            notes=[(f"The energy model only covers the 2026 regulations. "
                    f"{year} uses a different power unit and is not estimated.")
                   if int(year) < 2026 else
                   (f"The energy model only covers the 2026 regulations. {year} changes the "
                    "power limits and leaves the speed curves to a document that is not "
                    "public, so its laps are not estimated.")],
        )

    limits: dict[str, Limit] = {}

    limits["mguk_dc_power"] = Limit(
        value=MAX_ERSK_DC_KW, unit="kW", basis=REGULATION, article="C5.2.7",
        note="The ERS-K's absolute DC power, both deploying and recovering.")

    limits["recovery_power"] = Limit(
        value=MAX_ERSK_DC_KW, unit="kW", basis=REGULATION, article="C5.2.7",
        note="C5.2.7 says \u201cabsolute\u201d, so the same ceiling applies while charging.")

    limits["es_window"] = Limit(
        value=ES_WINDOW_MJ, unit="MJ", basis=REGULATION, article="C5.2.9",
        note="The maximum difference between the highest and lowest state of charge "
             "with the car on track. It is NOT the battery capacity.")

    limits["mguk_torque"] = Limit(
        value=MAX_MGUK_TORQUE_NM, unit="Nm", basis=REGULATION, article="C5.2.11",
        note="Referred to crankshaft speed. Below about 6,700 rpm it binds "
             "harder than the 350 kW does.")

    # The one that genuinely cannot be resolved from public documents.
    if kind == "quali":
        recharge = Limit(
            value=None, unit="MJ", basis=NOT_PUBLISHED, article="C5.2.10(i)(ii)",
            low=RECHARGE_QUALI_FLOOR_MJ, high=RECHARGE_DEFAULT_MJ,
            note="In Qualifying and Sprint Qualifying the FIA may lower the limit to "
                 "no less than 4 MJ (C5.2.10ii). The value applied to this event is "
                 "published only to the teams (B7.2.1b), so here it is a range, not "
                 "a number.")
    else:
        recharge = Limit(
            value=None, unit="MJ", basis=NOT_PUBLISHED, article="C5.2.10(i)",
            low=RECHARGE_CIRCUIT_REDUCED_MJ, high=RECHARGE_DEFAULT_MJ,
            note="8.5 MJ by default, reducible to 7 MJ at circuits where the FIA "
                 "determines that no more can be recovered (C5.2.10i). The applied "
                 "value is published only to the teams (B7.2.1b).")
    limits["recharge_per_lap"] = recharge

    if kind == "race":
        limits["overtake_bonus"] = Limit(
            value=RECHARGE_OVERTAKE_BONUS_MJ, unit="MJ", basis=REGULATION_DEFAULT,
            article="C5.2.10(iii)", note="Extra recharge per lap when Overtake is "
            "enabled and active as the car crosses the line.")
        modes = ("normal", "overtake", "power_limited")
    else:
        modes = ("normal",)

    limits["min_mass"] = Limit(
        value=(MIN_MASS_QUALI_KG if kind == "quali" else MIN_MASS_OTHER_KG),
        unit="kg", basis=REGULATION, article="C4.1",
        note="Plus the Nominal Tyre Mass, which the supplier publishes (C4.7) and "
             f"which is not in the regulations. It is estimated at "
             f"{NOMINAL_TYRE_MASS_KG:.0f} kg.")

    notes = []
    if kind == "race":
        notes.append(
            "In a Race and a Sprint, Overtake exists (B7.2.2) and so does the "
            "C5.2.8(iii) curve on the sectors the FIA designates. The public 2026 "
            "feed publishes neither the Overtake state nor those sectors, so the "
            "model uses the normal envelope and says so.")
    else:
        notes.append(
            "Overtake does not exist outside a Race or a Sprint (B7.2.2), so the "
            "applicable envelope is C5.2.8(i) with no exceptions.")
    notes.append(
        "The per-Competition document of article B7.2.1(b) \u2014 adjusted curves, "
        "applied recharge limit, sectors, detection line \u2014 is handed to the teams "
        "and is not public. What cannot be read is not invented here.")

    # A publicly verifiable per-Competition value, if one has been configured,
    # replaces the range for that limit. Nothing is configured today.
    overrides = event_energy_override(year, event, kind, round_number)
    for name, limit in overrides.items():
        limits[name] = limit
    if overrides:
        notes.append("A verified event-specific limit is applied.")

    return EnergyRegulation(
        year=int(year), event=event, session=code, session_kind=kind,
        limits=limits, envelope_modes=modes, notes=notes,
        event_overrides=sorted(overrides))


DOCUMENT_2027 = {
    "title": "FIA 2027 Formula 1 Regulations — Section C [Technical]",
    "issue": "05",
    "published": "2026-12-10",
    "url": ("https://www.fia.com/system/files/documents/"
            "fia_2027_f1_regulations_-_section_c_technical_-_iss_05_-_2026-12-10.pdf"),
}


def rules_2027() -> dict:
    """The 2027 energy limits beside the 2026 ones, for reading only.

    Nothing computes with these. C5.2.8 replaces the speed curves with flat caps
    and sends the curves themselves to FIA-F1-DOC-111, which is not public, so a
    2027 lap cannot be modelled from what is published.
    """
    rows = [
        ("Electric motor power", "C5.2.7", f"{MAX_ERSK_DC_KW:g} kW", "375 kW"),
        ("Usable battery window", "C5.2.9", f"{ES_WINDOW_MJ:g} MJ", "4.5 MJ"),
        ("Fuel energy flow", "C5.2.3", f"{FUEL_ENERGY_FLOW_MAX_MJ_H:g} MJ/h", "3150 MJ/h"),
        ("Deployment, race with Overtake", "C5.2.8(i)",
         f"up to {MAX_ERSK_DC_KW:g} kW, falling above {taper_onset_kmh('overtake'):g} km/h", "350 kW"),
        ("Deployment, race without Overtake", "C5.2.8(ii)",
         f"up to {MAX_ERSK_DC_KW:g} kW, falling above {taper_onset_kmh('normal'):g} km/h", "300 kW"),
        ("Deployment, qualifying, in power limited periods", "C5.2.8(ii)",
         f"up to {MAX_ERSK_DC_KW:g} kW, falling above {taper_onset_kmh('normal'):g} km/h", "300 kW"),
        ("Deployment, race, on sectors the FIA names", "C5.2.8(iii)", "250 kW", "250 kW"),
        ("Recharge per lap", "C5.2.10", f"{RECHARGE_DEFAULT_MJ:g} MJ", "8.5 MJ"),
        ("Recharge, safety car, formation and out laps", "C5.2.10(b)", "no separate limit", "10 MJ"),
        ("Electric motor torque", "C5.2.11", f"{MAX_MGUK_TORQUE_NM:g} Nm", "500 Nm"),
    ]
    return {
        "year": 2027,
        "headline": "A stronger electric motor, a larger battery window and more fuel flow, "
                    "with flat caps on how much power may be used.",
        "rows": [{"label": a, "article": b, "before": c, "after": d, "changed": c != d}
                 for a, b, c, d in rows],
        "notes": [
            "More limits that depend on speed apply in 2027. They are in FIA-F1-DOC-111, which is "
            "not public, so this site will not estimate 2027 energy with the 2026 model.",
            "As in 2026, the FIA can lower the recharge limit at some circuits and in qualifying.",
        ],
        "source": f"FIA · Section C [Technical] · Issue {DOCUMENT_2027['issue']} · {DOCUMENT_2027['published']}",
        "url": DOCUMENT_2027["url"],
    }


def regulation_card(reg: EnergyRegulation) -> dict:
    """The small "ENERGY REGULATION" card, ready to render.

    A limit whose applied value is not published comes back as a range with the
    reason attached, never as a number.
    """
    rows = []
    for key, label in (
        ("es_window", "Usable ES window"),
        ("mguk_dc_power", "MGU-K power (peak)"),
        ("recovery_power", "Recovery (peak)"),
        ("mguk_torque", "MGU-K torque"),
        ("min_mass", "Minimum mass"),
    ):
        lim = reg.limits.get(key)
        if lim is None:
            continue
        rows.append({
            "label": label, "text": f"{lim.value:g} {lim.unit}",
            "article": lim.article, "basis": lim.basis, "note": lim.note,
            "known": True,
        })

    # The recharge limit is not one number and it is not one range, so it is not
    # shown as either.
    #
    # "4–8.5 MJ" reads like a measurement with error bars. It is not: it is the
    # span of a decision tree the FIA walks per Competition, and collapsing the
    # tree into an interval hides that the 8.5 is written in the regulations
    # while the applied value is in a document handed to Competitors and not to
    # the public. So the envelope is listed step by step, with the article that
    # authorises each step, and the applied value is stated as what it is:
    # not publicly confirmed.
    recharge = reg.limits.get("recharge_per_lap")
    if recharge is not None:
        rows.append({
            "label": "Recharge per lap · the event's value",
            "text": "not publicly confirmed", "article": "B7.2.1(b)",
            "basis": NOT_PUBLISHED, "known": False,
            "note": "The FIA hands the applied value to the Competitors four weeks before "
                    "each event. It is not public, so it is not invented here.",
        })

    envelope = [
        {"label": "Base", "text": f"{RECHARGE_DEFAULT_MJ:g} MJ", "article": "C5.2.10"},
        {"label": "Reducible at certain circuits",
         "text": f"{RECHARGE_CIRCUIT_REDUCED_MJ:g} MJ", "article": "C5.2.10(i)"},
    ]
    if reg.session_kind == "quali":
        envelope.append({
            "label": "In Qualifying and Sprint Qualifying, reducible to no less than",
            "text": f"{RECHARGE_QUALI_FLOOR_MJ:g} MJ", "article": "C5.2.10(ii)"})
    if reg.session_kind == "race":
        envelope.append({
            "label": "Extra with Overtake",
            "text": f"+{RECHARGE_OVERTAKE_BONUS_MJ:g} MJ", "article": "C5.2.10(iii)"})
    doc = DOCUMENTS["technical"]
    # The per-Competition override, stated as absent rather than left out. A UI
    # that shows nothing here cannot distinguish "no override configured" from
    # "this card forgot to ask".
    event_limit = {
        "applied": bool(reg.event_overrides),
        "limits": list(reg.event_overrides),
        "text": ("No verified event-specific limit for this event"
                 if not reg.event_overrides
                 else "Applied: " + ", ".join(reg.event_overrides)),
        "article": "B7.2.1(b)",
        "note": ("The per-Competition document is not public, so no event-specific "
                 "value is configured unless a verifiable source exists."),
    }
    return {
        "rows": rows,
        "rechargeEnvelope": envelope,
        "rechargeEnvelopeLabel": "The regulatory recharge-per-lap envelope",
        "eventLimit": event_limit,
        "session": reg.session,
        "sessionKind": reg.session_kind,
        "version": reg.version,
        "source": f"FIA · {doc['title'].split('—')[-1].strip()} · Issue {doc['issue']} · {doc['published']}",
        "notes": reg.notes,
    }
