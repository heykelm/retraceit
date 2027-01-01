"""Round-trip tests using a fully synthetic FIT activity."""

from __future__ import annotations

import hashlib
import importlib.util
import shutil
from pathlib import Path
from unittest.mock import patch

import fitdecode
import numpy as np
import pandas as pd
import pytest
from fastapi.testclient import TestClient
from fit_tool.profile.messages.sport_message import SportMessage
from fit_tool.profile.profile_type import Sport
from typer.testing import CliRunner

from retraceit.analysis.altitude import compute_elevation_gain, compute_elevation_loss
from retraceit.analysis.report import Anomaly, analyze_records
from retraceit.cli import app
from retraceit.config import DEFAULT_THRESHOLDS, SPORT_THRESHOLDS, AppConfig, thresholds_for_sport
from retraceit.correct.elevation import recalibrate_elevation
from retraceit.correct.trajectory import repair_trajectory
from retraceit.fit import read_fit, write_fit
from retraceit.web import create_app

_spec = importlib.util.spec_from_file_location(
    "generate_fixture", Path(__file__).parent / "fixtures" / "generate_fixture.py"
)
generator = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(generator)


def _decode(path: Path) -> list[tuple[str, dict]]:
    messages = []
    crcs = []
    with fitdecode.FitReader(
        path, check_crc=fitdecode.CrcCheck.RAISE, error_handling=fitdecode.ErrorHandling.RAISE
    ) as reader:
        for frame in reader:
            if isinstance(frame, fitdecode.FitDataMessage):
                fields = {f.name: f.value for f in frame.fields if f.value is not None}
                messages.append((frame.name, fields))
            elif isinstance(frame, fitdecode.FitCRC):
                crcs.append(frame.matched)
    assert crcs and all(crcs)
    return messages


def _fix(source: Path, output: Path, *, shift_altitude: bool = False) -> None:
    df = read_fit(source)
    report = analyze_records("test", df)
    repaired = repair_trajectory(df, report.anomalies)
    dem = None
    if shift_altitude:
        dem = [float(a) + 20.0 + (2.0 if i % 2 else 0.0) for i, a in enumerate(df["altitude"])]
    write_fit(recalibrate_elevation(repaired, dem_elevations=dem), source, output)


def _assert_totals(summary: dict, records: list[dict], baseline: int, first: int, last: int):
    altitudes = [r["enhanced_altitude"] for r in records[baseline : last + 1]]
    speeds = [r["enhanced_speed"] for r in records[first : last + 1]]
    distance = (
        records[last]["distance"]
        if baseline == 0
        else records[last]["distance"] - records[baseline]["distance"]
    )
    assert summary["total_distance"] == pytest.approx(distance, abs=0.02)
    alt_arr = np.asarray(altitudes, dtype=float)
    # Session totals are computed before FIT altitude quantization (0.2 m steps).
    assert summary["total_ascent"] == pytest.approx(compute_elevation_gain(alt_arr), abs=1.0)
    assert summary["total_descent"] == pytest.approx(compute_elevation_loss(alt_arr), abs=1.0)
    for prefix, expected in (
        ("avg_speed", sum(speeds) / len(speeds)),
        ("max_speed", max(speeds)),
    ):
        assert summary[prefix] == pytest.approx(expected, abs=0.001)
        assert summary["enhanced_" + prefix] == pytest.approx(expected, abs=0.001)


