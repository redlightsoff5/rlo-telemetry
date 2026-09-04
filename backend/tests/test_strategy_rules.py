"""The strategy rules: what a plan is allowed to be, and how far the model goes.

Two layers of test.

The first runs ``fixtures/strategy_rules_cases.json``, the case file the
frontend port runs as well. Those cases are the CONTRACT — codes, statuses and
numbers, never message text — so a rule that changes on one side and not the
other fails in a test rather than disagreeing in production.

The second is everything only the Python side can be asked: the tyre rule read
off a real field, the support model built from a real fitted frame, and the
regression the backtest caught — legality and priceability are different
questions, and running them together rejected 18 of 19 real Silverstone 2025
strategies as illegal when they were merely unpriceable.
"""

from __future__ import annotations

import json
from pathlib import Path

import pandas as pd
import pytest

from strategy_rules import (
    STRATEGY_RULES, compound_class, extrapolation_sigma_factor, is_slick,
    is_wet_weather, observed_plan, support_model, tyre_rule, validate_plan,
)

CASES = json.loads(
    (Path(__file__).parent / "fixtures" / "strategy_rules_cases.json")
    .read_text(encoding="utf8"))


def _rules_for(case):
    """Apply a case's patches to the shared base rules."""
    base = CASES["baseRules"]
    rules = {**base, **(case.get("rulesPatch") or {})}
    patch = case.get("compoundPatch")
    if patch:
        compounds = dict(base["compounds"])
        for name, override in patch.items():
            if override is None:
                compounds.pop(name, None)
            else:
                compounds[name] = {**compounds.get(name, {}), **override}
        rules["compounds"] = compounds
    return rules


def _codes(items):
    return [item["code"] for item in items]


@pytest.mark.parametrize("case", CASES["cases"], ids=lambda c: c["name"])
def test_the_shared_case_file(case):
    result = validate_plan(case["plan"], _rules_for(case))
    expect = case["expect"]

    assert result["valid"] is expect["valid"]
    assert result["priceable"] is expect["priceable"]
    assert result["status"] == expect["status"]
    assert _codes(result["errors"]) == expect["errors"]
    assert _codes(result["blockers"]) == expect["blockers"]
    assert _codes(result["warnings"]) == expect["warnings"]

    if "sigmaFactors" in expect:
        assert result["sigmaFactors"] == pytest.approx(expect["sigmaFactors"])
    if "stintStatus" in expect:
        assert [s["status"] for s in result["stints"]] == expect["stintStatus"]
    if "stintEndAge" in expect:
        assert [s["endAge"] for s in result["stints"]] == pytest.approx(expect["stintEndAge"])
    if "stintStartAge" in expect:
        assert [s["startAge"] for s in result["stints"]] == pytest.approx(expect["stintStartAge"])
    if "stops" in expect:
        assert result["stops"] == expect["stops"]
    if "extrapolatedLaps" in expect:
        assert result["extrapolatedLaps"] == expect["extrapolatedLaps"]


def test_every_case_carries_a_message_even_though_none_are_compared():
    """The case file pins codes, not copy — but a code with no message would be
    a reason the UI cannot show, which is the failure this module exists to fix."""
    for case in CASES["cases"]:
        result = validate_plan(case["plan"], _rules_for(case))
        for item in result["errors"] + result["blockers"] + result["warnings"]:
            assert item["message"].strip(), f"{case['name']}: {item['code']} has no message"


# --------------------------------------------------------------------------- #
# Compound classes
# --------------------------------------------------------------------------- #
def test_the_2018_five_compound_names_are_still_slicks():
    """The cache reaches back to hypersofts. A class table that only knew
    SOFT/MEDIUM/HARD would have made every 2018 race unclassifiable, and an
    unclassified compound switches the tyre rule off."""
    for name in ("HYPERSOFT", "ULTRASOFT", "SUPERSOFT", "SOFT", "MEDIUM", "HARD"):
        assert is_slick(name), name
        assert compound_class(name) == "slick"


