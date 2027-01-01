"""Write a repaired activity back to a valid Garmin FIT file."""

from __future__ import annotations

import math
from pathlib import Path

import numpy as np
from fit_tool.fit_file import FitFile
from fit_tool.profile.messages.lap_message import LapMessage
from fit_tool.profile.messages.record_message import RecordMessage
from fit_tool.profile.messages.session_message import SessionMessage

from retraceit.analysis.altitude import compute_elevation_gain, compute_elevation_loss


def _valid_float(value: object) -> float | None:
    if value is None or isinstance(value, bool):
        return None
    f = float(value)
    return f if math.isfinite(f) else None


def _has_populated_field(message, field_name: str) -> bool:
    field = message.get_field_by_name(field_name) if hasattr(message, "get_field_by_name") else None
    if field is None:
        return False
    return bool(field.has_value())


def _update_laps(fit_file: FitFile, records) -> None:
    """Recompute each lap's totals from the records belonging to that lap."""
    laps: list[LapMessage] = []
    points: list[tuple[int | None, float | None, float | None, float | None]] = []
    ordered_groups: list[list[int]] = []
    current: list[int] = []

    for record in fit_file.records:
        message = record.message
        if isinstance(message, RecordMessage) and len(points) < len(records):
            altitude = message.enhanced_altitude
            if altitude is None:
                altitude = message.altitude
            speed = message.enhanced_speed
            if speed is None:
                speed = message.speed
            current.append(len(points))
            points.append((message.timestamp, altitude, speed, message.distance))
        elif isinstance(message, LapMessage):
            laps.append(message)
            ordered_groups.append(current)
            current = []

    if not laps:
        return

    groups = ordered_groups
    if all(lap.start_time is not None and lap.timestamp is not None for lap in laps) and all(
        point[0] is not None for point in points
    ):
        timed_groups: list[list[int]] = [[] for _ in laps]
        for i, point in enumerate(points):
            t = point[0]
            chosen = None
            for j, lap in enumerate(laps):
                if lap.start_time <= t <= lap.timestamp:
                    chosen = j
                    # A shared boundary timestamp belongs to the following lap.
            if chosen is not None:
                timed_groups[chosen].append(i)
        if any(timed_groups):
            groups = timed_groups

    for lap, indices in zip(laps, groups, strict=True):
        if not indices:
            continue
        first, last = indices[0], indices[-1]
        baseline = first - 1 if first > 0 else first
        end_distance = _valid_float(points[last][3])
        start_distance = _valid_float(points[baseline][3])
        if end_distance is not None and start_distance is not None:
            lap.total_distance = max(0.0, end_distance - start_distance)

        altitudes = [
            a
            for i in range(baseline, last + 1)
            if (a := _valid_float(points[i][1])) is not None
        ]
        if len(altitudes) >= 2:
            alt_arr = np.asarray(altitudes, dtype=float)
            lap.total_ascent = round(compute_elevation_gain(alt_arr))
            lap.total_descent = round(compute_elevation_loss(alt_arr))

        speeds = [s for i in indices if (s := _valid_float(points[i][2])) is not None]
        if speeds:
            avg = sum(speeds) / len(speeds)
            maximum = max(speeds)
            for name, value in (
                ("enhanced_avg_speed", avg),
                ("avg_speed", avg),
                ("enhanced_max_speed", maximum),
                ("max_speed", maximum),
            ):
                if _has_populated_field(lap, name):
                    setattr(lap, name, value)


def write_fit(records, source_path: Path, output_path: Path) -> Path:
    """Write repaired record values and recomputed session totals into a copy of `source_path`.

    Preserves all non-updated fields and messages (heart rate, cadence, power,
    running dynamics, laps, device info). Never overwrites `source_path`.
    """
    if source_path.resolve() == output_path.resolve():
        raise ValueError("Le fichier FIT original ne doit jamais être écrasé.")

    fit_file = FitFile.from_file(str(source_path))
    record_idx = 0
    has_df = hasattr(records, "iloc")

    alts_written: list[float] = []
    speeds_written: list[float] = []
    last_distance: float | None = None

    for record in fit_file.records:
        message = record.message
        if isinstance(message, RecordMessage) and has_df and record_idx < len(records):
            row = records.iloc[record_idx]
            if (lat := _valid_float(row.get("lat"))) is not None and -90.0 <= lat <= 90.0:
                message.position_lat = lat
            if (lon := _valid_float(row.get("lon"))) is not None and -180.0 <= lon <= 180.0:
                message.position_long = lon
            if (altitude := _valid_float(row.get("altitude"))) is not None:
                clamped_alt = max(-500.0, min(9000.0, altitude))
                if _has_populated_field(message, "enhanced_altitude") or not _has_populated_field(
                    message, "altitude"
                ):
                    message.enhanced_altitude = clamped_alt
                if _has_populated_field(message, "altitude"):
                    message.altitude = clamped_alt
                alts_written.append(clamped_alt)
            if (speed := _valid_float(row.get("speed"))) is not None:
                clamped_speed = max(0.0, min(100.0, speed))
                if _has_populated_field(message, "enhanced_speed") or not _has_populated_field(
                    message, "speed"
                ):
                    message.enhanced_speed = clamped_speed
                if _has_populated_field(message, "speed"):
                    message.speed = clamped_speed
                speeds_written.append(clamped_speed)
            if (distance := _valid_float(row.get("distance"))) is not None:
                clamped_dist = max(0.0, distance)
                message.distance = clamped_dist
                last_distance = clamped_dist
            record_idx += 1

    if has_df:
        _update_laps(fit_file, records)

    # Recompute session totals so Garmin Connect / Strava reflect the repaired data
    total_ascent = 0.0
    total_descent = 0.0
    if len(alts_written) >= 2:
        alt_arr = np.asarray(alts_written, dtype=float)
        total_ascent = compute_elevation_gain(alt_arr)
        total_descent = compute_elevation_loss(alt_arr)

    avg_speed = sum(speeds_written) / len(speeds_written) if speeds_written else None
    max_speed = max(speeds_written) if speeds_written else None

    for record in fit_file.records:
        message = record.message
        if isinstance(message, SessionMessage):
            if last_distance is not None:
                message.total_distance = last_distance
            if len(alts_written) >= 2:
                message.total_ascent = round(total_ascent)
                message.total_descent = round(total_descent)
            if avg_speed is not None:
                if _has_populated_field(message, "enhanced_avg_speed"):
                    message.enhanced_avg_speed = avg_speed
                if _has_populated_field(message, "avg_speed"):
                    message.avg_speed = avg_speed
            if max_speed is not None:
                if _has_populated_field(message, "enhanced_max_speed"):
                    message.enhanced_max_speed = max_speed
                if _has_populated_field(message, "max_speed"):
                    message.max_speed = max_speed

    output_path.parent.mkdir(parents=True, exist_ok=True)
    fit_file.to_file(str(output_path))
    return output_path
