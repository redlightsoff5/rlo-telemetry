/* ==========================================================================
   WHAT A STRATEGY IS ALLOWED TO BE
   --------------------------------------------------------------------------
   The client half of backend/strategy_rules.py, and deliberately nothing more
   than that: a transcription, not a second opinion. Every threshold, every
   rule and every status name comes from there, and the two are pinned to the
   same case file — backend/tests/fixtures/strategy_rules_cases.json — which
   both test suites run. A rule that changes in one and not the other fails on
   both sides rather than quietly disagreeing in production.

   It lives in the client because validation has to answer while the user is
   typing. What the client does NOT decide is what the rules ARE: the support
   model, the tyre rule and the extrapolation constants all arrive from the
   endpoint in `rules`, measured on this race.
   ========================================================================== */

const SLICKS = new Set([
  "SOFT", "MEDIUM", "HARD",
  "HYPERSOFT", "ULTRASOFT", "SUPERSOFT", "SUPERHARD",
  "C1", "C2", "C3", "C4", "C5", "C6",
]);
const INTERMEDIATES = new Set(["INTERMEDIATE", "INTER"]);
const WETS = new Set(["WET", "FULL WET", "EXTREME WET"]);

export const STRATEGY_RULES = {
  minSlickCompounds: 2,
  extrapolationLimitLaps: 10,
  extrapolationSigma: [[5, 1.25], [10, 1.64]],
  minStintLaps: 1,
  maxStartAge: 60,
};

export function compoundClass(name) {
  const text = String(name == null ? "" : name).trim().toUpperCase();
  if (SLICKS.has(text)) return "slick";
  if (INTERMEDIATES.has(text)) return "intermediate";
  if (WETS.has(text)) return "wet";
  return null;
}

export const isSlick = (name) => compoundClass(name) === "slick";
export const isWetWeather = (name) => {
  const cls = compoundClass(name);
  return cls === "intermediate" || cls === "wet";
};

/* How much wider a stint's band is when it runs past its evidence. Two levels,
   because two levels is what the measurement supports: 1.25x for the first
   five laps beyond support and 1.64x past that, both measured against laps in
   the last five of the supported range so tyre age cannot be the explanation. */
export function extrapolationSigmaFactor(overshoot, bands) {
  if (overshoot == null || !(overshoot > 0)) return 1;
  const ladder = bands && bands.length ? bands : STRATEGY_RULES.extrapolationSigma;
  for (const [edge, value] of ladder) if (overshoot <= edge) return value;
  return ladder[ladder.length - 1][1];
}

/* A driver's real strategy in the shape validatePlan reads. Every stint keeps
   the tyre age it really started on — 17 % of later stints in the sample began
   on a used set, so "a later stint is a fresh set" was wrong once every six. */
export function observedPlan(stints) {
  return [...(stints || [])]
    .sort((a, b) => (a.startLap || 0) - (b.startLap || 0))
    .map((s) => ({
      compound: s.compound,
      endLap: s.endLap,
      startAge: Number.isFinite(s.startAge) ? s.startAge : 1,
      fresh: s.fresh,
      observed: true,
    }));
}

const err = (code, message, stint) => (
  stint == null ? { code, message } : { code, message, stint });

const round1 = (v) => Math.round(v * 10) / 10;
const g = (v) => (Number.isInteger(v) ? String(v) : String(round1(v)));

/* Two failures, kept apart:

     errors    the plan could not have happened — it does not cover the
               distance, it stops twice on one lap, it uses one dry compound in
               a dry race. No real strategy may land here.
     blockers  the plan is legal but this race cannot price it — a compound
               whose degradation was never measured, a stint past the furthest
               extrapolation anyone has checked.

   Running them together is not a stylistic mistake: the first draft did, and
   it called 18 of 19 real Silverstone 2025 strategies illegal when they were
   simply unpriceable. Nothing repairs the plan. */
