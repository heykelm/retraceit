"""Outlier removal, gap interpolation, and trajectory smoothing."""

from __future__ import annotations

import numpy as np
import pandas as pd
from scipy.signal import savgol_filter

from retraceit.analysis.gps_jumps import compute_dt_seconds, compute_step_distances
from retraceit.analysis.report import Anomaly


def repair_trajectory(records: pd.DataFrame, anomalies: list[Anomaly]) -> pd.DataFrame:
    """Remove GPS jumps, interpolate those points, and recompute distance/speed."""
    fixed = records.copy()
    if len(fixed) < 3:
        return fixed

    bad_mask = np.zeros(len(fixed), dtype=bool)
    for anomaly in anomalies:
        if anomaly.kind == "gps_jump":
            lo = max(0, anomaly.start_index)
            hi = min(len(fixed) - 1, anomaly.end_index)
            bad_mask[lo : hi + 1] = True

    if not np.any(bad_mask):
        return fixed

    corrected = np.zeros(len(fixed), dtype=bool)
    for col in ("lat", "lon"):
        if col not in fixed:
            continue
        series = fixed[col].astype(float).copy()
        series.iloc[bad_mask] = np.nan
        series = series.interpolate(method="linear", limit_direction="both")
        values = series.to_numpy(dtype=float)
        original = records[col].to_numpy(dtype=float)
        corrected |= bad_mask & np.isfinite(values) & (values != original)
        if np.any(bad_mask) and np.all(np.isfinite(values)) and len(values) >= 7:
            window = min(7, len(values) if len(values) % 2 == 1 else len(values) - 1)
            smoothed = savgol_filter(values, window_length=window, polyorder=2)
            values = values.copy()
            values[bad_mask] = smoothed[bad_mask]
        fixed[col] = values

    if not np.any(corrected):
        return records.copy()

    dists = compute_step_distances(fixed)
    dt = compute_dt_seconds(fixed)
    fixed["distance"] = np.cumsum(dists)
    speed = np.divide(dists, dt, out=np.zeros_like(dists), where=dt > 0)
    if "speed" in records:
        original_speed = pd.to_numeric(records["speed"], errors="coerce").to_numpy(dtype=float)
        keep = (dt <= 0) & np.isfinite(original_speed)
        speed[keep] = original_speed[keep]
    fixed["speed"] = speed
    return fixed
