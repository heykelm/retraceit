"""Typer CLI entry point for RetraceIt."""

from __future__ import annotations

from pathlib import Path
from typing import Annotated

import typer

from retraceit import storage
from retraceit.analysis.altitude import compute_elevation_gain
from retraceit.analysis.report import analyze_records
from retraceit.auth import AuthError, PersonalKeyProvider
from retraceit.config import GARMIN_PERSONAL_API_KEY_PAGE_URL, AppConfig
from retraceit.correct.dem import sample_elevation
from retraceit.correct.elevation import recalibrate_elevation
from retraceit.correct.trajectory import repair_trajectory
from retraceit.fit import read_fit, write_fit
from retraceit.garmin import GarminClient, sync_activities
from retraceit.garmin.wellness import sync_wellness

app = typer.Typer(
    name="retraceit",
    help="Local-first tool to sync, analyze, and fix Garmin FIT activities.",
    no_args_is_help=True,
)


def _resolve_fit_path(target: str, config: AppConfig) -> tuple[str, Path]:
    candidate = Path(target)
    if candidate.is_file():
        return candidate.stem, candidate
    managed = config.activities_dir / f"{target}.fit"
    if managed.is_file():
        return target, managed
    typer.echo(f"Fichier FIT introuvable : {target}", err=True)
    raise typer.Exit(code=1)


@app.command()
def login() -> None:
    """Save your Garmin Personal API key in the OS keyring."""
    key = typer.prompt(
        f"Garmin Personal API key ({GARMIN_PERSONAL_API_KEY_PAGE_URL})",
        hide_input=True,
    )
    provider = PersonalKeyProvider()
    try:
        provider.store_api_key(key)
    except AuthError as exc:
        typer.echo(str(exc), err=True)
        raise typer.Exit(code=1) from exc
    typer.echo("Clé API enregistrée dans le trousseau du système.")


@app.command()
def sync(
    since: str | None = typer.Option(
        None,
        "--since",
        help="ISO start date (e.g. 2026-12-01).",
    ),
    activity_type: str | None = typer.Option(
        None,
        "--type",
        help="Optional activity type filter (e.g. running, cycling).",
    ),
    limit: int = typer.Option(50, "--limit", help="Maximum number of activities per page."),
    fetch_all: bool = typer.Option(False, "--all", help="Paginate through all activities."),
) -> None:
    """Download new Garmin FIT activities."""
    config = AppConfig()
    client = GarminClient(PersonalKeyProvider(config.token_refresh_margin_seconds))
    try:
        synced = sync_activities(
            client,
            config,
            since=since,
            activity_type=activity_type,
            limit=limit,
            fetch_all=fetch_all,
        )
    except AuthError as exc:
        typer.echo(str(exc), err=True)
        raise typer.Exit(code=1) from exc
    typer.echo(f"{len(synced)} nouvelle(s) activité(s) téléchargée(s).")


@app.command(name="sync-wellness")
def sync_wellness_cmd(
    days: int = typer.Option(30, "--days", help="Number of days to sync (sleep, HR, HRV, stress)."),
) -> None:
    """Sync daily Garmin wellness metrics into SQLite."""
    config = AppConfig()
    client = GarminClient(PersonalKeyProvider(config.token_refresh_margin_seconds))
    count = sync_wellness(client, config, days=days)
    typer.echo(f"{count} jour(s) de données Santé & Récupération synchronisés.")


@app.command(name="list")
def list_cmd() -> None:
    """List locally indexed activities."""
    config = AppConfig()
    rows = storage.list_activities(config.db_path)
    if not rows:
        typer.echo("Aucune activité locale.")
        return
    for row in rows:
        score = row.get("reliability_score")
        score_str = f"{score}/100" if score is not None else "—"
        typer.echo(
            f"{row['id']} | {row.get('sport') or '?'} | "
            f"{row.get('started_at') or '?'} | score={score_str}"
        )


@app.command()
def analyze(
    target: str = typer.Argument(..., help="Activity ID or path to a local .fit file."),
    json_output: bool = typer.Option(False, "--json", help="Print full JSON report."),
) -> None:
    """Analyze a FIT activity without modifying it."""
    config = AppConfig()
    activity_id, fit_path = _resolve_fit_path(target, config)
    df = read_fit(fit_path)
    report = analyze_records(activity_id, df, config.thresholds_for(df.attrs.get("sport")))
    storage.upsert_activity(
        config.db_path,
        activity_id=activity_id,
        fit_path=str(fit_path),
        reliability_score=report.reliability_score,
    )
    if json_output:
        typer.echo(report.to_json())
        return
    typer.echo(
        f"Activité {activity_id} — Score de fiabilité : {report.reliability_score}/100\n"
        f"Points : {report.record_count} | Distance : {report.distance_before_m / 1000:.2f} km | "
        f"D+ : {report.elevation_gain_before_m:.0f} m | Anomalies : {len(report.anomalies)}"
    )
    for anomaly in report.anomalies:
        typer.echo(
            f"  [{anomaly.kind}] #{anomaly.start_index}-{anomaly.end_index} "
            f"(sévérité {anomaly.severity:.2f}) : {anomaly.message}"
        )


