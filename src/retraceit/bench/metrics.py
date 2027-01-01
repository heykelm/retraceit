"""Error metrics and GPS-jump matching for the benchmark."""

from __future__ import annotations

import statistics

import numpy as np
import pandas as pd

SOURCES = ("raw", "strava", "garmin", "retraceit")


def error_pct(value: float | None, reference: float | None) -> float | None:
    """Signed relative error in percent, or None when either value is missing."""
    if value is None or reference is None or reference == 0:
        return None
    return round((float(value) - float(reference)) / float(reference) * 100.0, 2)


def detected_jump_ranges(
    records: pd.DataFrame, anomalies: list
) -> list[tuple[pd.Timestamp, pd.Timestamp]]:
    """Timestamp ranges of detected GPS jumps (from the point before the jump to its end)."""
    ts = pd.to_datetime(records["timestamp"], utc=True, errors="coerce")
    ranges = []
    for a in anomalies:
        if a.kind != "gps_jump":
            continue
        lo = max(0, a.start_index - 1)
        hi = min(len(ts) - 1, a.end_index)
        start, end = ts.iloc[lo], ts.iloc[hi]
        if pd.isna(start) or pd.isna(end):
            continue
        ranges.append((start, end))
    return ranges


def _overlaps(a: tuple[pd.Timestamp, pd.Timestamp], b: tuple[pd.Timestamp, pd.Timestamp]) -> bool:
    return a[0] <= b[1] and b[0] <= a[1]


def match_jumps(
    detected: list[tuple[pd.Timestamp, pd.Timestamp]],
    annotated: list[tuple[pd.Timestamp, pd.Timestamp]],
) -> dict[str, int]:
    """Match by time-range overlap.

    true_positives: annotated jumps overlapped by at least one detection.
    false_positives: detections overlapping no annotated jump.
    missed: annotated jumps overlapped by no detection.
    """
    tp = sum(1 for ann in annotated if any(_overlaps(ann, det) for det in detected))
    fp = sum(1 for det in detected if not any(_overlaps(ann, det) for ann in annotated))
    return {
        "detected": len(detected),
        "annotated": len(annotated),
        "true_positives": tp,
        "false_positives": fp,
        "missed": len(annotated) - tp,
    }


def median_abs(values: list[float | None]) -> float | None:
    vals = [abs(v) for v in values if v is not None]
    return round(float(statistics.median(vals)), 2) if vals else None


def ratio(num: int, den: int) -> float | None:
    return round(num / den, 4) if den else None


def as_float(value: object) -> float | None:
    if value is None:
        return None
    f = float(value)
    return f if np.isfinite(f) else None
