"""Elevation smoothing and optional alignment against DEM values."""

from __future__ import annotations

import numpy as np
import pandas as pd
from scipy.signal import savgol_filter


def recalibrate_elevation(
    records: pd.DataFrame,
    dem_elevations: list[float] | None = None,
) -> pd.DataFrame:
    """Smooth elevation and align with DEM values when provided.

    When no external DEM is provided (local-only mode), removes high-frequency
    noise with Savitzky-Golay filtering without shifting the profile artificially.
    """
    fixed = records.copy()
    if len(fixed) < 3 or "altitude" not in fixed:
        return fixed

    alt = fixed["altitude"].astype(float).interpolate(method="linear", limit_direction="both")
    values = alt.to_numpy(dtype=float)

    if dem_elevations is not None and len(dem_elevations) == len(values):
        dem = np.asarray(dem_elevations, dtype=float)
        valid = np.isfinite(dem) & np.isfinite(values)
        if np.any(valid):
            # Preserve barometric relative shape if consistent, otherwise replace with DEM
            offset = float(np.median(dem[valid] - values[valid]))
            shifted = values + offset
            corr = None
            if np.sum(valid) > 2 and np.std(shifted[valid]) > 0 and np.std(dem[valid]) > 0:
                raw_corr = float(np.corrcoef(shifted[valid], dem[valid])[0, 1])
                corr = raw_corr if np.isfinite(raw_corr) else None
            values = shifted if corr is not None and corr > 0.85 else dem

    if np.all(np.isfinite(values)) and len(values) >= 11:
        window = min(11, len(values) if len(values) % 2 == 1 else len(values) - 1)
        values = savgol_filter(values, window_length=window, polyorder=2)

    fixed["altitude"] = values
    return fixed
