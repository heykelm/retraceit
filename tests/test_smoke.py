"""Smoke tests for the RetraceIt scaffold and Phase 0 components."""

from __future__ import annotations

import base64
import io
import json
import tempfile
import unittest
import zipfile
from pathlib import Path

from retraceit import __version__, storage
from retraceit.analysis import AnalysisReport, Anomaly
from retraceit.auth.personal_key import _decode_jwt_exp
from retraceit.config import AppConfig
from retraceit.fit.writer import write_fit
from retraceit.garmin.client import _extract_fit_bytes


class ScaffoldSmokeTests(unittest.TestCase):
    def test_version_and_config_paths(self) -> None:
        self.assertEqual(__version__, "0.1.0")
        with tempfile.TemporaryDirectory() as tmp:
            cfg = AppConfig(data_dir=Path(tmp))
            cfg.ensure_dirs()
            self.assertTrue(cfg.activities_dir.is_dir())
            self.assertTrue(cfg.dem_cache_dir.is_dir())
            self.assertEqual(cfg.web_host, "127.0.0.1")

    def test_sqlite_storage_upsert_and_list(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            db_path = Path(tmp) / "retraceit.db"
            self.assertEqual(storage.list_activities(db_path), [])
            storage.upsert_activity(
                db_path,
                activity_id="999",
                sport="running",
                started_at="2026-12-31 15:55:38",
                fit_path="/tmp/999.fit",
            )
            rows = storage.list_activities(db_path)
            self.assertEqual(len(rows), 1)
            self.assertEqual(rows[0]["id"], "999")
            self.assertEqual(rows[0]["sport"], "running")

    def test_decode_jwt_exp(self) -> None:
        header = base64.urlsafe_b64encode(b'{"alg":"none"}').decode().rstrip("=")
        payload = (
            base64.urlsafe_b64encode(json.dumps({"exp": 1900000000}).encode())
            .decode()
            .rstrip("=")
        )
        token = f"{header}.{payload}.sig"
        self.assertEqual(_decode_jwt_exp(token), 1900000000.0)

    def test_report_serializes_json(self) -> None:
        report = AnalysisReport(
            activity_id="123",
            reliability_score=92,
            anomalies=[
                Anomaly(
                    kind="gps_jump",
                    start_index=10,
                    end_index=12,
                    severity=0.8,
                    message="Speed above threshold",
                )
            ],
        )
        data = json.loads(report.to_json())
        self.assertEqual(data["activity_id"], "123")
        self.assertEqual(data["reliability_score"], 92)
        self.assertEqual(len(data["anomalies"]), 1)

    def test_write_fit_refuses_overwrite(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            fit_path = Path(tmp) / "activity.fit"
            with self.assertRaises(ValueError):
                write_fit([], fit_path, fit_path)

    def test_extract_fit_bytes_handles_zip_and_raw(self) -> None:
        raw_fit = b"\x0e\x10\x00\x00\x00\x00\x00\x00.FIT"
        self.assertEqual(_extract_fit_bytes(raw_fit), raw_fit)

        buf = io.BytesIO()
        with zipfile.ZipFile(buf, "w") as zf:
            zf.writestr("12345_ACTIVITY.fit", raw_fit)
        self.assertEqual(_extract_fit_bytes(buf.getvalue()), raw_fit)

    def test_web_index_health_and_validation(self) -> None:
        from fastapi.testclient import TestClient

        from retraceit.web import create_app

        with tempfile.TemporaryDirectory() as tmp:
            client = TestClient(create_app(AppConfig(data_dir=Path(tmp))))
            health = client.get("/health")
            self.assertEqual(health.status_code, 200)
            self.assertEqual(health.json(), {"status": "ok"})

            index = client.get("/")
            self.assertEqual(index.status_code, 200)
            self.assertIn("RetraceIt", index.text)

            wellness = client.get("/wellness")
            self.assertEqual(wellness.status_code, 200)

            bad_days = client.get("/wellness?days=-1")
            self.assertEqual(bad_days.status_code, 422)

            bad_id = client.get("/activities/bad$id")
            self.assertEqual(bad_id.status_code, 400)


if __name__ == "__main__":
    unittest.main()