def test_fit_roundtrip(tmp_path: Path):
    source = tmp_path / "original.fit"
    output = tmp_path / "fixed.fit"
    shutil.copyfile(generator.FIXTURE, source)
    before_hash = hashlib.sha256(source.read_bytes()).hexdigest()
    before = _decode(source)

    _fix(source, output, shift_altitude=True)

    after = _decode(output)
    assert hashlib.sha256(source.read_bytes()).hexdigest() == before_hash
    assert [name for name, _ in after] == [name for name, _ in before]

    records = [fields for name, fields in after if name == "record"]
    assert len(records) == 40
    for record in records:
        for name in ("altitude", "speed"):
            if name in record and "enhanced_" + name in record:
                assert record[name] == record["enhanced_" + name]

    original_records = [fields for name, fields in before if name == "record"]
    assert any(
        a["altitude"] != b["altitude"] for a, b in zip(original_records, records, strict=True)
    )
    assert any(a["speed"] != b["speed"] for a, b in zip(original_records, records, strict=True))

    summary_changes = {
        "total_distance",
        "total_ascent",
        "total_descent",
        "avg_speed",
        "enhanced_avg_speed",
        "max_speed",
        "enhanced_max_speed",
    }
    record_changes = {
        "position_lat",
        "position_long",
        "altitude",
        "enhanced_altitude",
        "speed",
        "enhanced_speed",
        "distance",
    }
    for (name, old), (_, new) in zip(before, after, strict=True):
        changed = set()
        if name == "record":
            changed = record_changes
        elif name in ("session", "lap"):
            changed = summary_changes
        assert {k: v for k, v in old.items() if k not in changed} == {
            k: v for k, v in new.items() if k not in changed
        }

    sessions = [fields for name, fields in after if name == "session"]
    laps = [fields for name, fields in after if name == "lap"]
    assert len(sessions) == 1
    assert len(laps) == 2
    _assert_totals(sessions[0], records, 0, 0, len(records) - 1)
    for lap in laps:
        indices = [
            i
            for i, r in enumerate(records)
            if lap["start_time"] <= r["timestamp"] <= lap["timestamp"]
        ]
        first, last = indices[0], indices[-1]
        baseline = first - 1 if first > 0 else first
        _assert_totals(lap, records, baseline, first, last)
    assert sessions[0]["total_distance"] != 999.0


def test_committed_fixture_is_reproducible(tmp_path: Path):
    generated = generator.generate(tmp_path / "generated.fit")
    assert _decode(generated) == _decode(generator.FIXTURE)


def test_corrupted_fit_fails_crc(tmp_path: Path):
    data = bytearray(generator.FIXTURE.read_bytes())
    data[-1] ^= 0xFF
    path = tmp_path / "corrupt.fit"
    path.write_bytes(data)
    with pytest.raises(fitdecode.FitCRCError):
        _decode(path)


def test_distance_and_speed_preserved_without_corrected_points(tmp_path: Path):
    source = generator.generate(tmp_path / "clean.fit", jump=False)
    df = read_fit(source)
    report = analyze_records("clean", df)
    assert not any(a.kind == "gps_jump" for a in report.anomalies)

    unrelated = [Anomaly(kind="signal_gap", start_index=1, end_index=2, severity=0.1, message="")]
    for anomalies in (report.anomalies, unrelated):
        fixed = repair_trajectory(df, anomalies)
        pd.testing.assert_series_equal(fixed["distance"], df["distance"])
        pd.testing.assert_series_equal(fixed["speed"], df["speed"])

    output = tmp_path / "clean.fixed.fit"
    _fix(source, output)
    written = read_fit(output)
    pd.testing.assert_series_equal(written["distance"], df["distance"])
    pd.testing.assert_series_equal(written["speed"], df["speed"])
    np.testing.assert_allclose(written["lat"], df["lat"], atol=1e-6)
    np.testing.assert_allclose(written["lon"], df["lon"], atol=1e-6)


def test_distance_and_speed_recomputed_after_correction():
    df = read_fit(generator.FIXTURE)
    report = analyze_records("jump", df)
    fixed = repair_trajectory(df, report.anomalies)
    assert fixed["distance"].iloc[-1] != pytest.approx(df["distance"].iloc[-1])
    assert not fixed["speed"].equals(df["speed"])
    assert fixed["speed"].iloc[0] == df["speed"].iloc[0]
    assert fixed["speed"].max() < 12.0


@pytest.mark.parametrize(
    ("sport", "name"),
    [
        (Sport.RUNNING, "running"),
        (Sport.CYCLING, "cycling"),
        (Sport.WALKING, "walking"),
        (Sport.HIKING, "hiking"),
        (Sport.GENERIC, None),
    ],
)
def test_sport_thresholds_are_read_from_fit(tmp_path: Path, sport: Sport, name: str | None):
    source = generator.generate(tmp_path / "sport.fit", sport=sport, speed=18.0, jump=False)
    df = read_fit(source)
    expected = SPORT_THRESHOLDS[name] if name else DEFAULT_THRESHOLDS
    assert thresholds_for_sport(df.attrs.get("sport")) == expected
    report = analyze_records("sport", df)
    has_jump = any(a.kind == "gps_jump" for a in report.anomalies)
    assert has_jump == (sport != Sport.CYCLING)


