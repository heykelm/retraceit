"""Reliability score calculation, full analysis runner, and JSON serialization."""

from __future__ import annotations

import json
from dataclasses import asdict, dataclass, field

import numpy as np
import pandas as pd

from retraceit.config import SportThresholds, thresholds_for_sport


@dataclass(frozen=True)
class Anomaly:
    kind: str
    start_index: int
    end_index: int
    severity: float
    message: str


@dataclass
class AnalysisReport:
    activity_id: str
    reliability_score: int
    distance_before_m: float = 0.0
    distance_after_m: float = 0.0
    elevation_gain_before_m: float = 0.0
    elevation_gain_after_m: float = 0.0
    record_count: int = 0
    anomalies: list[Anomaly] = field(default_factory=list)

    def to_dict(self) -> dict[str, object]:
        return asdict(self)

    def to_json(self) -> str:
        return json.dumps(self.to_dict(), indent=2, ensure_ascii=False)


def compute_reliability_score(anomalies: list[Anomaly], record_count: int) -> int:
    """Compute a 0–100 reliability score from detected anomalies."""
    if record_count <= 0:
        return 0
    penalty = 0.0
    for anomaly in anomalies:
        span = max(1, anomaly.end_index - anomaly.start_index + 1)
        weight = min(1.0, span / max(20.0, record_count * 0.02))
        penalty += 4.0 + (anomaly.severity * 12.0 * (0.5 + weight))
    return max(0, min(100, round(100.0 - penalty)))


def analyze_records(
    activity_id: str,
    records: pd.DataFrame,
    thresholds: SportThresholds | None = None,
) -> AnalysisReport:
    """Run all anomaly detectors on a normalized record DataFrame."""
    from retraceit.analysis.altitude import compute_elevation_gain, detect_altitude_anomalies
    from retraceit.analysis.gaps import detect_gaps
    from retraceit.analysis.gps_jumps import compute_step_distances, detect_gps_jumps
    from retraceit.analysis.pace import detect_pace_anomalies

    cfg = thresholds or thresholds_for_sport(records.attrs.get("sport"))
    anomalies: list[Anomaly] = []
    anomalies.extend(detect_gps_jumps(records, cfg))
    anomalies.extend(detect_pace_anomalies(records, cfg))
    anomalies.extend(detect_altitude_anomalies(records, cfg))
    anomalies.extend(detect_gaps(records, cfg))
    anomalies.sort(key=lambda a: (a.start_index, a.kind))

    distance_m = float(np.sum(compute_step_distances(records))) if len(records) > 1 else 0.0
    alt = records["altitude"].to_numpy(dtype=float) if "altitude" in records else np.array([])
    elev_gain = compute_elevation_gain(alt)
    score = compute_reliability_score(anomalies, len(records))

    return AnalysisReport(
        activity_id=activity_id,
        reliability_score=score,
        distance_before_m=round(distance_m, 1),
        distance_after_m=round(distance_m, 1),
        elevation_gain_before_m=round(elev_gain, 1),
        elevation_gain_after_m=round(elev_gain, 1),
        record_count=len(records),
        anomalies=anomalies,
    )
