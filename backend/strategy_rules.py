"""What a strategy is allowed to be, and how far the model may be asked to go.

Phase 1 fixed the data the pace model learns from and Phase 2 fixed what a stop
costs. Neither stopped the Strategy Lab from pricing a plan that could not
happen: a one-compound dry race, a 45-lap soft stint no tyre in the sample ever
ran, a compound whose degradation was never measured. The model answered all
three with a number, because nothing ever asked whether the question was valid.

This module is that question, in one place. It holds three things:

* the tyre rule, as the regulations actually write it — a requirement on the
  DRIVER, waived the moment intermediates or wets are fitted, and absent from
  sprints altogether;
* the support model: how far each compound's degradation slope has evidence
  behind it in THIS race, derived from the fitted data rather than from a
  universal maximum stint length that does not exist;
* ``validate_plan``, the single check a plan passes through before anything
  prices it, returning structured reasons instead of a silently repaired plan.

Two numbers here were measured rather than chosen, on the same 15 cached races
the earlier phases used (grouped cross-validation, whole stints held out):

* **the two-compound rule rejects no real race.** Of 253 cars the source
  classifies as having finished, 0 used fewer than two slick compounds without
  also using a wet tyre. All 23 one-compound cars in the cache retired — a car
  that stopped on lap 6 did not break the tyre rule, it broke. So the rule is
  conditioned on completing the distance, and on that condition it is free.

* **extrapolation costs about a quarter, then two thirds.** Held-out laps run
  on a tyre older than anything the fold trained on are worse, but far less
  than a naive comparison suggests: pooled, they look 1.73x worse, and most of
  that is simply that old-tyre laps are noisy anyway. Compared against laps in
  the last five of the supported range — same age region, so age cannot be the
  explanation — the penalty is 1.23x for the first five laps past support
  (113 laps) and 1.64x beyond that (42 laps). Those are the sigma multipliers
  below, the first rounded up to 1.25 rather than down.

  Past +10 laps the sample is 12 held-out laps in 15 races and the penalty is
  still climbing, so that is where pricing stops. It is not a claim that a
  +11 stint is impossible; it is a refusal to price one that has never been
  checked.

  Checked where it is applied, on held-out STINT totals rather than on laps:
  inside support the 2-sigma band already covers 94.6 % of them, which is what
  a calibrated band should do. Past support it covered 88.9 % (1-5 laps) and
  71.4 % (6-10) — under-covering exactly where the model was extrapolating.
  With the multipliers both reach 100 %, on 27 and 7 stints respectively.
"""

from __future__ import annotations

import math

# --------------------------------------------------------------------------- #
# Compounds
# --------------------------------------------------------------------------- #
# Every dry name the sample contains, including the 2018 five-compound naming.
# Anything unrecognised is classed None and treated as a compound the rules
# cannot reason about, which is safer than assuming it is a slick.
_SLICKS = frozenset({
    "SOFT", "MEDIUM", "HARD",
    "HYPERSOFT", "ULTRASOFT", "SUPERSOFT", "SUPERHARD",
    "C1", "C2", "C3", "C4", "C5", "C6",
})
_INTERMEDIATE = frozenset({"INTERMEDIATE", "INTER"})
_WET = frozenset({"WET", "FULL WET", "EXTREME WET"})

SLICK = "slick"
INTERMEDIATE = "intermediate"
WET = "wet"


STRATEGY_RULES = {
    # Art. 30.5 of the Sporting Regulations: at least two different dry
    # specifications, unless intermediates or wets were used.
    "min_slick_compounds": 2,
    # A race is treated as wet-declared when this share of the field fitted a
    # wet-weather tyre. In the cache the split is clean — a race is either 0 %
    # or at least 95 %, nothing in between — so the threshold is not doing
    # delicate work; it exists so a lone dry-tyre runner in a wet race is not
    # charged with a rule the race did not have.
    "wet_field_share": 0.5,
    # How far past a compound's supported tyre age a plan may still be priced,
    # and by how much its uncertainty grows when it is. Read as upper edges:
    # up to 5 laps past support the band is 1.25x, up to 10 it is 1.64x. See the
    # module docstring for where both come from.
    "extrapolation_limit_laps": 10,
    "extrapolation_sigma": ((5, 1.25), (10, 1.64)),
    # A stint is at least one lap. There is no upper bound here on purpose:
    # the support model supplies it, per compound and per race.
    "min_stint_laps": 1,
    "max_start_age": 60,
}


