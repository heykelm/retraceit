"""Full Garmin-equivalent activity summary extraction (Overview, Stats, Laps, Charts, Gear)."""

from __future__ import annotations

from dataclasses import dataclass, field
from pathlib import Path

import fitdecode
import numpy as np
import pandas as pd

from retraceit.analysis.altitude import compute_elevation_gain, compute_elevation_loss


def _get(frame: fitdecode.FitDataMessage, *names: str):
    for name in names:
        if frame.has_field(name):
            val = frame.get_value(name)
            if val is not None:
                return val
    return None


def _fmt_duration(seconds: float | None) -> str:
    if seconds is None or not np.isfinite(seconds) or seconds <= 0:
        return "—"
    total = round(seconds)
    h, rem = divmod(total, 3600)
    m, s = divmod(rem, 60)
    return f"{h}:{m:02d}:{s:02d}" if h else f"{m}:{s:02d}"


def _fmt_pace(speed_mps: float | None) -> str:
    if speed_mps is None or not np.isfinite(speed_mps) or speed_mps <= 0.1:
        return "—"
    sec_per_km = 1000.0 / float(speed_mps)
    m, s = divmod(round(sec_per_km), 60)
    return f"{m}:{s:02d} /km"


@dataclass
class LapSummary:
    index: int
    distance_km: float
    duration: str
    avg_pace: str
    avg_hr: int | None
    max_hr: int | None
    avg_cadence: int | None
    avg_power: int | None
    ascent_m: float | None
    descent_m: float | None


@dataclass
class GearItem:
    role: str
    manufacturer: str
    product: str
    serial: str | None = None
    software_version: str | None = None


@dataclass
class ActivityDetails:
    sport: str = "running"
    elapsed_time: str = "—"
    moving_time: str = "—"
    avg_pace: str = "—"
    best_pace: str = "—"
    avg_hr: int | None = None
    max_hr: int | None = None
    avg_cadence_spm: int | None = None
    max_cadence_spm: int | None = None
    avg_power_w: int | None = None
    max_power_w: int | None = None
    calories: int | None = None
    training_effect_aerobic: float | None = None
    training_effect_anaerobic: float | None = None
    avg_stride_m: float | None = None
    avg_vertical_osc_mm: float | None = None
    avg_vertical_ratio_pct: float | None = None
    avg_gct_ms: float | None = None
    avg_temp_c: float | None = None
    session_distance_m: float | None = None
    session_ascent_m: float | None = None
    session_descent_m: float | None = None
    laps: list[LapSummary] = field(default_factory=list)
    gear: list[GearItem] = field(default_factory=list)


