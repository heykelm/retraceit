"""End-to-end benchmark tests on synthetic data only."""

from __future__ import annotations

import importlib.util
import json
from pathlib import Path

import pandas as pd
import pytest
from typer.testing import CliRunner

from retraceit.analysis.altitude import compute_elevation_gain
from retraceit.bench.manifest import ManifestError, load_manifest
from retraceit.bench.metrics import match_jumps
from retraceit.bench.runner import run_benchmark
from retraceit.bench.sources import xml_values
from retraceit.cli import app

ROOT = Path(__file__).resolve().parents[1]
FIXTURES = ROOT / "tests" / "fixtures"

_spec = importlib.util.spec_from_file_location("generate_fixture", FIXTURES / "generate_fixture.py")
generator = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(generator)

MANIFEST = """
synthetic: true
activities:
  - id: track-synth
    sport: running
    category: track
    reference:
      track_laps: 5
      ascent_m: 20
    annotated_jumps:
      - ["2020-01-01T00:02:29Z", "2020-01-01T00:02:31Z"]
      - ["2020-01-01T00:05:49Z", "2020-01-01T00:05:51Z"]
    strava:
      distance_m: 2008.0
      ascent_m: 19.0
    garmin:
      distance_m: 2015.0
      ascent_m: 21.0
    showcase: true
  - id: run-synth
    sport: running
    category: city
    reference:
      distance_m: 120.0
    annotated_jumps:
      - ["2020-01-01T00:00:09Z", "2020-01-01T00:00:11Z"]
"""


@pytest.fixture
def bench_dir(tmp_path: Path) -> Path:
    data = tmp_path / "data"
    generator.generate_track(data / "track-synth" / "raw.fit")
    generator.generate(data / "run-synth" / "raw.fit")
    (tmp_path / "manifest.yaml").write_text(MANIFEST, encoding="utf-8")
    return tmp_path


def test_benchmark_end_to_end(bench_dir: Path) -> None:
    out = bench_dir / "results"
    payload = run_benchmark(bench_dir / "manifest.yaml", out)
    track, run = payload["activities"]

    # Track: reference = 5 x 400 m; device distance is 1 % long.
    assert track["reference"]["distance_m"] == 2000.0
    src = track["sources"]
    assert src["raw"]["distance_m"] == pytest.approx(2020.0)
    assert src["raw"]["distance_error_pct"] == pytest.approx(1.0)
    assert src["strava"]["distance_error_pct"] == pytest.approx(0.4)
    assert src["strava"]["ascent_error_pct"] == pytest.approx(-5.0)
    assert src["garmin"]["distance_error_pct"] == pytest.approx(0.75)
    assert src["garmin"]["ascent_error_pct"] == pytest.approx(5.0)
    assert src["raw"]["ascent_error_pct"] == pytest.approx(0.0)
    # RetraceIt removes the jumps, so its distance gets close to the true 2000 m.
    assert abs(src["retraceit"]["distance_error_pct"]) < 1.0

    j = track["jumps"]
    assert (j["detected"], j["annotated"]) == (2, 2)
    assert (j["true_positives"], j["false_positives"], j["missed"]) == (2, 0, 0)
    assert track["fit_fields"]["fraction"] == 1.0
    assert track["fit_fields"]["record_fraction"] == 1.0
    assert (out / "fixed" / "track-synth.fixed.fit").is_file()

    assert run["jumps"]["true_positives"] == 1
    assert run["sources"]["strava"]["distance_error_pct"] is None
    assert run["sources"]["garmin"]["ascent_error_pct"] is None

    agg = payload["aggregate"]
    assert agg["activities"] == 2
    assert agg["sources"]["strava"]["median_abs_distance_error_pct"] == pytest.approx(0.4)
    assert agg["sources"]["garmin"]["median_abs_distance_error_pct"] == pytest.approx(0.75)
    assert agg["sources"]["raw"]["median_abs_distance_error_pct"] == pytest.approx(
        (1.0 + abs(run["sources"]["raw"]["distance_error_pct"])) / 2
    )
    assert agg["jumps"]["precision"] == 1.0
    assert agg["jumps"]["recall"] == 1.0
    assert agg["fit_fields_preserved_mean"] == 1.0

    saved = json.loads((out / "results.json").read_text(encoding="utf-8"))
    assert saved["synthetic"] is True
    report = (out / "REPORT.md").read_text(encoding="utf-8")
    assert "Données synthétiques" in report
    assert "| Mesure | Montre brute | Strava corrigé | Garmin corrigé | RetraceIt |" in report
    assert "## Limites" in report
    for name in ("track-synth_map.png", "track-synth_altitude.png"):
        assert (out / "figures" / name).stat().st_size > 1000


def test_cli_demo_manifest(tmp_path: Path) -> None:
    result = CliRunner().invoke(
        app,
        [
            "bench",
            "run",
            "--manifest",
            str(ROOT / "benchmarks" / "manifest.demo.yaml"),
            "--out",
            str(tmp_path / "demo"),
        ],
    )
    assert result.exit_code == 0, result.output
    assert "synthétiques" in result.output
    assert (tmp_path / "demo" / "REPORT.md").is_file()