export function validatePlan(plan, rules) {
  const raceLaps = Number(rules && rules.raceLaps) || 0;
  const compounds = (rules && rules.compounds) || {};
  const rule = (rules && rules.tyreRule) || {};
  const extra = (rules && rules.extrapolation) || {};
  const limit = Number.isFinite(extra.limitLaps)
    ? extra.limitLaps : STRATEGY_RULES.extrapolationLimitLaps;
  const bands = extra.sigmaBands || STRATEGY_RULES.extrapolationSigma;

  const errors = [];
  const blockers = [];
  const warnings = [];
  const detail = [];

  if (!plan || !plan.length) {
    return {
      valid: false, priceable: false, status: "invalid",
      errors: [err("empty_plan", "Una estrategia necesita al menos una tanda.")],
      blockers: [], warnings: [], stints: [], stops: [],
      sigmaFactors: [], extrapolatedLaps: 0,
    };
  }

  let start = 1;
  const stops = [];
  plan.forEach((stint, i) => {
    const raw = stint.endLap;
    const end = Number.isFinite(raw) ? Math.trunc(raw) : null;
    const laps = end == null ? null : end - start + 1;
    if (end == null) {
      errors.push(err("missing_end", `La tanda ${i + 1} no dice en qué vuelta acaba.`, i));
    } else if (laps < STRATEGY_RULES.minStintLaps) {
      errors.push(err("non_positive_stint",
        `La tanda ${i + 1} acabaría en la vuelta ${end}, antes de empezar `
        + `(la anterior llega a la ${start - 1}).`, i));
    }
    if (i < plan.length - 1 && end != null) stops.push(end);

    let age = Number.isFinite(stint.startAge) ? stint.startAge : 1;
    if (age < 1 || age > STRATEGY_RULES.maxStartAge) {
      errors.push(err("invalid_start_age",
        `La tanda ${i + 1} empezaría con una vida de neumático de ${g(age)} vueltas, `
        + "que no es un juego posible.", i));
      age = Math.max(1, Math.min(age, STRATEGY_RULES.maxStartAge));
    }

    const name = stint.compound;
    const spec = name ? compounds[String(name)] : undefined;
    const endAge = laps && laps > 0 ? age + laps - 1 : age;
    const maxSupported = spec && spec.maxSupportedAge != null ? spec.maxSupportedAge : null;
    const overshoot = maxSupported == null ? null : endAge - maxSupported;

    const entry = {
      index: i, compound: name,
      startLap: start, endLap: end, laps,
      startAge: age, endAge,
      maxSupportedAge: maxSupported,
      overshoot: overshoot == null ? null : round1(overshoot),
      status: "supported",
      sigmaFactor: 1,
      fresh: stint.fresh,
    };

    if (!name) {
      blockers.push(err("missing_compound",
        `El timing no dice qué compuesto llevaba la tanda ${i + 1}.`, i));
      entry.status = "unsupported";
    } else if (!spec) {
      blockers.push(err("unknown_compound",
        `No hay ninguna vuelta de ${name} en esta carrera con la que estimar su ritmo.`, i));
      entry.status = "unsupported";
    } else if (spec.status === "unsupported") {
      blockers.push(err("unsupported_compound",
        (spec.excludedFromFit
          ? `${name} se rodó, pero no dejó vueltas limpias suficientes para medir su degradación aquí`
          : `No se midió degradación para ${name} en esta carrera`)
        + ": una tanda con este compuesto no se puede valorar sin inventar el desgaste.", i));
      entry.status = "unsupported";
    } else if (spec.status === "low_confidence") {
      warnings.push(err("low_confidence_compound",
        `La degradación de ${name} no se pudo medir por sí sola en esta carrera; `
        + "se usa una pendiente prestada de los compuestos que sí se midieron.", i));
      entry.status = "low_confidence";
    }

    if (entry.status !== "unsupported" && overshoot != null && overshoot > 0) {
      if (overshoot > limit) {
        blockers.push(err("beyond_support",
          `La tanda ${i + 1} llegaría a ${g(endAge)} vueltas de vida con ${name}, `
          + `cuando el dato más viejo de esta carrera es ${g(maxSupported)}. `
          + `Más de ${limit} vueltas por encima no se ha comprobado nunca: `
          + "el modelo no lo valora en vez de extrapolarlo.", i));
        entry.status = "unsupported";
      } else {
        entry.status = "extrapolated";
        entry.sigmaFactor = extrapolationSigmaFactor(overshoot, bands);
        warnings.push(err("extrapolated",
          `La tanda ${i + 1} pasa ${g(overshoot)} vueltas del neumático más viejo visto `
          + `con ${name} (${g(maxSupported)}). Se valora, pero con más incertidumbre.`, i));
      }
    }

    detail.push(entry);
    if (end != null) start = end + 1;
  });

  const lastEnd = detail[detail.length - 1].endLap;
  if (raceLaps && lastEnd != null) {
    if (lastEnd < raceLaps) {
      errors.push(err("distance_short",
        `El plan acaba en la vuelta ${lastEnd} y la carrera tiene ${raceLaps}.`));
    } else if (lastEnd > raceLaps) {
      errors.push(err("distance_long",
        `El plan llega a la vuelta ${lastEnd} y la carrera tiene ${raceLaps}.`));
    }
  }

  if (new Set(stops).size !== stops.length) {
    errors.push(err("duplicate_stop", "Dos paradas caen en la misma vuelta."));
  }
  if (raceLaps && stops.some((lap) => lap >= raceLaps)) {
    errors.push(err("stop_after_finish",
      "Una parada cae en la última vuelta o después: no queda carrera para aprovecharla."));
  }

  /* The tyre rule is on the DRIVER and is waived by fitting a wet-weather
     tyre. A car that did not reach the flag was not yet required to have used
     two compounds — in the cache all 23 one-compound cars retired and 0 of 253
     classified finishers ran a single slick without also fitting a wet. */
  const complete = rules && rules.complete !== undefined ? rules.complete : true;
  const used = plan.map((s) => s.compound).filter(Boolean);
  const wetUsed = used.some(isWetWeather);
  const slicks = new Set(used.filter(isSlick).map((c) => String(c).toUpperCase()));
  const unclassified = used.filter((c) => compoundClass(c) === null);
  if (rule.applies && !complete) {
    warnings.push(err("incomplete_race",
      "El coche no llegó al final, así que el requisito de dos compuestos "
      + "todavía no le era exigible."));
  } else if (rule.applies && !wetUsed) {
    const need = rule.minSlickCompounds || STRATEGY_RULES.minSlickCompounds;
    if (unclassified.length) {
      warnings.push(err("unclassified_compound",
        `No se sabe si ${[...new Set(unclassified.map(String))].sort().join(", ")} es un `
        + "compuesto de seco, así que el requisito de dos compuestos no se comprueba."));
    } else if (slicks.size < need) {
      errors.push(err("tyre_rule",
        `Un plan de carrera en seco tiene que usar al menos ${need} compuestos de seco `
        + `distintos. Este usa ${slicks.size || "uno"}`
        + (slicks.size ? ` (${[...slicks].sort().join(", ")}).` : ".")));
    }
  } else if (rule.applies && wetUsed && complete) {
    warnings.push(err("tyre_rule_waived",
      "Montar intermedios o lluvia exime del requisito de dos compuestos de seco."));
  }

  const hypothetical = plan.filter((s) => !s.observed);
  if (hypothetical.length && hypothetical.some((s) => (s.startAge == null ? 1 : s.startAge) === 1)) {
    warnings.push(err("tyre_sets_unknown",
      "Una tanda inventada se supone con juego nuevo: los datos públicos no dicen "
      + "qué juegos le quedaban al piloto."));
  }

  let status;
  if (errors.length) status = "invalid";
  else if (blockers.length) status = "unpriceable";
  else if (detail.some((d) => d.status === "extrapolated")) status = "extrapolated";
  else if (detail.some((d) => d.status === "low_confidence")) status = "low_confidence";
  else status = "valid";

  return {
    valid: !errors.length,
    priceable: !blockers.length,
    status,
    errors, blockers, warnings,
    stints: detail,
    stops,
    sigmaFactors: detail.map((d) => d.sigmaFactor),
    extrapolatedLaps: Math.trunc(detail.reduce(
      (a, d) => a + (d.overshoot != null && d.overshoot > 0 ? d.overshoot : 0), 0)),
  };
}
