"""Read a Garmin FIT file into a normalized pandas DataFrame."""

from __future__ import annotations

from pathlib import Path

import fitdecode
import pandas as pd

SEMICIRCLES_TO_DEGREES = 180.0 / (2**31)

RECORD_COLUMNS = [
    "timestamp",
    "lat",
    "lon",
    "altitude",
    "speed",
    "heart_rate",
    "cadence",
    "power",
    "distance",
]


def _semicircles_to_deg(value: object) -> float | None:
    if isinstance(value, (int, float)):
        return float(value) * SEMICIRCLES_TO_DEGREES
    return None


def _get_field(frame: fitdecode.FitDataMessage, *names: str) -> object | None:
    for name in names:
        if frame.has_field(name):
            val = frame.get_value(name)
            if val is not None:
                return val
    return None


def read_fit(path: Path) -> pd.DataFrame:
    """Parse FIT record messages into a normalized pandas DataFrame.

    Columns: timestamp, lat, lon, altitude, speed, heart_rate, cadence, power, distance.
    """
    rows: list[dict[str, object | None]] = []
    sports: dict[str, object] = {}
    with fitdecode.FitReader(path) as fit:
        for frame in fit:
            if isinstance(frame, fitdecode.FitDataMessage) and frame.name in (
                "session",
                "sport",
                "lap",
            ):
                sport = _get_field(frame, "sport")
                if sport is not None and frame.name not in sports:
                    sports[frame.name] = sport
            if not isinstance(frame, fitdecode.FitDataMessage) or frame.name != "record":
                continue
            rows.append(
                {
                    "timestamp": _get_field(frame, "timestamp"),
                    "lat": _semicircles_to_deg(_get_field(frame, "position_lat")),
                    "lon": _semicircles_to_deg(_get_field(frame, "position_long")),
                    "altitude": _get_field(frame, "enhanced_altitude", "altitude"),
                    "speed": _get_field(frame, "enhanced_speed", "speed"),
                    "heart_rate": _get_field(frame, "heart_rate"),
                    "cadence": _get_field(frame, "cadence"),
                    "power": _get_field(frame, "power"),
                    "distance": _get_field(frame, "distance"),
                }
            )
    df = pd.DataFrame(rows, columns=RECORD_COLUMNS)
    for name in ("session", "sport", "lap"):
        if name in sports:
            df.attrs["sport"] = sports[name]
            break
    return df