@app.command()
def fix(
    target: str = typer.Argument(..., help="Activity ID or path to a local .fit file."),
    output: Annotated[Path | None, typer.Option("--output", "-o", help="Output FIT file path.")] = None,
    dem: str = typer.Option(
        "none",
        "--dem",
        help="Optional DEM source: none, copernicus (local tiles), or open-elevation.",
    ),
) -> None:
    """Repair trajectory/elevation anomalies and write a new FIT file."""
    config = AppConfig()
    activity_id, fit_path = _resolve_fit_path(target, config)
    out_path = output or fit_path.with_name(f"{fit_path.stem}.fixed.fit")

    df = read_fit(fit_path)
    report = analyze_records(activity_id, df, config.thresholds_for(df.attrs.get("sport")))
    dem_elevs = None
    if dem in ("copernicus", "open-elevation"):
        if dem == "open-elevation":
            typer.echo("Attention : les coordonnées GPS seront envoyées à api.open-elevation.com.")
        dem_elevs = sample_elevation(
            df["lat"].astype(float).tolist(),
            df["lon"].astype(float).tolist(),
            source=dem,  # type: ignore[arg-type]
            cache_dir=config.dem_cache_dir,
        )
    elif dem != "none":
        raise typer.BadParameter(
            "Valeurs acceptées : none, copernicus, open-elevation.",
            param_hint="--dem",
        )
    fixed_df = recalibrate_elevation(
        repair_trajectory(df, report.anomalies),
        dem_elevations=dem_elevs,
    )
    write_fit(fixed_df, fit_path, out_path)

    dist_after = float(fixed_df["distance"].dropna().max()) if len(fixed_df) else 0.0
    elev_after = compute_elevation_gain(fixed_df["altitude"].to_numpy(dtype=float))
    report_after = analyze_records(activity_id, fixed_df, config.thresholds_for(df.attrs.get("sport")))
    storage.upsert_activity(
        config.db_path,
        activity_id=activity_id,
        fit_path=str(fit_path),
        reliability_score=report_after.reliability_score,
    )
    typer.echo(
        f"FIT corrigé écrit : {out_path}\n"
        f"Score : {report.reliability_score}/100 -> {report_after.reliability_score}/100 | "
        f"Distance : {report.distance_before_m / 1000:.2f} -> {dist_after / 1000:.2f} km | "
        f"D+ : {report.elevation_gain_before_m:.0f} -> {elev_after:.0f} m"
    )


@app.command()
def serve(
    host: str = typer.Option("127.0.0.1", "--host", help="Bind host (local only)."),
    port: int = typer.Option(8765, "--port", help="Bind port."),
) -> None:
    """Start the local web UI facade."""
    if host not in ("127.0.0.1", "localhost"):
        raise typer.BadParameter(
            f"Hôte refusé : {host}. Seuls 127.0.0.1 et localhost sont autorisés.",
            param_hint="--host",
        )
    import uvicorn

    from retraceit.web.app import create_app

    uvicorn.run(create_app(), host=host, port=port)


bench_app = typer.Typer(help="Reproducible accuracy benchmark.", no_args_is_help=True)
app.add_typer(bench_app, name="bench")


@bench_app.command(name="run")
def bench_run(
    manifest: Annotated[Path, typer.Option("--manifest", help="Benchmark manifest (YAML).")] = Path(
        "benchmarks/manifest.yaml"
    ),
    out: Annotated[
        Path, typer.Option("--out", help="Output directory for results, report and figures.")
    ] = Path("benchmarks/results"),
    dem: str = typer.Option(
        "none",
        "--dem",
        help="DEM source: none (default), copernicus (local tiles), or open-elevation (sends GPS online).",
    ),
) -> None:
    """Compare raw watch, Strava, Garmin and RetraceIt against reference values."""
    if dem not in ("none", "copernicus", "open-elevation"):
        raise typer.BadParameter(
            "Valeurs acceptées : none, copernicus, open-elevation.", param_hint="--dem"
        )
    if dem == "open-elevation":
        typer.echo("Attention : les coordonnées GPS seront envoyées à api.open-elevation.com.")
    from retraceit.bench.manifest import ManifestError
    from retraceit.bench.runner import run_benchmark

    try:
        payload = run_benchmark(manifest, out, dem=None if dem == "none" else dem)
    except (ManifestError, RuntimeError) as exc:
        typer.echo(str(exc), err=True)
        raise typer.Exit(code=1) from exc
    agg = payload["aggregate"]
    if payload["synthetic"]:
        typer.echo("Données synthétiques : résultats de démonstration uniquement.")
    typer.echo(f"{agg['activities']} activité(s) évaluée(s).")
    for name, s in agg["sources"].items():
        d = s["median_abs_distance_error_pct"]
        a = s["median_abs_ascent_error_pct"]
        typer.echo(
            f"  {name:<9} erreur distance médiane : {'n/a' if d is None else f'{d:.2f} %'} | "
            f"erreur D+ médiane : {'n/a' if a is None else f'{a:.2f} %'}"
        )
    j = agg["jumps"]
    typer.echo(
        f"  sauts : {j['true_positives']}/{j['annotated']} annotés retrouvés, "
        f"{j['false_positives']} fausse(s) alerte(s), {j['missed']} manqué(s)"
    )
    typer.echo(f"Résultats : {out / 'results.json'} et {out / 'REPORT.md'}")



if __name__ == "__main__":
    app()
