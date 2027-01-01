"""Local FastAPI web UI facade for RetraceIt (binds to 127.0.0.1 only)."""

import re
from pathlib import Path

import httpx
import numpy as np
from fastapi import FastAPI, HTTPException, Query, Request
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles
from fastapi.templating import Jinja2Templates

from retraceit import storage
from retraceit.analysis.altitude import compute_elevation_gain
from retraceit.analysis.report import analyze_records
from retraceit.analysis.summary import build_diff_summary, extract_fit_details
from retraceit.config import GARMIN_PERSONAL_API_KEY_PAGE_URL, AppConfig
from retraceit.correct.dem import sample_elevation
from retraceit.correct.elevation import recalibrate_elevation
from retraceit.correct.trajectory import repair_trajectory
from retraceit.fit import read_fit, write_fit
from retraceit.physiology import compute_wellness_audit

WEB_DIR = Path(__file__).parent
TEMPLATES_DIR = WEB_DIR / "templates"
STATIC_DIR = WEB_DIR / "static"
_SAFE_ACTIVITY_ID_RE = re.compile(r"^[A-Za-z0-9_-]+$")


def _validate_activity_id(activity_id: str) -> str:
    if not _SAFE_ACTIVITY_ID_RE.match(activity_id):
        raise HTTPException(status_code=400, detail="Identifiant d'activité invalide.")
    return activity_id


def _downsample_indices(length: int, max_points: int = 350) -> list[int]:
    if length <= max_points:
        return list(range(length))
    return [round(i * (length - 1) / (max_points - 1)) for i in range(max_points)]


def _extract_coords(df, indices: list[int]) -> list[list[float]]:
    coords: list[list[float]] = []
    for idx in indices:
        lat = df["lat"].iloc[idx]
        lon = df["lon"].iloc[idx]
        if lat is not None and lon is not None and np.isfinite(lat) and np.isfinite(lon):
            coords.append([round(float(lat), 6), round(float(lon), 6)])
    return coords


def _extract_series(df, indices: list[int], column: str) -> list[list[float]]:
    points: list[list[float]] = []
    if column not in df:
        return points
    for idx in indices:
        dist = df["distance"].iloc[idx]
        val = df[column].iloc[idx]
        if dist is not None and val is not None and np.isfinite(dist) and np.isfinite(val):
            points.append([round(float(dist) / 1000.0, 3), round(float(val), 2)])
    return points


def _extract_pace_series(df, indices: list[int]) -> list[list[float]]:
    """Extract pace in min/km (clamped to plausible running range 2.5–12 min/km)."""
    points: list[list[float]] = []
    if "speed" not in df:
        return points
    for idx in indices:
        dist = df["distance"].iloc[idx]
        spd = df["speed"].iloc[idx]
        if dist is not None and spd is not None and np.isfinite(dist) and np.isfinite(spd) and spd > 1.2:
            pace_min_km = (1000.0 / float(spd)) / 60.0
            if 2.5 <= pace_min_km <= 12.0:
                points.append([round(float(dist) / 1000.0, 3), round(pace_min_km, 2)])
    return points


def _maybe_load_dem(df, config: AppConfig, dem_param: str | None) -> tuple[list[float] | None, float | None]:
    """Load a DEM only when the user explicitly requests Copernicus or Open-Elevation."""
    if dem_param not in ("copernicus", "open-elevation") or len(df) == 0:
        return None, None
    try:
        dem = sample_elevation(
            df["lat"].astype(float).tolist(),
            df["lon"].astype(float).tolist(),
            source=dem_param,  # type: ignore[arg-type]
            cache_dir=config.dem_cache_dir,
        )
        alt = df["altitude"].to_numpy(dtype=float)
        dem_arr = np.asarray(dem, dtype=float)
        valid = np.isfinite(alt) & np.isfinite(dem_arr)
        corr: float | None = None
        if np.sum(valid) > 2 and np.std(alt[valid]) > 0 and np.std(dem_arr[valid]) > 0:
            raw_corr = float(np.corrcoef(alt[valid], dem_arr[valid])[0, 1])
            corr = raw_corr if np.isfinite(raw_corr) else None
        return dem, corr
    except (OSError, ValueError, TypeError, RuntimeError, httpx.HTTPError):
        return None, None