def compound_class(name) -> str | None:
    """slick / intermediate / wet, or ``None`` for a name the rules do not know."""
    text = str(name or "").strip().upper()
    if text in _SLICKS:
        return SLICK
    if text in _INTERMEDIATE:
        return INTERMEDIATE
    if text in _WET:
        return WET
    return None


def is_slick(name) -> bool:
    return compound_class(name) == SLICK


def is_wet_weather(name) -> bool:
    return compound_class(name) in (INTERMEDIATE, WET)


# --------------------------------------------------------------------------- #
# The tyre rule
# --------------------------------------------------------------------------- #
def tyre_rule(strategies, *, kind: str = "race") -> dict:
    """Whether the two-compound requirement applies to this session, and why.

    Takes the real strategies (each ``{"driver", "stints": [{"compound"}...]}``)
    because the only way to tell a wet race from a dry one in lap data is to
    look at what the field fitted.

    The requirement is on the driver and is waived by using a wet-weather tyre,
    so it is not decided here for a plan — only whether the session has it at
    all. ``validate_plan`` applies the waiver per plan.
    """
    drivers = list(strategies or [])
    wet_users = sum(
        1 for s in drivers
        if any(is_wet_weather(st.get("compound")) for st in s.get("stints", []))
    )
    share = (wet_users / len(drivers)) if drivers else 0.0

    if kind != "race":
        return {
            "applies": False,
            "minSlickCompounds": 0,
            "wetFieldShare": round(share, 3),
            "reason": "un sprint no tiene requisito de compuestos",
        }
    if drivers and share >= STRATEGY_RULES["wet_field_share"]:
        return {
            "applies": False,
            "minSlickCompounds": 0,
            "wetFieldShare": round(share, 3),
            "reason": f"carrera en mojado: {round(100 * share)} % del campo montó "
                      "intermedios o lluvia, así que el requisito de dos compuestos "
                      "de seco no es exigible con estos datos",
        }
    return {
        "applies": True,
        "minSlickCompounds": STRATEGY_RULES["min_slick_compounds"],
        "wetFieldShare": round(share, 3),
        "reason": "carrera en seco: hacen falta al menos dos compuestos de seco "
                  "distintos, salvo que se monten intermedios o lluvia",
    }


# --------------------------------------------------------------------------- #
# Support
# --------------------------------------------------------------------------- #
def support_model(data, fits: dict, excluded: dict | None = None) -> dict:
    """How far each compound's slope has evidence behind it, in THIS race.

    There is no universal maximum stint. A hard tyre reached age 55 in Hungary
    2025 and 18 in Silverstone 2024; a limit that covered both would be no limit
    at all in one race and wrong in the other. So the limit is the oldest tyre
    age the fitted data actually contains for that compound, per race.

    ``typicalAge`` is the 90th percentile of the same ages, reported so the UI
    can say where the evidence is dense rather than only where it ends: a
    compound whose sample reaches 55 but is 90 % below 32 is not equally
    supported across that range.

    The compound's own status comes from the pace model — ``measured`` there
    means the slope stands above its own noise, ``low_confidence`` means a
    fallback slope was used, ``unsupported`` means there is no slope at all —
    and is carried through unchanged rather than re-derived.

    Compounds the fit EXCLUDED are listed too, as ``unsupported``. They have to
    be: in Silverstone 2026 nearly the whole field finished on a soft that never
    reached the fit's minimum evidence, and a support model that simply omitted
    it would have made the validator say the compound was never run — which is
    both false and the wrong reason to decline.
    """
    out = {}
    ages_by_compound = {}
    if data is not None and not getattr(data, "empty", True):
        for compound, group in data.groupby("Compound"):
            ages_by_compound[str(compound)] = sorted(
                float(v) for v in group["tyreAge"].tolist() if v == v)

    limit = STRATEGY_RULES["extrapolation_limit_laps"]

    def entry(name, status, laps, stints):
        ages = ages_by_compound.get(str(name), [])
        max_age = max(ages) if ages else None
        return {
            "class": compound_class(name),
            "status": status,
            "laps": int(laps or len(ages)),
            "stints": int(stints or 0),
            "minSupportedAge": min(ages) if ages else None,
            "typicalAge": _percentile(ages, 90),
            "maxSupportedAge": max_age,
            "extrapolationLimit": (max_age + limit) if max_age is not None else None,
        }

    for name, fit in (fits or {}).items():
        status = {
            "measured": "supported",
            "low_confidence": "low_confidence",
            "unsupported": "unsupported",
            "insufficient": "unsupported",
        }.get(fit.get("status"), "unsupported")
        if fit.get("slope") is None:
            status = "unsupported"
        out[str(name)] = entry(name, status, fit.get("laps"), fit.get("stints"))

    for name, record in (excluded or {}).items():
        if str(name) in out:
            continue
        out[str(name)] = entry(name, "unsupported", record.get("laps"), record.get("stints"))
        out[str(name)]["excludedFromFit"] = True
    return out