def test_wet_weather_compounds_are_not_slicks():
    for name in ("INTERMEDIATE", "WET"):
        assert is_wet_weather(name)
        assert not is_slick(name)


def test_an_unknown_compound_is_classed_as_unknown_not_as_a_slick():
    assert compound_class("UNKNOWN") is None
    assert compound_class(None) is None
    assert not is_slick("UNKNOWN")


def test_compound_names_are_matched_case_insensitively():
    assert is_slick("soft")
    assert is_wet_weather(" Intermediate ")


# --------------------------------------------------------------------------- #
# The tyre rule
# --------------------------------------------------------------------------- #
def _field(compound_lists):
    return [{"driver": f"D{i}", "stints": [{"compound": c} for c in comps]}
            for i, comps in enumerate(compound_lists)]


def test_a_dry_race_carries_the_two_compound_rule():
    rule = tyre_rule(_field([["SOFT", "MEDIUM"]] * 20))
    assert rule["applies"] is True
    assert rule["minSlickCompounds"] == 2
    assert rule["wetFieldShare"] == 0.0


def test_a_race_the_field_ran_on_inters_does_not():
    """Silverstone 2024: 19 of 19 cars fitted a wet-weather tyre. Applying a dry
    rule to that race would be applying a rule the race did not have."""
    rule = tyre_rule(_field([["INTERMEDIATE", "SOFT"]] * 19))
    assert rule["applies"] is False
    assert rule["wetFieldShare"] == 1.0


def test_one_dry_runner_in_a_wet_race_does_not_bring_the_rule_back():
    """Silverstone 2025: 18 of 19 fitted wets and the 19th retired on lap 4.
    The rule is decided by the race, not by that one car."""
    field = _field([["INTERMEDIATE", "MEDIUM"]] * 18 + [["MEDIUM"]])
    rule = tyre_rule(field)
    assert rule["applies"] is False
    assert rule["wetFieldShare"] > 0.9


def test_a_sprint_has_no_compound_requirement():
    rule = tyre_rule(_field([["SOFT", "MEDIUM"]] * 20), kind="sprint")
    assert rule["applies"] is False
    assert "sprint" in rule["reason"]


def test_an_empty_field_does_not_invent_a_wet_race():
    rule = tyre_rule([])
    assert rule["applies"] is True
    assert rule["wetFieldShare"] == 0.0


# --------------------------------------------------------------------------- #
# Support
# --------------------------------------------------------------------------- #
def _frame(rows):
    return pd.DataFrame(rows, columns=["Compound", "tyreAge"])


def test_support_reaches_exactly_as_far_as_the_data_does():
    """There is no universal maximum stint: a hard tyre reached age 55 in
    Hungary 2025 and 18 in Silverstone 2024."""
    data = _frame([("HARD", a) for a in range(1, 56)])
    support = support_model(data, {"HARD": {"status": "measured", "slope": 0.05,
                                            "laps": 55, "stints": 4}})
    assert support["HARD"]["maxSupportedAge"] == 55
    assert support["HARD"]["extrapolationLimit"] == 55 + STRATEGY_RULES["extrapolation_limit_laps"]
    assert support["HARD"]["status"] == "supported"


def test_typical_age_says_where_the_evidence_is_dense():
    """A compound whose sample reaches 55 but is 90 % below 32 is not equally
    supported across that range, and the UI has to be able to say so."""
    data = _frame([("HARD", a) for a in list(range(1, 30)) + [50, 55]])
    support = support_model(data, {"HARD": {"status": "measured", "slope": 0.05,
                                            "laps": 31, "stints": 4}})
    assert support["HARD"]["typicalAge"] < support["HARD"]["maxSupportedAge"]


def test_a_compound_with_no_slope_is_unsupported_whatever_its_status_said():
    data = _frame([("SOFT", 5)])
    support = support_model(data, {"SOFT": {"status": "measured", "slope": None,
                                            "laps": 1, "stints": 1}})
    assert support["SOFT"]["status"] == "unsupported"


