"""Regression guard for the session cache.

The 2026 Dutch GP Sprint was unreachable on the deployed app for hours after it
finished, while the same code on a fresh process loaded it fine. The cause was
not FastF1 and not the disk cache: `load_session` recorded the flags it had been
ASKED for as the flags it had ACHIEVED. A session loaded while its laps were not
published yet got cached as "laps: True", and every later request was handed the
same object, which raised the moment anything touched `session.laps`.

The only escape was a request that happened to need strictly more data, because
that took the "load the union" branch. Nothing else recovered — not time, not
retries — until the process restarted.

These tests use a fake Session so they run in a second and never touch the
network. They assert the two properties that keep it fixed:

  * what is cached is what actually loaded;
  * a session that may still be gaining data is re-checked by itself.

    .venv\\Scripts\\python backend\\validate_cache.py
"""

from __future__ import annotations

import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

import pandas as pd

import core

CHECKS = 0
FAILURES: list[str] = []


def check(label: str, ok: bool, detail: str = "") -> None:
    global CHECKS
    CHECKS += 1
    print(f"  {'ok  ' if ok else 'FAIL'}  {label}  {detail}")
    if not ok:
        FAILURES.append(label)


class NotLoaded(Exception):
    """Stands in for fastf1's DataNotLoadedError."""


class FakeSession:
    """A session whose data appears only once F1 has published it.

    `load()` never raises — which is the whole problem: FastF1 logs a warning and
    returns, and the accessor is what blows up later.
    """

    published = False          # class-level: flips when "F1 publishes the data"

    def __init__(self, date):
        self.date = date
        self.name = "Sprint"
        self.loads = 0
        self._has_laps = False
        self._has_tel = False

    def load(self, laps=False, telemetry=False, weather=False, messages=False):
        self.loads += 1
        if FakeSession.published:
            self._has_laps = bool(laps or telemetry)
            self._has_tel = bool(telemetry)

    @property
    def laps(self):
        if not self._has_laps:
            raise NotLoaded("The data you are trying to access has not been loaded yet.")
        return pd.DataFrame({"LapNumber": [1, 2, 3]})

    @property
    def car_data(self):
        if not self._has_tel:
            raise NotLoaded("not loaded")
        return {"1": pd.DataFrame({"Speed": [200]})}

    @property
    def weather_data(self):
        return None

    @property
    def race_control_messages(self):
        return None


def reset(date):
    core._SESSION_CACHE.clear()
    made = []

    def factory(year, rnd, code):
        s = FakeSession(date)
        made.append(s)
        return s

    core.fastf1.get_session = factory
    return made


def main() -> int:
    original = core.fastf1.get_session
    recent = pd.Timestamp.now() - pd.Timedelta(hours=2)     # just ran
    old = pd.Timestamp.now() - pd.Timedelta(days=30)        # history

    try:
        # ---- 1. A session whose laps are not published yet ------------------
        print("\n-- a session that has not published its laps --------------------")
        FakeSession.published = False
        made = reset(recent)
        s1 = core.load_session(2026, 12, "S", laps=True)
        entry = core._SESSION_CACHE[core._cache_key(2026, 12, "S")]
        check("laps that did not arrive are cached as absent",
              entry["loaded"]["laps"] is False, f"cached {entry['loaded']}")
        check("a recent session is marked provisional", entry["provisional"] is True)

        # The next request must NOT be handed the broken object back.
        core.load_session(2026, 12, "S", laps=True)
        check("a second request re-loads instead of serving the broken session",
              made[0].loads >= 2 or len(made) > 1,
              f"loads={[m.loads for m in made]}")

        # ---- 2. F1 publishes; the app recovers on its own -------------------
        print("\n-- the data appears, with no restart ----------------------------")
        FakeSession.published = True
        core.load_session(2026, 12, "S", laps=True)
        entry = core._SESSION_CACHE[core._cache_key(2026, 12, "S")]
        check("laps are now cached as present", entry["loaded"]["laps"] is True)
        check("the session hands over real laps",
              len(core.load_session(2026, 12, "S", laps=True).laps) == 3)

        # ---- 3. A provisional session is re-checked after its lease ---------
        print("\n-- a provisional session gets a short lease ---------------------")
        made = reset(recent)
        FakeSession.published = True
        core.load_session(2026, 12, "S", laps=True)
        before = len(made)
        core.load_session(2026, 12, "S", laps=True)
        check("inside the lease it is served from cache", len(made) == before,
              f"{len(made)} sessions built")
        entry = core._SESSION_CACHE[core._cache_key(2026, 12, "S")]
        entry["ts"] = time.time() - core._PROVISIONAL_TTL - 1
        core.load_session(2026, 12, "S", laps=True)
        check("once the lease expires it goes back to FastF1", len(made) > before,
              f"{len(made)} sessions built")

        # ---- 4. A finished session keeps the long cache ---------------------
        print("\n-- a historical session is cached properly ----------------------")
        made = reset(old)
        FakeSession.published = True
        core.load_session(2025, 14, "R", laps=True)
        entry = core._SESSION_CACHE[core._cache_key(2025, 14, "R")]
        check("an old session is not provisional", entry["provisional"] is False)
        before = len(made)
        for _ in range(5):
            core.load_session(2025, 14, "R", laps=True)
        check("and is served from cache every time", len(made) == before,
              f"{len(made)} sessions built")

        # ---- 5. Asking for more still upgrades in place ---------------------
        print("\n-- asking for more data than is cached --------------------------")
        made = reset(old)
        FakeSession.published = True
        core.load_session(2025, 14, "R", laps=True)
        core.load_session(2025, 14, "R", laps=True, telemetry=True)
        entry = core._SESSION_CACHE[core._cache_key(2025, 14, "R")]
        check("telemetry is recorded once it is really there",
              entry["loaded"]["telemetry"] is True, f"cached {entry['loaded']}")
        check("the upgrade re-used the same session object", len(made) == 1,
              f"{len(made)} sessions built")
    finally:
        core.fastf1.get_session = original
        core._SESSION_CACHE.clear()

    print("\n" + "=" * 60)
    print(f"{CHECKS} checks run")
    if FAILURES:
        print(f"{len(FAILURES)} FAILED: {FAILURES}")
        return 1
    print("A half-published session can no longer poison the cache.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
