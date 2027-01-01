"""Signal gap detection (elapsed time without records)."""

from __future__ import annotations

import numpy as np
import pandas as pd

from retraceit.analysis.gps_jumps import compute_dt_seconds
from retraceit.analysis.report import Anomaly
from retraceit.config import SportThresholds


def detect_gaps(records: pd.DataFrame, thresholds: SportThresholds) -> list[Anomaly]:
    """Detect elapsed time gaps greater than `thresholds.max_gap_seconds`."""
    if len(records) < 2:
        return []
    dt = compute_dt_seconds(records)
    bad = np.where(dt > thresholds.max_gap_seconds)[0]
    anomalies: list[Anomaly] = []
    for idx in bad:
        gap_s = float(dt[idx])
        severity = min(1.0, gap_s / max(thresholds.max_gap_seconds * 4.0, 60.0))
        anomalies.append(
            Anomaly(
                kind="signal_gap",
                start_index=max(0, int(idx) - 1),
                end_index=int(idx),
                severity=round(severity, 2),
                message=f"Trou de signal de {gap_s:.0f} s (seuil {thresholds.max_gap_seconds:.0f} s).",
            )
        )
    return anomalies