def test_a_borrowed_slope_is_low_confidence_not_supported():
    data = _frame([("SOFT", a) for a in range(1, 20)])
    support = support_model(data, {"SOFT": {"status": "low_confidence", "slope": 0.04,
                                            "laps": 19, "stints": 3}})
    assert support["SOFT"]["status"] == "low_confidence"


def test_compounds_the_fit_excluded_are_still_listed():
    """Silverstone 2026: nearly the whole field finished on a soft that never
    reached the fit's minimum evidence. Omitting it made the validator say the
    compound was never run, which is false and the wrong reason to decline."""
    data = _frame([("MEDIUM", a) for a in range(1, 30)] + [("SOFT", 1), ("SOFT", 2)])
    support = support_model(
        data,
        {"MEDIUM": {"status": "measured", "slope": 0.05, "laps": 29, "stints": 5}},
        {"SOFT": {"laps": 2, "stints": 1, "status": "insufficient"}})
    assert support["SOFT"]["status"] == "unsupported"
    assert support["SOFT"]["excludedFromFit"] is True
    assert support["SOFT"]["maxSupportedAge"] == 2


def test_a_fitted_compound_wins_over_an_excluded_record_of_the_same_name():
    data = _frame([("SOFT", a) for a in range(1, 20)])
    support = support_model(
        data,
        {"SOFT": {"status": "measured", "slope": 0.05, "laps": 19, "stints": 3}},
        {"SOFT": {"laps": 2, "stints": 1, "status": "insufficient"}})
    assert support["SOFT"]["status"] == "supported"
    assert "excludedFromFit" not in support["SOFT"]


def test_support_survives_an_empty_frame():
    assert support_model(pd.DataFrame(), {}) == {}


# --------------------------------------------------------------------------- #
# The extrapolation ladder
# --------------------------------------------------------------------------- #
def test_inside_support_the_band_is_not_widened_at_all():
    assert extrapolation_sigma_factor(0) == 1.0
    assert extrapolation_sigma_factor(-4) == 1.0
    assert extrapolation_sigma_factor(None) == 1.0


def test_the_ladder_is_the_two_levels_that_were_measured():
    """1.25x for the first five laps past support and 1.64x beyond, both
    measured against laps in the last five of the supported range so that tyre
    age cannot be the explanation. A first draft wrote the bands as lower edges
    and every real overshoot — p50 of 1 lap — silently got a factor of 1.0."""
    assert extrapolation_sigma_factor(1) == 1.25
    assert extrapolation_sigma_factor(5) == 1.25
    assert extrapolation_sigma_factor(6) == 1.64
    assert extrapolation_sigma_factor(10) == 1.64


def test_the_ladder_never_falls_back_as_the_overshoot_grows():
    previous = 0.0
    for overshoot in range(0, 12):
        factor = extrapolation_sigma_factor(overshoot)
        assert factor >= previous
        previous = factor


# --------------------------------------------------------------------------- #
# Observed plans
# --------------------------------------------------------------------------- #
def test_every_stint_keeps_the_age_it_really_started_on():
    """97 of 572 later stints in the cache (17 %) began on a used set, up to age
    13. The Lab assumed a later stint was a fresh set by definition, so a sixth
    of all stints were modelled younger than they were."""
    plan = observed_plan([
        {"compound": "SOFT", "startLap": 1, "endLap": 20, "startAge": 4},
        {"compound": "MEDIUM", "startLap": 21, "endLap": 52, "startAge": 7},
    ])
    assert [s["startAge"] for s in plan] == [4.0, 7.0]
    assert all(s["observed"] for s in plan)


def test_a_missing_age_becomes_a_new_set_rather_than_a_hole():
    plan = observed_plan([{"compound": "SOFT", "startLap": 1, "endLap": 20,
                           "startAge": None}])
    assert plan[0]["startAge"] == 1.0


