"""GPS jump detection based on geodesic speed and neighbor consistency."""

from __future__ import annotations

import numpy as np
import pandas as pd
from pyproj import Geod

from retraceit.analysis.report import Anomaly
from retraceit.config import SportThresholds

_GEOD = Geod(ellps="WGS84")


def compute_step_distances(df: pd.DataFrame) -> np.ndarray:
    """Return geodesic distance in meters between consecutive points (index i -> i-1)."""
    n = len(df)
    dists = np.zeros(n, dtype=float)
    if n < 2:
        return dists
    lats = df["lat"].to_numpy(dtype=float)
    lons = df["lon"].to_numpy(dtype=float)
    valid = np.isfinite(lats[:-1]) & np.isfinite(lons[:-1]) & np.isfinite(lats[1:]) & np.isfinite(lons[1:])
    if np.any(valid):
        _, _, step = _GEOD.inv(lons[:-1][valid], lats[:-1][valid], lons[1:][valid], lats[1:][valid])
        dists[1:][valid] = np.abs(step)
    return dists


def compute_dt_seconds(df: pd.DataFrame) -> np.ndarray:
    """Return elapsed seconds between consecutive timestamps."""
    n = len(df)
    dt = np.zeros(n, dtype=float)
    if n < 2:
        return dt
    ts = pd.to_datetime(df["timestamp"], utc=True, errors="coerce")
    diffs = ts.diff().dt.total_seconds().to_numpy(dtype=float)
    dt[1:] = np.where(np.isfinite(diffs[1:]) & (diffs[1:] > 0), diffs[1:], 0.0)
    return dt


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


def detect_gps_jumps(records: pd.DataFrame, thresholds: SportThresholds) -> list[Anomaly]:
    """Detect instantaneous geodesic speeds exceeding `thresholds.max_speed_mps`."""
    if len(records) < 2:
        return []
    dists = compute_step_distances(records)
    dt = compute_dt_seconds(records)
    speed = np.divide(dists, dt, out=np.zeros_like(dists), where=dt > 0)
    bad = np.where(speed > thresholds.max_speed_mps)[0]
    anomalies: list[Anomaly] = []
    for start, end in _group_indices(bad):
        peak = float(np.max(speed[start : end + 1]))
        severity = min(1.0, peak / (thresholds.max_speed_mps * 2.0))
        anomalies.append(
            Anomaly(
                kind="gps_jump",
                start_index=start,
                end_index=end,
                severity=round(severity, 2),
                message=f"Saut GPS détecté (vitesse max {peak:.1f} m/s > {thresholds.max_speed_mps:.1f} m/s).",
            )
        )
    return anomalies