def create_app(config: AppConfig | None = None) -> FastAPI:
    """Create the FastAPI application without duplicating core business logic."""
    cfg = config or AppConfig()
    app = FastAPI(title="RetraceIt", docs_url=None, redoc_url=None)
    app.mount("/static", StaticFiles(directory=STATIC_DIR), name="static")
    templates = Jinja2Templates(directory=TEMPLATES_DIR)

    def _find_activity(activity_id: str) -> tuple[Path, str | None]:
        safe_id = _validate_activity_id(activity_id)
        base_dir = cfg.activities_dir.resolve()
        rows = storage.list_activities(cfg.db_path)
        for row in rows:
            if str(row["id"]) == safe_id and row.get("fit_path"):
                path = Path(str(row["fit_path"])).resolve()
                if path.is_relative_to(base_dir) and path.is_file():
                    name = str(row["name"]) if row.get("name") else None
                    return path, name
        fallback = (cfg.activities_dir / f"{safe_id}.fit").resolve()
        if fallback.is_relative_to(base_dir) and fallback.is_file():
            return fallback, None
        raise HTTPException(status_code=404, detail="Activité FIT introuvable.")

    @app.get("/")
    def index(request: Request):
        activities = storage.list_activities(cfg.db_path)
        by_sport: dict[str, list[int]] = {}
        indoor_sports = {"hiit", "breathwork", "strength_training", "yoga", "pilates", "indoor_cardio"}
        indoor_scores: list[int] = []
        outdoor_scores: list[int] = []
        low_count = 0

        for act in activities:
            score = act.get("reliability_score")
            if score is None:
                continue
            s = int(score)
            sport = str(act.get("sport") or "autre")
            by_sport.setdefault(sport, []).append(s)
            if s < 60:
                low_count += 1
            if sport in indoor_sports:
                indoor_scores.append(s)
            else:
                outdoor_scores.append(s)

        sport_stats = sorted(
            [
                {
                    "sport": sport,
                    "count": len(scores),
                    "avg": round(sum(scores) / len(scores), 1),
                    "low": sum(1 for sc in scores if sc < 60),
                }
                for sport, scores in by_sport.items()
            ],
            key=lambda item: -item["count"],
        )
        audit_overview = {
            "total": len(activities),
            "analyzed": len(indoor_scores) + len(outdoor_scores),
            "low_count": low_count,
            "indoor_avg": round(sum(indoor_scores) / len(indoor_scores), 1) if indoor_scores else None,
            "outdoor_avg": round(sum(outdoor_scores) / len(outdoor_scores), 1) if outdoor_scores else None,
            "sports": sport_stats,
        }
        return templates.TemplateResponse(
            request,
            "index.html",
            {
                "activities": activities,
                "audit_overview": audit_overview,
                "garmin_key_url": GARMIN_PERSONAL_API_KEY_PAGE_URL,
                "active_nav": "activities",
            },
        )

    @app.get("/wellness")
    def wellness(request: Request, days: int = Query(90, ge=1, le=365)):
        rows = storage.list_wellness(cfg.db_path, limit=days)
        audit = compute_wellness_audit(rows)
        chrono = list(reversed(rows))
        chart_series = {
            "hrv": [[r["date"], r.get("hrv_avg_ms")] for r in chrono],
            "rhr": [[r["date"], r.get("rhr_bpm")] for r in chrono],
            "sleep": [
                [r["date"], round(r["sleep_seconds"] / 3600.0, 2) if r.get("sleep_seconds") else None]
                for r in chrono
            ],
        }
        return templates.TemplateResponse(
            request,
            "wellness.html",
            {
                "rows": rows,
                "audit": audit,
                "chart_series": chart_series,
                "active_nav": "wellness",
            },
        )

    @app.get("/activities/{activity_id}")
    def activity_detail(request: Request, activity_id: str, dem: str | None = None):
        safe_id = _validate_activity_id(activity_id)
        fit_path, activity_name = _find_activity(safe_id)
        df = read_fit(fit_path)
        details = extract_fit_details(fit_path)
        report_before = analyze_records(safe_id, df, cfg.thresholds_for(df.attrs.get("sport")))

        dem_elevs, baro_dem_corr = _maybe_load_dem(df, cfg, dem)
        fixed_df = recalibrate_elevation(
            repair_trajectory(df, report_before.anomalies),
            dem_elevations=dem_elevs,
        )
        report_after = analyze_records(safe_id, fixed_df, cfg.thresholds_for(df.attrs.get("sport")))

        report_before.distance_after_m = round(
            float(fixed_df["distance"].dropna().max()) if len(fixed_df) and fixed_df["distance"].notna().any() else 0.0,
            1,
        )
        report_before.elevation_gain_after_m = round(
            compute_elevation_gain(fixed_df["altitude"].to_numpy(dtype=float)), 1
        )
        storage.upsert_activity(
            cfg.db_path,
            activity_id=safe_id,
            fit_path=str(fit_path),
            reliability_score=report_after.reliability_score if dem_elevs else report_before.reliability_score,
        )

        diff = build_diff_summary(
            df,
            fixed_df,
            score_before=report_before.reliability_score,
            score_after=report_after.reliability_score,
            anomalies_before=len(report_before.anomalies),
            anomalies_after=len(report_after.anomalies),
            dem_used=dem_elevs is not None,
            baro_dem_corr=baro_dem_corr,
            garmin_ascent_m=details.session_ascent_m,
        )

        indices = _downsample_indices(len(df), max_points=350)
        anomaly_markers = []
        for anomaly in report_before.anomalies:
            idx = min(max(0, anomaly.start_index), max(0, len(df) - 1))
            if len(df) > 0:
                lat = df["lat"].iloc[idx]
                lon = df["lon"].iloc[idx]
                if lat is not None and lon is not None and np.isfinite(lat) and np.isfinite(lon):
                    anomaly_markers.append(
                        {
                            "lat": round(float(lat), 6),
                            "lon": round(float(lon), 6),
                            "kind": anomaly.kind,
                            "message": anomaly.message,
                        }
                    )

        return templates.TemplateResponse(
            request,
            "activity.html",
            {
                "activity_id": activity_id,
                "activity_name": activity_name,
                "active_nav": "activities",
                "report": report_before,
                "report_after": report_after,
                "details": details,
                "diff": diff,
                "dem_used": dem_elevs is not None,
                "dem_source": dem if dem_elevs is not None else None,
                "coords_before": _extract_coords(df, indices),
                "coords_after": _extract_coords(fixed_df, indices),
                "profile_before": _extract_series(df, indices, "altitude"),
                "profile_after": _extract_series(fixed_df, indices, "altitude"),
                "pace_series": _extract_pace_series(fixed_df, indices),
                "hr_series": _extract_series(df, indices, "heart_rate"),
                "cadence_series": _extract_series(df, indices, "cadence"),
                "power_series": _extract_series(df, indices, "power"),
                "anomaly_markers": anomaly_markers,
            },
        )

    @app.get("/activities/{activity_id}/download")
    def download_fixed_fit(activity_id: str, dem: str | None = None):
        safe_id = _validate_activity_id(activity_id)
        fit_path, _ = _find_activity(safe_id)
        out_path = (cfg.activities_dir / f"{safe_id}.fixed.fit").resolve()
        if not out_path.is_relative_to(cfg.activities_dir.resolve()):
            raise HTTPException(status_code=400, detail="Chemin de sortie invalide.")
        df = read_fit(fit_path)
        report = analyze_records(safe_id, df, cfg.thresholds_for(df.attrs.get("sport")))
        dem_elevs, _ = _maybe_load_dem(df, cfg, dem)
        fixed_df = recalibrate_elevation(
            repair_trajectory(df, report.anomalies),
            dem_elevations=dem_elevs,
        )
        write_fit(fixed_df, fit_path, out_path)
        return FileResponse(
            out_path,
            media_type="application/octet-stream",
            filename=f"{safe_id}.fixed.fit",
        )

    @app.get("/health")
    def health() -> dict[str, str]:
        return {"status": "ok"}

    return app
