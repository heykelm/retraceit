"""Altitude slope, negative sea-level drift, and elevation anomaly detection."""

from __future__ import annotations

import numpy as np
import pandas as pd

from retraceit.analysis.gps_jumps import compute_step_distances
from retraceit.analysis.report import Anomaly
from retraceit.config import SportThresholds


def _group_indices(indices: np.ndarray) -> list[tuple[int, int]]:
    if len(indices) == 0:
        return []
    groups: list[tuple[int, int]] = []
    start = prev = int(indices[0])
    for raw in indices[1:]:
        idx = int(raw)
        if idx <= prev + 3:
            prev = idx
        else:
            groups.append((start, prev))
            start = prev = idx
    groups.append((start, prev))
    return groups


# Ignore barometric chatter below this threshold when computing D+/D-.
DEFAULT_ELEVATION_STEP_M = 3.0


def _hysteresis_deltas(altitudes: np.ndarray, min_step_m: float) -> tuple[float, float]:
    valid = altitudes[np.isfinite(altitudes)]
    if len(valid) < 2:
        return 0.0, 0.0
    if min_step_m <= 0:
        diffs = np.diff(valid)
        gain = float(np.sum(diffs[diffs > 0]))
        loss = float(-np.sum(diffs[diffs < 0]))
        return gain, loss

    gain = 0.0
    loss = 0.0
    ref = float(valid[0])
    for raw in valid[1:]:
        alt = float(raw)
        delta = alt - ref
        if delta >= min_step_m:
            gain += delta
            ref = alt
        elif delta <= -min_step_m:
            loss += -delta
            ref = alt
    return gain, loss


def compute_elevation_gain(
    altitudes: np.ndarray, *, min_step_m: float = DEFAULT_ELEVATION_STEP_M
) -> float:
    """Compute cumulative positive elevation gain (D+) in meters.

    By default, applies a hysteresis filter (`DEFAULT_ELEVATION_STEP_M` = 3.0 m)
    to suppress barometric chatter. Pass `min_step_m=0.0` for raw cumulative gain.
    """
    gain, _ = _hysteresis_deltas(np.asarray(altitudes, dtype=float), min_step_m)
    return gain


def compute_elevation_loss(
    altitudes: np.ndarray, *, min_step_m: float = DEFAULT_ELEVATION_STEP_M
) -> float:
    """Compute cumulative elevation loss (D-) in meters.

    By default, applies a hysteresis filter (`DEFAULT_ELEVATION_STEP_M` = 3.0 m)
    to suppress barometric chatter. Pass `min_step_m=0.0` for raw cumulative loss.
    """
    _, loss = _hysteresis_deltas(np.asarray(altitudes, dtype=float), min_step_m)
    return loss


def detect_altitude_anomalies(records: pd.DataFrame, thresholds: SportThresholds) -> list[Anomaly]:
    """Detect extreme slopes (> max_grade_pct) and suspicious negative altitude segments."""
    if len(records) < 2 or "altitude" not in records:
        return []
    alt = records["altitude"].to_numpy(dtype=float)
    dists = compute_step_distances(records)
    anomalies: list[Anomaly] = []

    d_alt = np.diff(alt, prepend=alt[0])
    valid_step = (dists >= 3.0) & np.isfinite(d_alt)
    grade = np.zeros_like(dists)
    grade[valid_step] = (np.abs(d_alt[valid_step]) / dists[valid_step]) * 100.0
    steep = np.where(grade > thresholds.max_grade_pct)[0]
    for start, end in _group_indices(steep):
        peak = float(np.max(grade[start : end + 1]))
        severity = min(1.0, peak / 100.0)
        anomalies.append(
            Anomaly(
                kind="altitude_slope",
                start_index=start,
                end_index=end,
                severity=round(severity, 2),
                message=f"Pente extrême détectée ({peak:.0f} % > {thresholds.max_grade_pct:.0f} %).",
            )
        )

    below_zero = np.where(np.isfinite(alt) & (alt < -5.0))[0]
    for start, end in _group_indices(below_zero):
        min_alt = float(np.min(alt[start : end + 1]))
        severity = min(1.0, abs(min_alt) / 50.0)
        anomalies.append(
            Anomaly(
                kind="altitude_drift",
                start_index=start,
                end_index=end,
                severity=round(severity, 2),
                message=f"Dérive barométrique suspecte (altitude min {min_alt:.1f} m).",
            )
        )

    return anomalies