def extract_fit_details(path: Path) -> ActivityDetails:
    """Extract session stats, laps, running dynamics, and device info from a FIT file."""
    details = ActivityDetails()
    seen_gear: set[tuple[str, str, str]] = set()
    lap_idx = 0

    gct_vals: list[float] = []
    vo_vals: list[float] = []
    vr_vals: list[float] = []
    stride_vals: list[float] = []
    temp_vals: list[float] = []

    with fitdecode.FitReader(path) as fit:
        for frame in fit:
            if not isinstance(frame, fitdecode.FitDataMessage):
                continue

            if frame.name == "session":
                sport = _get(frame, "sport")
                if sport is not None:
                    details.sport = str(sport)
                details.elapsed_time = _fmt_duration(_get(frame, "total_elapsed_time"))
                details.moving_time = _fmt_duration(
                    _get(frame, "total_timer_time", "total_moving_time")
                )
                details.avg_pace = _fmt_pace(_get(frame, "enhanced_avg_speed", "avg_speed"))
                details.best_pace = _fmt_pace(_get(frame, "enhanced_max_speed", "max_speed"))
                avg_hr = _get(frame, "avg_heart_rate")
                max_hr = _get(frame, "max_heart_rate")
                details.avg_hr = int(avg_hr) if avg_hr is not None else None
                details.max_hr = int(max_hr) if max_hr is not None else None

                avg_cad = _get(frame, "avg_running_cadence", "avg_cadence")
                max_cad = _get(frame, "max_running_cadence", "max_cadence")
                frac = _get(frame, "avg_fractional_cadence") or 0.0
                if avg_cad is not None:
                    spm = (float(avg_cad) + float(frac)) * (2.0 if "running" in details.sport else 1.0)
                    details.avg_cadence_spm = round(spm)
                if max_cad is not None:
                    details.max_cadence_spm = round(
                        float(max_cad) * (2.0 if "running" in details.sport else 1.0)
                    )

                avg_pwr = _get(frame, "avg_power")
                max_pwr = _get(frame, "max_power")
                details.avg_power_w = int(avg_pwr) if avg_pwr is not None else None
                details.max_power_w = int(max_pwr) if max_pwr is not None else None

                cal = _get(frame, "total_calories")
                details.calories = int(cal) if cal is not None else None
                te_aer = _get(frame, "total_training_effect")
                te_ana = _get(frame, "total_anaerobic_training_effect")
                details.training_effect_aerobic = float(te_aer) if te_aer is not None else None
                details.training_effect_anaerobic = float(te_ana) if te_ana is not None else None

                dist = _get(frame, "total_distance")
                asc = _get(frame, "total_ascent")
                desc = _get(frame, "total_descent")
                details.session_distance_m = float(dist) if dist is not None else None
                details.session_ascent_m = float(asc) if asc is not None else None
                details.session_descent_m = float(desc) if desc is not None else None

            elif frame.name == "lap":
                lap_idx += 1
                dist = _get(frame, "total_distance") or 0.0
                dur = _get(frame, "total_timer_time", "total_elapsed_time")
                spd = _get(frame, "enhanced_avg_speed", "avg_speed")
                avg_hr = _get(frame, "avg_heart_rate")
                max_hr = _get(frame, "max_heart_rate")
                avg_cad = _get(frame, "avg_running_cadence", "avg_cadence")
                avg_pwr = _get(frame, "avg_power")
                asc = _get(frame, "total_ascent")
                desc = _get(frame, "total_descent")
                is_running = "running" in details.sport
                details.laps.append(
                    LapSummary(
                        index=lap_idx,
                        distance_km=round(float(dist) / 1000.0, 2),
                        duration=_fmt_duration(dur),
                        avg_pace=_fmt_pace(spd),
                        avg_hr=int(avg_hr) if avg_hr is not None else None,
                        max_hr=int(max_hr) if max_hr is not None else None,
                        avg_cadence=(
                            round(float(avg_cad) * (2.0 if is_running else 1.0))
                            if avg_cad is not None
                            else None
                        ),
                        avg_power=int(avg_pwr) if avg_pwr is not None else None,
                        ascent_m=round(float(asc), 1) if asc is not None else None,
                        descent_m=round(float(desc), 1) if desc is not None else None,
                    )
                )

            elif frame.name == "record":
                if (v := _get(frame, "stance_time")) is not None:
                    gct_vals.append(float(v))
                if (v := _get(frame, "vertical_oscillation")) is not None:
                    vo_vals.append(float(v))
                if (v := _get(frame, "vertical_ratio")) is not None:
                    vr_vals.append(float(v))
                if (v := _get(frame, "step_length")) is not None:
                    stride_vals.append(float(v) / 1000.0)
                if (v := _get(frame, "temperature")) is not None:
                    temp_vals.append(float(v))

            elif frame.name == "device_info":
                manuf = str(_get(frame, "manufacturer") or "inconnu")
                prod = str(_get(frame, "garmin_product", "product") or "capteur")
                role = str(_get(frame, "device_type", "antplus_device_type", "device_index") or "device")
                key = (role, manuf, prod)
                if key in seen_gear or manuf == "inconnu":
                    continue
                seen_gear.add(key)
                serial = _get(frame, "serial_number")
                sw = _get(frame, "software_version")
                details.gear.append(
                    GearItem(
                        role=role,
                        manufacturer=manuf,
                        product=prod,
                        serial=str(serial) if serial is not None else None,
                        software_version=f"{sw:.2f}" if isinstance(sw, (int, float)) else (str(sw) if sw else None),
                    )
                )

    if gct_vals:
        details.avg_gct_ms = round(float(np.mean(gct_vals)), 1)
    if vo_vals:
        details.avg_vertical_osc_mm = round(float(np.mean(vo_vals)), 1)
    if vr_vals:
        details.avg_vertical_ratio_pct = round(float(np.mean(vr_vals)), 1)
    if stride_vals:
        details.avg_stride_m = round(float(np.mean(stride_vals)), 2)
    if temp_vals:
        details.avg_temp_c = round(float(np.mean(temp_vals)), 1)

    return details