def test_strava_gpx_export(bench_dir: Path) -> None:
    folder = bench_dir / "data" / "track-synth"
    pts = [
        f'<trkpt lat="{10.0 + i * 0.0009:.6f}" lon="20.0">'
        f"<ele>{100 + (i % 2)}</ele><time>2020-01-01T00:00:{i:02d}Z</time></trkpt>"
        for i in range(11)
    ]
    (folder / "strava.gpx").write_text(
        '<?xml version="1.0"?><gpx xmlns="http://www.topografix.com/GPX/1/1"><trk><trkseg>'
        + "".join(pts)
        + "</trkseg></trk></gpx>",
        encoding="utf-8",
    )
    manifest = bench_dir / "manifest.yaml"
    manifest.write_text(
        MANIFEST.replace("    strava:\n      distance_m: 2008.0\n      ascent_m: 19.0\n", ""),
        encoding="utf-8",
    )
    payload = run_benchmark(manifest, bench_dir / "results", plots=False)
    strava = payload["activities"][0]["sources"]["strava"]
    assert strava["origin"] == "file:strava.gpx"
    # 10 steps of 0.0009 degree of latitude ~ 995.5 m.
    assert strava["distance_m"] == pytest.approx(995.5, abs=1.0)
    # Canonical benchmark D+ uses 3.0 m hysteresis, so ±1 m oscillation noise is filtered to 0 m.
    assert strava["ascent_m"] == pytest.approx(0.0)
    # Raw cumulative gain (min_step_m=0.0) is still tracked separately on SourceValues.
    parsed = xml_values(folder / "strava.gpx")
    assert parsed.ascent_m == pytest.approx(0.0)
    assert parsed.raw_ascent_m == pytest.approx(5.0)


def _write_gpx(path: Path, elevations: list[float]) -> None:
    pts = [
        f'<trkpt lat="{10.0 + i * 0.0009:.6f}" lon="20.0">'
        f"<ele>{ele}</ele><time>2020-01-01T00:00:{i:02d}Z</time></trkpt>"
        for i, ele in enumerate(elevations)
    ]
    path.write_text(
        '<?xml version="1.0"?><gpx xmlns="http://www.topografix.com/GPX/1/1"><trk><trkseg>'
        + "".join(pts)
        + "</trkseg></trk></gpx>",
        encoding="utf-8",
    )


def test_elevation_gain_oscillation_noise_vs_raw(tmp_path: Path) -> None:
    """±1 m oscillation noise is suppressed in filtered gain but counted in raw gain."""
    elevations = [100.0 + (i % 2) for i in range(11)]
    gpx = tmp_path / "noisy.gpx"
    _write_gpx(gpx, elevations)

    parsed = xml_values(gpx)
    assert parsed.ascent_m == pytest.approx(0.0)
    assert parsed.raw_ascent_m == pytest.approx(5.0)
    assert compute_elevation_gain(elevations) == pytest.approx(0.0)
    assert compute_elevation_gain(elevations, min_step_m=0.0) == pytest.approx(5.0)


def test_elevation_gain_steady_climb(tmp_path: Path) -> None:
    """A real steady climb is captured accurately by both filtered and raw gain."""
    elevations = [100.0 + i * 2.0 for i in range(7)]  # 100 -> 112 m (+12 m total)
    gpx = tmp_path / "climb.gpx"
    _write_gpx(gpx, elevations)

    parsed = xml_values(gpx)
    assert parsed.ascent_m == pytest.approx(12.0)
    assert parsed.raw_ascent_m == pytest.approx(12.0)
    assert compute_elevation_gain(elevations) == pytest.approx(12.0)
    assert compute_elevation_gain(elevations, min_step_m=0.0) == pytest.approx(12.0)


def test_missing_raw_file_is_reported(bench_dir: Path) -> None:
    (bench_dir / "data" / "track-synth" / "raw.fit").unlink()
    with pytest.raises(ManifestError, match="introuvable"):
        load_manifest(bench_dir / "manifest.yaml")


def test_jump_matching_counts() -> None:
    base = pd.Timestamp("2020-01-01T00:00:00Z")

    def t(s: int) -> pd.Timestamp:
        return base + pd.Timedelta(seconds=s)

    detected = [(t(10), t(12)), (t(50), t(52)), (t(80), t(81))]
    annotated = [(t(11), t(15)), (t(30), t(31))]
    assert match_jumps(detected, annotated) == {
        "detected": 3,
        "annotated": 2,
        "true_positives": 1,
        "false_positives": 2,
        "missed": 1,
    }


def test_benchmark_data_is_gitignored() -> None:
    ignore = (ROOT / ".gitignore").read_text(encoding="utf-8")
    assert "benchmarks/data/" in ignore
    assert "benchmarks/results/" in ignore
