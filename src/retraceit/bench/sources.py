"""Read distance / ascent from activity files (FIT, GPX, TCX) and run the RetraceIt pipeline."""

from __future__ import annotations

import xml.etree.ElementTree as ET
from dataclasses import dataclass, field
from pathlib import Path

import numpy as np
import pandas as pd

from retraceit.analysis.altitude import DEFAULT_ELEVATION_STEP_M, compute_elevation_gain
from retraceit.analysis.gps_jumps import compute_step_distances
from retraceit.analysis.report import AnalysisReport, analyze_records
from retraceit.analysis.summary import extract_fit_details
from retraceit.config import thresholds_for_sport
from retraceit.correct.elevation import recalibrate_elevation
from retraceit.correct.trajectory import repair_trajectory
from retraceit.fit import read_fit, write_fit


@dataclass
class SourceValues:
    """Distance and elevation summary extracted from a benchmark source file.

    Convention for D+ (elevation gain):
    - ``ascent_m`` is the canonical benchmark metric: FIT session total when
      present, otherwise filtered cumulative gain using
      ``DEFAULT_ELEVATION_STEP_M`` (3.0 m hysteresis) to suppress ±1 m
      barometric/GPS oscillation noise and stay comparable with RetraceIt,
      summary, FIT writer, CLI, and web reports.
    - ``raw_ascent_m`` is the unfiltered cumulative positive gain
      (``min_step_m=0.0``) computed directly from the record stream, kept
      separate so raw and filtered totals are never conflated.
    """

    distance_m: float | None = None
    ascent_m: float | None = None
    origin: str = "absent"
    track: pd.DataFrame | None = field(default=None, repr=False)
    raw_ascent_m: float | None = None


def _track_distance(df: pd.DataFrame) -> float | None:
    if len(df) < 2 or df["lat"].notna().sum() < 2:
        return None
    return float(np.sum(compute_step_distances(df)))


def _track_ascent(df: pd.DataFrame, *, min_step_m: float = DEFAULT_ELEVATION_STEP_M) -> float | None:
    """Filtered cumulative D+ from the record stream (default: 3.0 m hysteresis)."""
    if "altitude" not in df or df["altitude"].notna().sum() < 2:
        return None
    return float(compute_elevation_gain(df["altitude"].to_numpy(dtype=float), min_step_m=min_step_m))


def _track_ascent_raw(df: pd.DataFrame) -> float | None:
    """Unfiltered cumulative D+ from the record stream (no hysteresis threshold)."""
    return _track_ascent(df, min_step_m=0.0)


def fit_values(path: Path) -> SourceValues:
    """Watch/app totals from the FIT session message, falling back to filtered stream D+."""
    details = extract_fit_details(path)
    df = read_fit(path)
    distance = details.session_distance_m
    if distance is None:
        rec = pd.to_numeric(df["distance"], errors="coerce").dropna()
        distance = float(rec.max()) if len(rec) else _track_distance(df)
    ascent = details.session_ascent_m
    if ascent is None:
        ascent = _track_ascent(df)
    return SourceValues(distance, ascent, "fit", df, raw_ascent_m=_track_ascent_raw(df))


def _local(tag: str) -> str:
    return tag.rsplit("}", 1)[-1]


def _xml_track(path: Path, point_tag: str, lat_attr: bool) -> tuple[pd.DataFrame, list[float]]:
    root = ET.parse(path).getroot()
    rows = []
    lap_distances: list[float] = []
    for el in root.iter():
        name = _local(el.tag)
        if name == "Lap":
            for child in el:
                if _local(child.tag) == "DistanceMeters" and child.text:
                    lap_distances.append(float(child.text))
        if name != point_tag:
            continue
        row: dict[str, object] = {"timestamp": None, "lat": None, "lon": None, "altitude": None}
        if lat_attr:
            row["lat"] = float(el.attrib["lat"]) if "lat" in el.attrib else None
            row["lon"] = float(el.attrib["lon"]) if "lon" in el.attrib else None
        for child in el.iter():
            cname = _local(child.tag)
            text = (child.text or "").strip()
            if not text:
                continue
            if cname in ("time", "Time"):
                row["timestamp"] = text
            elif cname in ("ele", "AltitudeMeters"):
                row["altitude"] = float(text)
            elif cname == "LatitudeDegrees":
                row["lat"] = float(text)
            elif cname == "LongitudeDegrees":
                row["lon"] = float(text)
            elif cname == "DistanceMeters" and not lat_attr:
                row["distance"] = float(text)
        rows.append(row)
    df = pd.DataFrame(rows, columns=["timestamp", "lat", "lon", "altitude", "distance"])
    for col in ("lat", "lon", "altitude", "distance"):
        df[col] = pd.to_numeric(df[col], errors="coerce")
    return df, lap_distances


def xml_values(path: Path) -> SourceValues:
    """GPX or TCX export: distance from TCX laps or GPS track; D+ filtered with 3 m hysteresis.

    ``ascent_m`` uses the canonical filtered gain (``DEFAULT_ELEVATION_STEP_M`` = 3.0 m)
    while ``raw_ascent_m`` preserves the unfiltered cumulative gain (``min_step_m=0.0``).
    """
    suffix = path.suffix.lower()
    if suffix == ".gpx":
        df, laps = _xml_track(path, "trkpt", lat_attr=True)
    elif suffix == ".tcx":
        df, laps = _xml_track(path, "Trackpoint", lat_attr=False)
    else:
        raise ValueError(f"Format non pris en charge : {path.name}")
    distance = None
    if laps:
        distance = float(sum(laps))
    elif df["distance"].notna().any():
        distance = float(df["distance"].max())
    if distance is None:
        distance = _track_distance(df)
    return SourceValues(
        distance,
        _track_ascent(df),
        suffix[1:],
        df,
        raw_ascent_m=_track_ascent_raw(df),
    )


def file_values(path: Path) -> SourceValues:
    if path.suffix.lower() == ".fit":
        return fit_values(path)
    return xml_values(path)


@dataclass
class RetraceResult:
    raw_df: pd.DataFrame
    fixed_df: pd.DataFrame
    report: AnalysisReport
    fixed_path: Path
    values: SourceValues
    dem: list[float] | None = None


def run_retraceit(
    activity_id: str,
    raw_path: Path,
    out_path: Path,
    *,
    sport: str | None = None,
    dem_elevations: list[float] | None = None,
) -> RetraceResult:
    """Run the same pipeline as the fix command, then read totals back from the written FIT."""
    df = read_fit(raw_path)
    thresholds = thresholds_for_sport(sport or df.attrs.get("sport"))
    report = analyze_records(activity_id, df, thresholds)
    fixed = recalibrate_elevation(
        repair_trajectory(df, report.anomalies), dem_elevations=dem_elevations
    )
    write_fit(fixed, raw_path, out_path)
    written = fit_values(out_path)
    return RetraceResult(df, fixed, report, out_path, written, dem_elevations)
