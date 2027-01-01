"""Statistical baseline models for HRV, resting HR, and sleep (strictly non-medical).

Implements:
- Overnight HRV on log scale (`ln(rMSSD)`): 7-day rolling mean vs long baseline,
  Smallest Worthwhile Change (`SWC = 0.5 * std`), bidirectional Z-score.
- Resting HR drift: robust median + MAD (`1.4826 * MAD`) to resist outlier spikes.
- Sleep debt against the athlete's own median duration baseline.
"""

from __future__ import annotations

import math

import numpy as np
from scipy.stats import median_abs_deviation

MEDICAL_DISCLAIMER = (
    "RetraceIt est un outil de suivi sportif personnel et d'audit de données (hors dispositif médical). "
    "Il ne fournit aucun diagnostic ni prescription d'entraînement et ne remplace pas l'avis d'un médecin."
)


def _valid_floats(values: list[object]) -> np.ndarray:
    arr = np.array([float(v) for v in values if isinstance(v, (int, float)) and math.isfinite(v)], dtype=float)
    return arr


def _compute_hrv_metrics(rows_chrono: list[dict[str, object]]) -> dict[str, object]:
    vals = _valid_floats([r.get("hrv_avg_ms") for r in rows_chrono])
    vals = vals[vals > 0]
    if len(vals) < 7:
        return {"eligible": False, "reason": f"Historique insuffisant ({len(vals)} nuits valides < 7).", "n_nights": len(vals)}

    log_vals = np.log(vals)
    base_mean = float(np.mean(log_vals))
    base_std = float(np.std(log_vals, ddof=1)) if len(log_vals) > 1 else 0.0
    swc = 0.5 * base_std
    recent7 = log_vals[-7:]
    mean7 = float(np.mean(recent7))
    z_latest = float((log_vals[-1] - base_mean) / base_std) if base_std > 0 else 0.0
    z_7d = float((mean7 - base_mean) / base_std) if base_std > 0 else 0.0

    if z_7d <= -1.0:
        state = "baisse marquée"
    elif z_7d < -0.5:
        state = "légère baisse"
    elif z_7d >= 1.0:
        state = "hausse marquée (surveiller saturation vagale)"
    else:
        state = "dans la bande habituelle (SWC)"

    return {
        "eligible": True,
        "n_nights": len(vals),
        "latest_ms": round(float(vals[-1]), 1),
        "baseline_ms": round(float(math.exp(base_mean)), 1),
        "mean_7d_ms": round(float(math.exp(mean7)), 1),
        "swc_low_ms": round(float(math.exp(base_mean - swc)), 1),
        "swc_high_ms": round(float(math.exp(base_mean + swc)), 1),
        "z_latest": round(z_latest, 2),
        "z_7d": round(z_7d, 2),
        "state": state,
    }


def _compute_rhr_metrics(rows_chrono: list[dict[str, object]]) -> dict[str, object]:
    vals = _valid_floats([r.get("rhr_bpm") for r in rows_chrono])
    if len(vals) < 7:
        return {"eligible": False, "reason": f"Historique insuffisant ({len(vals)} jours < 7).", "n_days": len(vals)}

    med = float(np.median(vals))
    mad_sigma = float(median_abs_deviation(vals, scale="normal"))
    mean7 = float(np.mean(vals[-7:]))
    delta_7d = mean7 - med
    z_7d = delta_7d / mad_sigma if mad_sigma > 0 else 0.0

    if z_7d >= 1.0:
        state = "dérive à la hausse vs référence"
    elif z_7d <= -1.0:
        state = "plus basse que la référence"
    else:
        state = "stable"

    return {
        "eligible": True,
        "n_days": len(vals),
        "latest_bpm": round(float(vals[-1])),
        "baseline_median_bpm": round(med, 1),
        "mad_sigma_bpm": round(mad_sigma, 2),
        "mean_7d_bpm": round(mean7, 1),
        "delta_7d_bpm": round(delta_7d, 1),
        "z_7d": round(z_7d, 2),
        "state": state,
    }


def _compute_sleep_metrics(rows_chrono: list[dict[str, object]]) -> dict[str, object]:
    hours = _valid_floats([r.get("sleep_seconds") for r in rows_chrono]) / 3600.0
    hours = hours[hours > 0]
    if len(hours) < 7:
        return {"eligible": False, "reason": f"Historique insuffisant ({len(hours)} nuits < 7).", "n_nights": len(hours)}

    target_h = float(np.median(hours))
    recent7 = hours[-7:]
    debt_7d = float(np.sum(np.maximum(0.0, target_h - recent7)))
    mean7 = float(np.mean(recent7))

    return {
        "eligible": True,
        "n_nights": len(hours),
        "latest_h": round(float(hours[-1]), 2),
        "baseline_median_h": round(target_h, 2),
        "mean_7d_h": round(mean7, 2),
        "debt_7d_h": round(debt_7d, 2),
    }


def compute_wellness_audit(rows_desc: list[dict[str, object]]) -> dict[str, object]:
    """Compute a transparent, non-medical statistical wellness audit."""
    rows_chrono = list(reversed(rows_desc))
    hrv = _compute_hrv_metrics(rows_chrono)
    rhr = _compute_rhr_metrics(rows_chrono)
    sleep = _compute_sleep_metrics(rows_chrono)

    observations: list[str] = []
    if hrv.get("eligible") and rhr.get("eligible"):
        if hrv["z_7d"] < -0.5 and rhr["z_7d"] > 0.5:
            observations.append(
                "Convergence fatigue/récupération perturbée : HRV 7 j sous la bande habituelle et FC de repos en hausse."
            )
        elif hrv["z_7d"] >= 1.0:
            observations.append(
                "Hausse marquée de la HRV 7 j : vérifier le ressenti et l'efficience aérobie (saturation vagale possible)."
            )
        else:
            observations.append("Indicateurs autonomes (HRV et FC de repos) globalement alignés avec ta ligne de base.")
    if sleep.get("eligible") and sleep["debt_7d_h"] >= 3.0:
        observations.append(
            f"Dette de sommeil cumulée sur 7 j : {sleep['debt_7d_h']:.1f} h sous ta médiane habituelle ({sleep['baseline_median_h']:.1f} h)."
        )

    return {
        "n_days": len(rows_chrono),
        "hrv": hrv,
        "rhr": rhr,
        "sleep": sleep,
        "observations": observations,
        "disclaimer": MEDICAL_DISCLAIMER,
    }