def _percentile(values, p) -> float | None:
    """Linear-interpolated percentile of a sorted list, without numpy.

    Kept dependency-free so the frontend port is a transcription rather than a
    reimplementation: the two have to agree on the number, not only on the idea.
    """
    if not values:
        return None
    n = len(values)
    if n == 1:
        return float(values[0])
    pos = (p / 100.0) * (n - 1)
    low = math.floor(pos)
    high = math.ceil(pos)
    if low == high:
        return float(values[int(pos)])
    return float(values[low] + (values[high] - values[low]) * (pos - low))


def extrapolation_sigma_factor(overshoot: float) -> float:
    """How much wider a stint's uncertainty is when it runs past its evidence.

    A step function rather than a curve, because the sample supports two levels
    and not a shape: the per-lap ratios between +1 and +5 bounce between 1.06
    and 2.01 on 16 to 37 laps each, which is what noise looks like, while the
    pooled bands either side of +5 are 1.23x on 113 laps and 1.64x on 42. The
    first ships as 1.25 — rounded away from the model, not towards it.
    """
    if overshoot is None or overshoot <= 0:
        return 1.0
    bands = STRATEGY_RULES["extrapolation_sigma"]
    for edge, value in bands:
        if overshoot <= edge:
            return value
    return bands[-1][1]


# --------------------------------------------------------------------------- #
# The plan
# --------------------------------------------------------------------------- #
def observed_plan(stints) -> list:
    """A driver's real strategy in the shape ``validate_plan`` reads.

    Every stint keeps the tyre age it really started on, not just the first.
    The Lab used to assume that only stint one could inherit an age and that
    "a later stint is a fresh set by definition"; in the cache 97 of 572 later
    stints (17 %) began on a used set, up to age 13. Assuming they were new made
    those cars younger than they were for a sixth of all stints.
    """
    plan = []
    for i, stint in enumerate(sorted(stints or [], key=lambda s: s.get("startLap") or 0)):
        age = stint.get("startAge")
        plan.append({
            "compound": stint.get("compound"),
            "endLap": stint.get("endLap"),
            "startAge": float(age) if age is not None and age == age else 1.0,
            "fresh": stint.get("fresh"),
            "observed": True,
        })
    return plan


def _error(code, message, stint=None) -> dict:
    out = {"code": code, "message": message}
    if stint is not None:
        out["stint"] = stint
    return out