def test_default_sport_thresholds():
    assert DEFAULT_THRESHOLDS == SPORT_THRESHOLDS["running"]
    assert DEFAULT_THRESHOLDS.max_speed_mps == 12.0
    assert thresholds_for_sport(None) == DEFAULT_THRESHOLDS
    assert thresholds_for_sport("swimming") == DEFAULT_THRESHOLDS


def test_sport_message_fallback(tmp_path: Path):
    from fit_tool.fit_file_builder import FitFileBuilder

    builder = FitFileBuilder()
    sport = SportMessage()
    sport.sport = Sport.HIKING
    builder.add(sport)
    path = tmp_path / "sport-only.fit"
    builder.build().to_file(str(path))
    assert read_fit(path).attrs["sport"] == "hiking"


def test_cli_and_web_use_sport_thresholds(tmp_path: Path, monkeypatch):
    config = AppConfig(data_dir=tmp_path)
    config.ensure_dirs()
    source = generator.generate(
        config.activities_dir / "ride.fit", sport=Sport.CYCLING, speed=18.0, jump=False
    )
    monkeypatch.setattr("retraceit.cli.AppConfig", lambda: config)
    runner = CliRunner()

    with patch("retraceit.cli.analyze_records", wraps=analyze_records) as cli_analyze:
        assert runner.invoke(app, ["analyze", str(source)]).exit_code == 0
        assert runner.invoke(app, ["fix", str(source)]).exit_code == 0
    assert cli_analyze.call_count == 3
    assert all(c.args[2] == SPORT_THRESHOLDS["cycling"] for c in cli_analyze.call_args_list)

    client = TestClient(create_app(config))
    with patch("retraceit.web.app.analyze_records", wraps=analyze_records) as web_analyze:
        page = client.get("/activities/ride")
        assert page.status_code == 200
        assert client.get("/activities/ride/download").status_code == 200
    assert web_analyze.call_count == 3
    assert all(c.args[2] == SPORT_THRESHOLDS["cycling"] for c in web_analyze.call_args_list)

    assert "unpkg.com" not in page.text
    assert "/static/leaflet/leaflet.css" in page.text
    assert "/static/leaflet/leaflet.js" in page.text
    assert "OpenStreetMap" in page.text
    for asset in (
        "leaflet.css",
        "leaflet.js",
        "images/layers.png",
        "images/layers-2x.png",
        "images/marker-icon.png",
        "images/marker-icon-2x.png",
        "images/marker-shadow.png",
    ):
        assert client.get(f"/static/leaflet/{asset}").status_code == 200


def test_login_only_uses_masked_prompt():
    runner = CliRunner()
    with (
        patch("retraceit.cli.PersonalKeyProvider") as provider,
        patch("retraceit.cli.typer.prompt", return_value="synthetic-key") as prompt,
    ):
        result = runner.invoke(app, ["login"])
        assert result.exit_code == 0, result.output
        assert prompt.call_args.kwargs["hide_input"] is True
        provider.return_value.store_api_key.assert_called_once_with("synthetic-key")

        rejected = runner.invoke(app, ["login", "--api-key", "synthetic-key"])
        assert rejected.exit_code != 0


@pytest.mark.parametrize("host", ["0.0.0.0", "192.168.1.10", "::", "example.com"])
def test_serve_refuses_nonlocal_host(host: str):
    with patch("uvicorn.run") as run:
        result = CliRunner().invoke(app, ["serve", "--host", host])
    assert result.exit_code != 0
    assert "127.0.0.1" in result.output and "localhost" in result.output
    run.assert_not_called()


@pytest.mark.parametrize("host", ["127.0.0.1", "localhost"])
def test_serve_allows_local_host(host: str, tmp_path: Path):
    with patch("uvicorn.run") as run, patch("retraceit.web.app.create_app"):
        result = CliRunner().invoke(app, ["serve", "--host", host])
    assert result.exit_code == 0, result.output
    assert run.call_args.kwargs["host"] == host
