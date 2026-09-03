"""How a driver's race ended — one definition, used everywhere.

Season, head-to-head, driver ranking and Race Trace each used to decide this for
themselves, and the Season pipeline decided it wrong: it asked

    finished = status == "Finished" or status.startswith("+")

which is right for a source that writes "+1 Lap" and wrong for this one, which
writes a bare "Lapped". Roughly half a typical field is classified Lapped, so
half the field was being reported as retired. Fernando Alonso's 2026 season
showed eleven DNFs; four were real and seven were classified finishes, one of
them a ninth place that scored points.

Two fields describe the outcome and NEITHER is sufficient alone:

* ``positionText`` is the source's own coded outcome — a number when the car was
  classified, otherwise R (retired), W (withdrawn), D/E (disqualified or
  excluded), F (failed to qualify), N (not classified). It is authoritative when
  present.
* ``status`` is free text — "Finished", "Lapped", "Accident", "Collision
  damage", "Brakes". Open-ended, so it can only ever be matched, never
  enumerated.

They disagree in practice: a car can carry ``positionText='R'`` with
``status='Lapped'``, which is a retirement the status text alone would call a
finish. So positionText decides when it is there, and the text is the fallback.

An unrecognised value resolves to a classified finish rather than a retirement.
That direction is deliberate: inventing a DNF corrupts points, finishing
averages and reliability metrics, while missing one merely fails to flag it.
"""

from __future__ import annotations

import math

CLASSIFIED = "classified"
RETIRED = "retired"
DNS = "dns"
DSQ = "dsq"

# Free-text statuses, lowercased. Everything the source can say about a car that
# was still running at the flag; anything else is a race that ended early.
_CLASSIFIED_TEXT = frozenset({"finished", "lapped", "classified", "+"})
_DNS_TEXT = frozenset({
    "did not start", "did not qualify", "did not prequalify",
    "dns", "withdrew", "withdrawn", "not classified - did not start",
})
_DSQ_TEXT = frozenset({"disqualified", "dsq", "excluded", "disqualification"})

# positionText codes. A digit means the car was classified in that position.
_CODE = {
    "R": RETIRED,      # retired
    "N": RETIRED,      # not classified
    "W": DNS,          # withdrew
    "F": DNS,          # failed to qualify
    "D": DSQ,          # disqualified
    "E": DSQ,          # excluded
}

_LABEL = {CLASSIFIED: None, RETIRED: "DNF", DNS: "DNS", DSQ: "DSQ"}


def _text(value) -> str:
    if value is None:
        return ""
    if isinstance(value, float) and math.isnan(value):
        return ""
    return str(value).strip()


def laps_down(status) -> int | None:
    """Laps down read off a "+N Lap(s)" status, or ``None``.

    Only the status text states this outright, so it is preferred over anything
    inferred from lap counts. Sources that write a bare "Lapped" say the car was
    lapped without saying how often, and that returns ``None`` rather than 1.
    """
    text = _text(status)
    if not text.startswith("+"):
        return None
    head = text[1:].strip().split(" ")[0]
    try:
        return int(head)
    except ValueError:
        return None


def classify(status=None, position_text=None) -> str:
    """One of CLASSIFIED / RETIRED / DNS / DSQ.

    ``position_text`` wins when it is present and recognised; the free-text
    ``status`` decides otherwise.
    """
    code = _text(position_text).upper()
    if code:
        if code.isdigit():
            return CLASSIFIED
        if code in _CODE:
            return _CODE[code]

    text = _text(status).lower()
    if not text:
        return CLASSIFIED
    if text in _DNS_TEXT:
        return DNS
    if text in _DSQ_TEXT:
        return DSQ
    if text in _CLASSIFIED_TEXT or text.startswith("+"):
        return CLASSIFIED
    return RETIRED


def is_classified(status=None, position_text=None) -> bool:
    """Was the car running at the flag? Lapped and +N Laps both count."""
    return classify(status, position_text) == CLASSIFIED


def is_retired(status=None, position_text=None) -> bool:
    """Did the race end early? DNS and DSQ are NOT retirements — a car that
    never started did not break down, and one excluded afterwards finished."""
    return classify(status, position_text) == RETIRED


def result_label(status=None, position_text=None, position=None) -> str | None:
    """What to print in a results cell: ``None`` when the position speaks for
    itself, otherwise DNF / DNS / DSQ."""
    outcome = classify(status, position_text)
    return _LABEL[outcome]


__all__ = [
    "CLASSIFIED", "RETIRED", "DNS", "DSQ",
    "classify", "is_classified", "is_retired", "laps_down", "result_label",
]