def validate_plan(plan, rules: dict) -> dict:
    """Is this plan something the model may be asked to price? With reasons.

    Everything a strategy has to satisfy is checked here and only here, in one
    pass, and the result is structured: a list of errors that make the plan
    invalid, a list of warnings that make it less trustworthy but still
    priceable, and the per-stint support detail the uncertainty band needs.

    Two different failures, kept apart, because the first draft of this ran them
    together and the backtest immediately showed why that is wrong: it rejected
    18 of 19 real Silverstone 2025 strategies as illegal when what was actually
    true is that they were perfectly legal and the model could not price them.

        errors    the plan could not have happened: it does not cover the
                  distance, it stops twice on one lap, it uses one dry compound
                  in a dry race. Any REAL strategy that lands here is a bug in
                  this module.
        blockers  the plan is legal but this race has no evidence to price it:
                  a compound whose degradation was never measured, a stint past
                  the furthest extrapolation that has ever been checked.

    ``valid`` reports the first, ``priceable`` the second, and nothing in the UI
    should present a blocker as a rule violation.

    Nothing is repaired. A plan that stops twice on the same lap comes back
    invalid with ``duplicate_stop``; it does not come back as a different plan
    that happens to be legal. The old editor silently rewrote later stints when
    an earlier one moved, and silently swapped a compound it could not price for
    the first one it could — so the plan on screen was not always the plan being
    priced.

    ``rules`` carries:

        raceLaps   the distance THIS plan has to cover. For a comparison against
                   a real strategy that is the reference driver's own last lap,
                   not the winner's: 90 of 253 classified finishers in the cache
                   were lapped, and holding their strategy to the winner's lap
                   count would reject every one of them.
        complete   whether that driver reached the flag. Off, the tyre rule is
                   not applied.
        compounds  the support model, per compound.
        tyreRule   what ``tyre_rule()`` returned for the session.
    """
    race_laps = int(rules.get("raceLaps") or 0)
    compounds = rules.get("compounds") or {}
    rule = rules.get("tyreRule") or {}
    limit = STRATEGY_RULES["extrapolation_limit_laps"]

    errors: list = []
    blockers: list = []
    warnings: list = []
    detail: list = []

    if not plan:
        return {
            "valid": False, "priceable": False, "status": "invalid",
            "errors": [_error("empty_plan", "Una estrategia necesita al menos una tanda.")],
            "blockers": [], "warnings": [], "stints": [], "stops": [],
            "sigmaFactors": [], "extrapolatedLaps": 0,
        }

    # ---- structure: laps, order, distance ---------------------------------
    start = 1
    stops = []
    for i, stint in enumerate(plan):
        end = stint.get("endLap")
        end = int(end) if end is not None and end == end else None
        laps = (end - start + 1) if end is not None else None
        if end is None:
            errors.append(_error("missing_end", f"La tanda {i + 1} no dice en qué vuelta acaba.", i))
        elif laps is not None and laps < STRATEGY_RULES["min_stint_laps"]:
            errors.append(_error(
                "non_positive_stint",
                f"La tanda {i + 1} acabaría en la vuelta {end}, antes de empezar "
                f"(la anterior llega a la {start - 1}).", i))
        if i < len(plan) - 1 and end is not None:
            stops.append(end)

        age = stint.get("startAge")
        age = float(age) if age is not None and age == age else 1.0
        if age < 1 or age > STRATEGY_RULES["max_start_age"]:
            errors.append(_error(
                "invalid_start_age",
                f"La tanda {i + 1} empezaría con una vida de neumático de {age:g} vueltas, "
                "que no es un juego posible.", i))
            age = max(1.0, min(age, float(STRATEGY_RULES["max_start_age"])))

        name = stint.get("compound")
        spec = compounds.get(str(name)) if name else None
        end_age = (age + laps - 1) if laps and laps > 0 else age
        max_supported = spec.get("maxSupportedAge") if spec else None
        overshoot = (end_age - max_supported) if max_supported is not None else None

        entry = {
            "index": i, "compound": name,
            "startLap": start, "endLap": end, "laps": laps,
            "startAge": age, "endAge": end_age,
            "maxSupportedAge": max_supported,
            "overshoot": round(overshoot, 1) if overshoot is not None else None,
            "status": "supported",
            "sigmaFactor": 1.0,
            "fresh": stint.get("fresh"),
        }

        # ---- compound: is it a thing this race can price? ------------------
        if not name:
            blockers.append(_error(
                "missing_compound",
                f"El timing no dice qué compuesto llevaba la tanda {i + 1}.", i))
            entry["status"] = "unsupported"
        elif spec is None:
            blockers.append(_error(
                "unknown_compound",
                f"No hay ninguna vuelta de {name} en esta carrera con la que estimar "
                "su ritmo.", i))
            entry["status"] = "unsupported"
        elif spec.get("status") == "unsupported":
            blockers.append(_error(
                "unsupported_compound",
                (f"{name} se rodó, pero no dejó vueltas limpias suficientes para "
                 "medir su degradación aquí"
                 if spec.get("excludedFromFit") else
                 f"No se midió degradación para {name} en esta carrera")
                + ": una tanda con este compuesto no se puede valorar sin inventar "
                  "el desgaste.", i))
            entry["status"] = "unsupported"
        elif spec.get("status") == "low_confidence":
            warnings.append(_error(
                "low_confidence_compound",
                f"La degradación de {name} no se pudo medir por sí sola en esta carrera; "
                "se usa una pendiente prestada de los compuestos que sí se midieron.", i))
            entry["status"] = "low_confidence"

        # ---- support: how far past its evidence does this stint run? -------
        if entry["status"] not in ("unsupported",) and overshoot is not None and overshoot > 0:
            if overshoot > limit:
                blockers.append(_error(
                    "beyond_support",
                    f"La tanda {i + 1} llegaría a {end_age:g} vueltas de vida con "
                    f"{name}, cuando el dato más viejo de esta carrera es {max_supported:g}. "
                    f"Más de {limit} vueltas por encima no se ha comprobado nunca: "
                    "el modelo no lo valora en vez de extrapolarlo.", i))
                entry["status"] = "unsupported"
            else:
                entry["status"] = "extrapolated"
                entry["sigmaFactor"] = extrapolation_sigma_factor(overshoot)
                warnings.append(_error(
                    "extrapolated",
                    f"La tanda {i + 1} pasa {overshoot:g} vueltas del neumático más viejo "
                    f"visto con {name} ({max_supported:g}). Se valora, pero con más "
                    "incertidumbre.", i))

        detail.append(entry)
        if end is not None:
            start = end + 1

    # ---- distance ---------------------------------------------------------
    last_end = detail[-1]["endLap"]
    if race_laps and last_end is not None:
        if last_end < race_laps:
            errors.append(_error(
                "distance_short",
                f"El plan acaba en la vuelta {last_end} y la carrera tiene {race_laps}."))
        elif last_end > race_laps:
            errors.append(_error(
                "distance_long",
                f"El plan llega a la vuelta {last_end} y la carrera tiene {race_laps}."))

    # ---- pit sequence -----------------------------------------------------
    if len(set(stops)) != len(stops):
        errors.append(_error("duplicate_stop", "Dos paradas caen en la misma vuelta."))
    if race_laps and any(lap >= race_laps for lap in stops):
        errors.append(_error(
            "stop_after_finish",
            "Una parada cae en la última vuelta o después: no queda carrera para aprovecharla."))

    # ---- the tyre rule ----------------------------------------------------
    # A car that did not reach the flag was never required to have used two
    # compounds YET, and in the cache that distinction is the whole rule: all 23
    # one-compound cars retired, and 0 of 253 classified finishers used a single
    # slick without also fitting a wet. Charging a retirement with a rule
    # violation would reject 23 real strategies for the crime of breaking down.
    complete = rules.get("complete", True)
    used = [s.get("compound") for s in plan if s.get("compound")]
    wet_used = any(is_wet_weather(c) for c in used)
    slicks = {str(c).upper() for c in used if is_slick(c)}
    unknown_class = [c for c in used if compound_class(c) is None]
    if rule.get("applies") and not complete:
        warnings.append(_error(
            "incomplete_race",
            "El coche no llegó al final, así que el requisito de dos compuestos "
            "todavía no le era exigible."))
    elif rule.get("applies") and not wet_used:
        need = int(rule.get("minSlickCompounds") or STRATEGY_RULES["min_slick_compounds"])
        if unknown_class:
            warnings.append(_error(
                "unclassified_compound",
                f"No se sabe si {', '.join(sorted(set(map(str, unknown_class))))} es un "
                "compuesto de seco, así que el requisito de dos compuestos no se comprueba."))
        elif len(slicks) < need:
            errors.append(_error(
                "tyre_rule",
                f"Un plan de carrera en seco tiene que usar al menos {need} compuestos de "
                f"seco distintos. Este usa {len(slicks) or 'uno'}"
                + (f" ({', '.join(sorted(slicks))})." if slicks else ".")))
    elif rule.get("applies") and wet_used and complete:
        warnings.append(_error(
            "tyre_rule_waived",
            "Montar intermedios o lluvia exime del requisito de dos compuestos de seco."))

    # ---- what the caller needs to widen the band --------------------------
    hypothetical = [s for s in plan if not s.get("observed")]
    if hypothetical and any(s.get("startAge", 1) == 1 for s in hypothetical):
        warnings.append(_error(
            "tyre_sets_unknown",
            "Una tanda inventada se supone con juego nuevo: los datos públicos no dicen "
            "qué juegos le quedaban al piloto."))

    # Worst thing true about the plan, in order of how much it matters. Illegal
    # beats unpriceable beats extrapolated beats borrowed-slope beats fine.
    if errors:
        status = "invalid"
    elif blockers:
        status = "unpriceable"
    elif any(d["status"] == "extrapolated" for d in detail):
        status = "extrapolated"
    elif any(d["status"] == "low_confidence" for d in detail):
        status = "low_confidence"
    else:
        status = "valid"

    return {
        "valid": not errors,
        "priceable": not blockers,
        "status": status,
        "errors": errors,
        "blockers": blockers,
        "warnings": warnings,
        "stints": detail,
        "stops": stops,
        "sigmaFactors": [d["sigmaFactor"] for d in detail],
        "extrapolatedLaps": int(sum(
            max(0.0, d["overshoot"]) for d in detail if d["overshoot"] is not None)),
    }


__all__ = [
    "STRATEGY_RULES", "SLICK", "INTERMEDIATE", "WET",
    "compound_class", "is_slick", "is_wet_weather",
    "tyre_rule", "support_model", "extrapolation_sigma_factor",
    "observed_plan", "validate_plan",
]
