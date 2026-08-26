"""Synthetic telemetry fixtures with known, deterministic answers."""

from __future__ import annotations

import numpy as np
import pandas as pd


def telemetry_lap(
    lap_seconds: float,
    *,
    lap_distance: float = 5000.0,
    samples: int = 81,
    missing: tuple[str, ...] = (),
) -> pd.DataFrame:
    """A complete lap whose elapsed time and distance are independently set."""
    fraction = np.linspace(0.0, 1.0, samples)
    angle = fraction * 2.0 * np.pi
    speed = 215.0 + 65.0 * np.sin(angle) + 18.0 * np.sin(angle * 3.0)
    throttle = np.where(np.sin(angle * 3.0) > -0.2, 100.0, 20.0)
    brake = (np.sin(angle * 3.0) < -0.75).astype(float)
    gear = np.clip(np.rint((speed - 75.0) / 30.0), 1, 8)

    data = {
        "Time": pd.to_timedelta(fraction * lap_seconds, unit="s"),
        "Distance": fraction * lap_distance,
        "Speed": speed,
        "Throttle": throttle,
        "Brake": brake,
        "nGear": gear,
        "RPM": 8500.0 + speed * 18.0,
        "DRS": np.where((fraction > 0.15) & (fraction < 0.35), 12.0, 0.0),
        "X": np.cos(angle) * 1000.0,
        "Y": np.sin(angle) * 700.0,
    }
    for channel in missing:
        data.pop(channel, None)
    return pd.DataFrame(data)


def lap_row(driver: str, lap_number: int, lap_seconds: float) -> pd.Series:
    return pd.Series({
        "Driver": driver,
        "Team": f"{driver} Team",
        "LapNumber": lap_number,
        "LapTime": pd.Timedelta(seconds=lap_seconds),
        "Sector1Time": pd.Timedelta(seconds=lap_seconds * 0.32),
        "Sector2Time": pd.Timedelta(seconds=lap_seconds * 0.34),
        "Sector3Time": pd.Timedelta(seconds=lap_seconds * 0.34),
        "Compound": "SOFT",
        "TyreLife": 2.0,
    })


class FakeSession:
    date = None
    name = "Qualifying"

    def __init__(self):
        self.laps = pd.DataFrame()
        self.event = {
            "EventName": "Dutch Grand Prix",
            "Location": "Zandvoort",
            "Country": "Netherlands",
        }