def build_diff_summary(
    df_before: pd.DataFrame,
    df_after: pd.DataFrame,
    *,
    score_before: int,
    score_after: int,
    anomalies_before: int,
    anomalies_after: int,
    dem_used: bool,
    baro_dem_corr: float | None = None,
    garmin_ascent_m: float | None = None,
) -> dict[str, object]:
    """Compute side-by-side comparison metrics and a clear French conclusion."""
    alt_b = df_before["altitude"].to_numpy(dtype=float) if "altitude" in df_before else np.array([])
    alt_a = df_after["altitude"].to_numpy(dtype=float) if "altitude" in df_after else np.array([])
    d_plus_b = compute_elevation_gain(alt_b)
    d_plus_a = compute_elevation_gain(alt_a)
    d_minus_b = compute_elevation_loss(alt_b)
    d_minus_a = compute_elevation_loss(alt_a)
    neg_b = int(np.sum(np.isfinite(alt_b) & (alt_b < 0)))
    neg_a = int(np.sum(np.isfinite(alt_a) & (alt_a < 0)))
    finite_b = alt_b[np.isfinite(alt_b)]
    finite_a = alt_a[np.isfinite(alt_a)]
    alt_min_b = float(np.min(finite_b)) if len(finite_b) else 0.0
    alt_max_b = float(np.max(finite_b)) if len(finite_b) else 0.0
    alt_min_a = float(np.min(finite_a)) if len(finite_a) else 0.0
    alt_max_a = float(np.max(finite_a)) if len(finite_a) else 0.0

    ref_d_plus = garmin_ascent_m if garmin_ascent_m is not None else d_plus_b
    delta_d_plus = d_plus_a - ref_d_plus

    if dem_used and baro_dem_corr is not None and baro_dem_corr < 0.85:
        verdict = (
            f"Le baromètre Garmin a dérivé (corrélation {baro_dem_corr:.2f} avec le relief réel, "
            f"{neg_b} points sous 0 m). Après recalage MNT, le D+ passe de {ref_d_plus:.0f} m "
            f"à {d_plus_a:.0f} m ({delta_d_plus:+.0f} m) et le score remonte de "
            f"{score_before}/100 à {score_after}/100."
        )
    elif dem_used:
        verdict = (
            f"Le baromètre Garmin est cohérent avec le relief réel (corrélation {baro_dem_corr or 0:.2f}). "
            f"Le lissage supprime le bruit haute fréquence ({anomalies_before} → {anomalies_after} anomalies)."
        )
    else:
        verdict = (
            f"Mode local sans MNT : trajectoire et altitude lissées "
            f"({anomalies_before} → {anomalies_after} anomalies). "
            "Active le recalage MNT Copernicus pour comparer avec le relief réel."
        )

    return {
        "dem_used": dem_used,
        "baro_dem_corr": round(baro_dem_corr, 3) if baro_dem_corr is not None else None,
        "garmin_ascent_m": round(garmin_ascent_m, 1) if garmin_ascent_m is not None else None,
        "alt_min_before": round(alt_min_b, 1),
        "alt_min_after": round(alt_min_a, 1),
        "alt_max_before": round(alt_max_b, 1),
        "alt_max_after": round(alt_max_a, 1),
        "d_plus_before": round(d_plus_b, 1),
        "d_plus_after": round(d_plus_a, 1),
        "d_minus_before": round(d_minus_b, 1),
        "d_minus_after": round(d_minus_a, 1),
        "pts_below_0_before": neg_b,
        "pts_below_0_after": neg_a,
        "anomalies_before": anomalies_before,
        "anomalies_after": anomalies_after,
        "score_before": score_before,
        "score_after": score_after,
        "delta_d_plus": round(delta_d_plus, 1),
        "verdict": verdict,
    }
