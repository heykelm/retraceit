"""Run the benchmark described by a manifest and write results, report and figures."""

from __future__ import annotations

import json
from pathlib import Path

from retraceit.bench.fields import preserved_fields
from retraceit.bench.manifest import ActivitySpec, Manifest, SourceSpec, load_manifest
from retraceit.bench.metrics import (
    SOURCES,
    detected_jump_ranges,
    error_pct,
    match_jumps,
    median_abs,
    ratio,
)
from retraceit.bench.sources import SourceValues, file_values, fit_values, run_retraceit

MAX_SHOWCASE = 3


def _external(spec: SourceSpec) -> SourceValues:
    values = SourceValues()
    if spec.file is not None:
        values = file_values(spec.file)
        values.origin = f"file:{spec.file.name}"
    if spec.distance_m is not None or spec.ascent_m is not None:
        if spec.distance_m is not None:
            values.distance_m = spec.distance_m
        if spec.ascent_m is not None:
            values.ascent_m = spec.ascent_m
        values.origin = "manual" if spec.file is None else values.origin + "+manual"
    return values


def _round(v: float | None) -> float | None:
    return None if v is None else round(float(v), 1)


def evaluate_activity(
    spec: ActivitySpec, work_dir: Path, dem: str | None = None
) -> tuple[dict, object]:
    raw = fit_values(spec.raw)
    dem_elevs = None
    if dem in ("open-elevation", "copernicus"):
        from retraceit.config import AppConfig
        from retraceit.correct.dem import sample_elevation
        from retraceit.fit import read_fit

        df = read_fit(spec.raw)
        dem_elevs = sample_elevation(
            df["lat"].astype(float).tolist(),
            df["lon"].astype(float).tolist(),
            source=dem,  # type: ignore[arg-type]
            cache_dir=AppConfig().dem_cache_dir,
        )
    fixed_path = work_dir / "fixed" / f"{spec.id}.fixed.fit"
    rt = run_retraceit(spec.id, spec.raw, fixed_path, sport=spec.sport, dem_elevations=dem_elevs)
    strava = _external(spec.strava)
    garmin = _external(spec.garmin)

    values = {
        "raw": (raw.distance_m, raw.ascent_m),
        "strava": (strava.distance_m, strava.ascent_m),
        "garmin": (garmin.distance_m, garmin.ascent_m),
        "retraceit": (rt.values.distance_m, rt.values.ascent_m),
    }
    sources = {}
    for name in SOURCES:
        dist, asc = values[name]
        sources[name] = {
            "distance_m": _round(dist),
            "ascent_m": _round(asc),
            "distance_error_pct": error_pct(dist, spec.ref_distance_m),
            "ascent_error_pct": error_pct(asc, spec.ref_ascent_m),
        }
    sources["strava"]["origin"] = strava.origin
    sources["garmin"]["origin"] = garmin.origin
    sources["raw"]["origin"] = "fit"
    sources["retraceit"]["origin"] = "fixed fit"

    detected = detected_jump_ranges(rt.raw_df, rt.report.anomalies)
    jumps = match_jumps(detected, spec.annotated_jumps)
    jumps["detected_ranges"] = [[s.isoformat(), e.isoformat()] for s, e in detected]
    jumps["annotated_ranges"] = [[s.isoformat(), e.isoformat()] for s, e in spec.annotated_jumps]

    result = {
        "id": spec.id,
        "sport": spec.sport,
        "category": spec.category,
        "showcase": spec.showcase,
        "notes": spec.notes,
        "reference": {
            "distance_m": _round(spec.ref_distance_m),
            "ascent_m": _round(spec.ref_ascent_m),
            "track_laps": spec.track_laps,
        },
        "sources": sources,
        "jumps": jumps,
        "fit_fields": preserved_fields(spec.raw, fixed_path),
        "reliability_score": rt.report.reliability_score,
    }
    return result, rt


def aggregate(results: list[dict]) -> dict:
    agg: dict = {"activities": len(results), "sources": {}}
    for name in SOURCES:
        agg["sources"][name] = {
            "median_abs_distance_error_pct": median_abs(
                [r["sources"][name]["distance_error_pct"] for r in results]
            ),
            "median_abs_ascent_error_pct": median_abs(
                [r["sources"][name]["ascent_error_pct"] for r in results]
            ),
            "distance_n": sum(
                r["sources"][name]["distance_error_pct"] is not None for r in results
            ),
            "ascent_n": sum(r["sources"][name]["ascent_error_pct"] is not None for r in results),
        }
    tp = sum(r["jumps"]["true_positives"] for r in results)
    fp = sum(r["jumps"]["false_positives"] for r in results)
    missed = sum(r["jumps"]["missed"] for r in results)
    fracs = [
        r["fit_fields"]["fraction"] for r in results if r["fit_fields"]["fraction"] is not None
    ]
    agg["jumps"] = {
        "annotated": sum(r["jumps"]["annotated"] for r in results),
        "detected": sum(r["jumps"]["detected"] for r in results),
        "true_positives": tp,
        "false_positives": fp,
        "missed": missed,
        "precision": ratio(tp, tp + fp),
        "recall": ratio(tp, tp + missed),
    }
    agg["fit_fields_preserved_mean"] = round(sum(fracs) / len(fracs), 4) if fracs else None
    return agg


def run_benchmark(
    manifest_path: Path,
    out_dir: Path,
    *,
    dem: str | None = None,
    plots: bool = True,
) -> dict:
    from retraceit.bench.report import write_report

    manifest: Manifest = load_manifest(Path(manifest_path))
    out_dir = Path(out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)

    results = []
    runs = {}
    for spec in manifest.activities:
        res, rt = evaluate_activity(spec, out_dir, dem)
        results.append(res)
        runs[spec.id] = rt

    figures: dict[str, list[str]] = {}
    if plots:
        from retraceit.bench.plots import plot_altitude, plot_map

        label = " (données synthétiques)" if manifest.synthetic else ""
        showcase = [s for s in manifest.activities if s.showcase][:MAX_SHOWCASE]
        for spec in showcase:
            rt = runs[spec.id]
            fig_dir = out_dir / "figures"
            fig_dir.mkdir(exist_ok=True)
            m = plot_map(spec.id, rt.raw_df, rt.fixed_df, fig_dir / f"{spec.id}_map.png", label)
            a = plot_altitude(
                spec.id,
                rt.raw_df,
                rt.fixed_df,
                rt.dem,
                fig_dir / f"{spec.id}_altitude.png",
                label,
            )
            figures[spec.id] = [str(m.relative_to(out_dir)), str(a.relative_to(out_dir))]

    payload = {
        "manifest": manifest.path.name,
        "synthetic": manifest.synthetic,
        "description": manifest.description,
        "dem": dem or "none",
        "activities": results,
        "aggregate": aggregate(results),
        "figures": figures,
    }
    (out_dir / "results.json").write_text(
        json.dumps(payload, indent=2, ensure_ascii=False), encoding="utf-8"
    )
    write_report(payload, out_dir / "REPORT.md")
    return payload