def test_stints_are_ordered_by_when_they_ran():
    plan = observed_plan([
        {"compound": "MEDIUM", "startLap": 21, "endLap": 52, "startAge": 1},
        {"compound": "SOFT", "startLap": 1, "endLap": 20, "startAge": 1},
    ])
    assert [s["compound"] for s in plan] == ["SOFT", "MEDIUM"]


# --------------------------------------------------------------------------- #
# Legality and priceability are different questions
# --------------------------------------------------------------------------- #
def _rules(**over):
    return {**CASES["baseRules"], **over}


def test_an_unpriceable_plan_is_not_reported_as_an_illegal_one():
    """The regression the backtest caught. A Silverstone 2025 strategy of
    inters then mediums is a perfectly legal race; what is missing is any
    measured degradation to price it with."""
    result = validate_plan([
        {"compound": "INTERMEDIATE", "endLap": 26, "startAge": 1, "observed": True},
        {"compound": "MEDIUM", "endLap": 52, "startAge": 1, "observed": True},
    ], _rules())
    assert result["valid"] is True
    assert result["priceable"] is False
    assert result["errors"] == []
    assert [b["code"] for b in result["blockers"]] == ["unsupported_compound"]


def test_an_illegal_plan_is_illegal_even_when_every_compound_is_priceable():
    result = validate_plan([
        {"compound": "MEDIUM", "endLap": 26, "startAge": 1, "observed": True},
        {"compound": "MEDIUM", "endLap": 52, "startAge": 1, "observed": True},
    ], _rules())
    assert result["valid"] is False
    assert result["priceable"] is True


def test_nothing_is_repaired_on_the_way_through():
    """A plan that comes back from the validator is the plan that went in. The
    old editor rewrote later stints when an earlier one moved, so what was
    priced was not always what was on screen."""
    plan = [
        {"compound": "SOFT", "endLap": 40, "startAge": 1, "observed": True},
        {"compound": "MEDIUM", "endLap": 20, "startAge": 1, "observed": True},
    ]
    before = json.dumps(plan, sort_keys=True)
    validate_plan(plan, _rules())
    assert json.dumps(plan, sort_keys=True) == before


def test_the_reported_stints_carry_the_laps_the_plan_actually_implies():
    result = validate_plan([
        {"compound": "SOFT", "endLap": 20, "startAge": 3, "observed": True},
        {"compound": "MEDIUM", "endLap": 52, "startAge": 1, "observed": True},
    ], _rules())
    first, second = result["stints"]
    assert (first["startLap"], first["endLap"], first["laps"]) == (1, 20, 20)
    assert first["endAge"] == 22
    assert (second["startLap"], second["endLap"], second["laps"]) == (21, 52, 32)


def test_a_lapped_car_is_measured_against_its_own_distance():
    """90 of 253 classified finishers in the cache were lapped. Holding their
    real strategy to the winner's lap count would call every one invalid."""
    plan = [
        {"compound": "SOFT", "endLap": 20, "startAge": 1, "observed": True},
        {"compound": "MEDIUM", "endLap": 50, "startAge": 1, "observed": True},
    ]
    assert validate_plan(plan, _rules(raceLaps=50))["valid"] is True
    assert validate_plan(plan, _rules(raceLaps=52))["valid"] is False


def test_uncertainty_widens_only_where_the_stint_left_its_evidence():
    result = validate_plan([
        {"compound": "SOFT", "endLap": 30, "startAge": 1, "observed": True},
        {"compound": "MEDIUM", "endLap": 52, "startAge": 1, "observed": True},
    ], _rules())
    assert result["sigmaFactors"] == [1.64, 1.0]


def test_a_plan_with_no_rules_at_all_still_returns_a_structure():
    """The endpoint can fail to publish a support model; the client must not
    then decide that every plan is fine because nothing said otherwise."""
    result = validate_plan([{"compound": "SOFT", "endLap": 20}], {})
    assert result["priceable"] is False
    assert [b["code"] for b in result["blockers"]] == ["unknown_compound"]
