"""Tests for anomaly detection and trajectory/elevation correction."""

from __future__ import annotations

import datetime as dt
import unittest

import numpy as np
import pandas as pd

from retraceit.analysis.altitude import compute_elevation_gain
from retraceit.analysis.report import analyze_records
from retraceit.correct.dem import copernicus_tile_name
from retraceit.correct.elevation import recalibrate_elevation
from retraceit.correct.trajectory import repair_trajectory


def _make_synthetic_run() -> pd.DataFrame:
    start = dt.datetime(2026, 12, 31, 10, 0, 0, tzinfo=dt.UTC)
    rows = []
    for i in range(30):
        lat = 43.7000 + i * 0.00003
        lon = 7.2600
        alt = 10.0 + (i * 0.2)
        rows.append(
            {
                "timestamp": start + dt.timedelta(seconds=i),
                "lat": lat,
                "lon": lon,
                "altitude": alt,
                "speed": 3.3,
                "heart_rate": 150,
                "cadence": 88,
                "power": 240,
                "distance": i * 3.3,
            }
        )
    # Inject a GPS jump at index 15
    rows[15]["lat"] += 0.005
    # Inject a negative barometric drift at indices 22..26
    for i in range(22, 27):
        rows[i]["altitude"] = -18.0
    # Inject a 30-second signal gap before index 29
    rows[29]["timestamp"] = rows[28]["timestamp"] + dt.timedelta(seconds=30)
    return pd.DataFrame(rows)


class AnalysisAndCorrectionTests(unittest.TestCase):
    def test_detects_injected_gps_jump_drift_and_gap(self) -> None:
        df = _make_synthetic_run()
        report = analyze_records("synthetic", df)
        kinds = {a.kind for a in report.anomalies}
        self.assertIn("gps_jump", kinds)
        self.assertIn("altitude_drift", kinds)
        self.assertIn("signal_gap", kinds)
        self.assertLess(report.reliability_score, 100)

    def test_repair_trajectory_reduces_gps_jump(self) -> None:
        df = _make_synthetic_run()
        report = analyze_records("synthetic", df)
        fixed = recalibrate_elevation(repair_trajectory(df, report.anomalies))
        self.assertEqual(len(fixed), len(df))
        # The jumped point should be pulled back near its neighbors (~43.70045)
        self.assertLess(abs(fixed.iloc[15]["lat"] - 43.70045), 0.0005)
        self.assertEqual(fixed.iloc[15]["heart_rate"], 150)

    def test_clean_track_keeps_original_gps(self) -> None:
        df = _make_synthetic_run()
        df.loc[15, "lat"] = 43.7000 + 15 * 0.00003
        report = analyze_records("clean", df)
        self.assertFalse(any(a.kind == "gps_jump" for a in report.anomalies))
        fixed = repair_trajectory(df, report.anomalies)
        pd.testing.assert_series_equal(fixed["lat"], df["lat"])
        pd.testing.assert_series_equal(fixed["lon"], df["lon"])
        pd.testing.assert_series_equal(fixed["distance"], df["distance"])

    def test_elevation_gain_ignores_sub_threshold_noise(self) -> None:
        noisy = np.array([10.0, 10.4, 10.1, 10.5, 10.2], dtype=float)
        climb = np.array([10.0, 11.0, 13.5, 16.0, 18.5], dtype=float)
        self.assertEqual(compute_elevation_gain(noisy), 0.0)
        self.assertGreater(compute_elevation_gain(climb), 6.0)

    def test_copernicus_tile_name_uses_southwest_corner(self) -> None:
        self.assertEqual(
            copernicus_tile_name(43.7, 7.2),
            "Copernicus_DSM_COG_10_N43_00_E007_00_DEM",
        )
        self.assertEqual(
            copernicus_tile_name(-33.2, -7.2),
            "Copernicus_DSM_COG_10_S34_00_W008_00_DEM",
        )


if __name__ == "__main__":
    unittest.main()
