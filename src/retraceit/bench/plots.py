"""Before/after figures for showcase activities (matplotlib, no tile download)."""

from __future__ import annotations

from pathlib import Path

import numpy as np
import pandas as pd


def _plt():
    try:
        import matplotlib
    except ImportError as exc:  # pragma: no cover - depends on install extras
        raise RuntimeError(
            "matplotlib est requis pour les figures : uv sync --extra bench"
        ) from exc
    matplotlib.use("Agg")
    import matplotlib.pyplot as plt

    return plt


def _xy(df: pd.DataFrame) -> tuple[np.ndarray, np.ndarray]:
    return df["lon"].to_numpy(dtype=float), df["lat"].to_numpy(dtype=float)


def plot_map(
    activity_id: str, raw: pd.DataFrame, fixed: pd.DataFrame, out: Path, label: str
) -> Path:
    plt = _plt()
    fig, ax = plt.subplots(figsize=(7, 6))
    lon, lat = _xy(raw)
    ax.plot(lon, lat, color="#d62728", linewidth=1.2, alpha=0.8, label="Brut (montre)")
    flon, flat = _xy(fixed)
    ax.plot(flon, flat, color="#1f77b4", linewidth=1.0, linestyle="--", label="RetraceIt")
    mean_lat = float(np.nanmean(lat)) if np.isfinite(lat).any() else 0.0
    cos_lat = max(np.cos(np.radians(mean_lat)), 0.01)
    # Equal ground scale on both axes, with a minimum span so near-straight tracks stay readable.
    xs = np.concatenate([lon[np.isfinite(lon)], flon[np.isfinite(flon)]])
    ys = np.concatenate([lat[np.isfinite(lat)], flat[np.isfinite(flat)]])
    if len(xs) and len(ys):
        cx, cy = (xs.min() + xs.max()) / 2, (ys.min() + ys.max()) / 2
        span_y = max(ys.max() - ys.min(), (xs.max() - xs.min()) * cos_lat, 1e-4) * 1.1
        span_x = span_y / cos_lat
        ax.set_xlim(cx - span_x / 2, cx + span_x / 2)
        ax.set_ylim(cy - span_y / 2, cy + span_y / 2)
    ax.set_aspect(1.0 / cos_lat)
    ax.ticklabel_format(useOffset=False, style="plain")
    ax.set_xlabel("Longitude")
    ax.set_ylabel("Latitude")
    ax.set_title(f"{activity_id} — trace avant / après{label}")
    ax.legend()
    ax.grid(alpha=0.3)
    fig.tight_layout()
    fig.savefig(out, dpi=120)
    plt.close(fig)
    return out


def plot_altitude(
    activity_id: str,
    raw: pd.DataFrame,
    fixed: pd.DataFrame,
    dem: list[float] | None,
    out: Path,
    label: str,
) -> Path:
    plt = _plt()
    fig, ax = plt.subplots(figsize=(9, 4.5))
    x = np.arange(len(raw))
    if "distance" in raw and pd.to_numeric(raw["distance"], errors="coerce").notna().any():
        dist = pd.to_numeric(raw["distance"], errors="coerce").to_numpy(dtype=float)
        if np.isfinite(dist).all():
            x = dist / 1000.0
            ax.set_xlabel("Distance (km)")
        else:
            ax.set_xlabel("Point")
    else:
        ax.set_xlabel("Point")
    ax.plot(x, raw["altitude"].to_numpy(dtype=float), color="#d62728", lw=1, label="Altitude brute")
    ax.plot(
        x[: len(fixed)],
        fixed["altitude"].to_numpy(dtype=float)[: len(x)],
        color="#1f77b4",
        lw=1,
        label="Altitude RetraceIt",
    )
    if dem is not None and len(dem) == len(raw):
        ax.plot(x, np.asarray(dem, dtype=float), color="#2ca02c", lw=1, label="MNT")
    ax.set_ylabel("Altitude (m)")
    ax.set_title(f"{activity_id} — profil d'altitude{label}")
    ax.legend()
    ax.grid(alpha=0.3)
    fig.tight_layout()
    fig.savefig(out, dpi=120)
    plt.close(fig)
    return out
