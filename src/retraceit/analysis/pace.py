"""Implausible rolling pace and acceleration detection."""

from __future__ import annotations

import numpy as np
import pandas as pd

from retraceit.analysis.gps_jumps import compute_dt_seconds, compute_step_distances
from retraceit.analysis.report import Anomaly
from retraceit.config import SportThresholds


def _group_indices(indices: np.ndarray) -> list[tuple[int, int]]:
    if len(indices) == 0:
        return []
    groups: list[tuple[int, int]] = []
    start = prev = int(indices[0])
    for raw in indices[1:]:
        idx = int(raw)
        if idx <= prev + 2:
            prev = idx
        else:
            groups.append((start, prev))
            start = prev = idx
    groups.append((start, prev))
    return groups


def detect_pace_anomalies(records: pd.DataFrame, thresholds: SportThresholds) -> list[Anomaly]:
    """Detect implausible accelerations exceeding `thresholds.max_accel_mps2`."""
    if len(records) < 3:
        return []
    dists = compute_step_distances(records)
    dt = compute_dt_seconds(records)
    speed = np.divide(dists, dt, out=np.zeros_like(dists), where=dt > 0)

    # Smooth slightly with a rolling mean to ignore single-sample quantization noise
    window = max(2, min(thresholds.rolling_pace_window_seconds, len(speed)))
    smooth_speed = pd.Series(speed).rolling(window=window, center=True, min_periods=1).mean().to_numpy()
    dv = np.diff(smooth_speed, prepend=smooth_speed[0])
    accel = np.abs(np.divide(dv, dt, out=np.zeros_like(dv), where=dt > 0))
    bad = np.where(accel > thresholds.max_accel_mps2)[0]
    anomalies: list[Anomaly] = []
    for start, end in _group_indices(bad):
        peak = float(np.max(accel[start : end + 1]))
        severity = min(1.0, peak / (thresholds.max_accel_mps2 * 2.5))
        anomalies.append(
            Anomaly(
                kind="pace",
                start_index=start,
                end_index=end,
                severity=round(severity, 2),
                message=f"Accélération implausible ({peak:.1f} m/s² > {thresholds.max_accel_mps2:.1f} m/s²).",
            )
        )
    return anomalies
