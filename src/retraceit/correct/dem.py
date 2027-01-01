"""Digital Elevation Model (DEM) providers: Copernicus, IGN, or Open-Elevation."""

from __future__ import annotations

import json
import math
import os
import tempfile
from pathlib import Path
from typing import Literal

import httpx
import numpy as np

DemSource = Literal["copernicus", "ign", "open-elevation"]

OPEN_ELEVATION_URL = "https://api.open-elevation.com/api/v1/lookup"
COPERNICUS_BASE_URL = "https://copernicus-dem-30m.s3.amazonaws.com"


def _cache_key(lat: float, lon: float) -> str:
    return f"{lat:.4f},{lon:.4f}"


def _load_cache(cache_file: Path) -> dict[str, float]:
    if not cache_file.is_file():
        return {}
    try:
        data = json.loads(cache_file.read_text(encoding="utf-8"))
        return {
            str(k): float(v)
            for k, v in data.items()
            if isinstance(v, (int, float)) and not isinstance(v, bool) and math.isfinite(float(v))
        }
    except (OSError, json.JSONDecodeError, ValueError):
        return {}


def _save_cache(cache_file: Path, cache: dict[str, float]) -> None:
    cache_file.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(dir=cache_file.parent, prefix=".dem_cache_", suffix=".tmp")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            json.dump(cache, handle, ensure_ascii=False)
        os.replace(tmp_name, cache_file)
    except Exception:
        if os.path.exists(tmp_name):
            os.unlink(tmp_name)
        raise


def _sample_open_elevation(
    latitudes: list[float],
    longitudes: list[float],
    *,
    cache_dir: Path | None = None,
    max_samples: int = 200,
) -> list[float]:
    """Query Open-Elevation with local atomic caching, skipping NaN/invalid coordinates."""
    n = len(latitudes)
    if n == 0:
        return []

    valid_indices = [
        i
        for i in range(n)
        if math.isfinite(latitudes[i])
        and math.isfinite(longitudes[i])
        and -90.0 <= latitudes[i] <= 90.0
        and -180.0 <= longitudes[i] <= 180.0
    ]
    if not valid_indices:
        return [float("nan")] * n

    if len(valid_indices) <= max_samples:
        sample_idx = valid_indices
    else:
        picks = [round(i * (len(valid_indices) - 1) / (max_samples - 1)) for i in range(max_samples)]
        sample_idx = [valid_indices[p] for p in picks]

    cache_file = (cache_dir or (Path.home() / ".retraceit" / "dem")) / "open_elevation_cache.json"
    cache = _load_cache(cache_file)

    missing_keys: list[str] = []
    missing_payload: list[dict[str, float]] = []
    seen_missing: set[str] = set()

    for idx in sample_idx:
        key = _cache_key(latitudes[idx], longitudes[idx])
        if key not in cache and key not in seen_missing:
            seen_missing.add(key)
            missing_keys.append(key)
            missing_payload.append(
                {"latitude": round(latitudes[idx], 5), "longitude": round(longitudes[idx], 5)}
            )

    batch_size = 100
    updated = False
    for i in range(0, len(missing_payload), batch_size):
        chunk_payload = missing_payload[i : i + batch_size]
        chunk_keys = missing_keys[i : i + batch_size]
        response = httpx.post(
            OPEN_ELEVATION_URL,
            json={"locations": chunk_payload},
            timeout=30.0,
        )
        response.raise_for_status()
        results = response.json().get("results", [])
        if len(results) != len(chunk_keys):
            raise ValueError(
                f"Open-Elevation returned {len(results)} results for {len(chunk_keys)} points."
            )
        for key, item in zip(chunk_keys, results, strict=True):
            elev = item.get("elevation") if isinstance(item, dict) else None
            if isinstance(elev, (int, float)) and not isinstance(elev, bool) and math.isfinite(float(elev)):
                cache[key] = float(elev)
                updated = True

    if updated:
        _save_cache(cache_file, cache)

    resolved_idx = [idx for idx in sample_idx if _cache_key(latitudes[idx], longitudes[idx]) in cache]
    if not resolved_idx:
        return [float("nan")] * n

    sample_elevs = np.array(
        [cache[_cache_key(latitudes[idx], longitudes[idx])] for idx in resolved_idx],
        dtype=float,
    )
    if len(resolved_idx) == n:
        return sample_elevs.tolist()

    interp = np.interp(np.arange(n, dtype=float), np.array(resolved_idx, dtype=float), sample_elevs)
    return interp.tolist()


def copernicus_tile_name(latitude: float, longitude: float) -> str:
    """Return the GLO-30 1° tile covering a WGS84 coordinate."""
    lat_sw = math.floor(latitude)
    lon_sw = math.floor(longitude)
    ns = "N" if lat_sw >= 0 else "S"
    ew = "E" if lon_sw >= 0 else "W"
    return (
        f"Copernicus_DSM_COG_10_{ns}{abs(lat_sw):02d}_00_{ew}{abs(lon_sw):03d}_00_DEM"
    )


def _download_copernicus_tile(tile_name: str, cache_dir: Path) -> Path | None:
    tile_dir = cache_dir / "copernicus"
    tile_dir.mkdir(parents=True, exist_ok=True)
    dest = tile_dir / f"{tile_name}.tif"
    if dest.is_file() and dest.stat().st_size > 0:
        return dest
    url = f"{COPERNICUS_BASE_URL}/{tile_name}/{tile_name}.tif"
    response = httpx.get(url, timeout=120.0, follow_redirects=True)
    if response.status_code == 404:
        return None
    response.raise_for_status()
    fd, tmp_name = tempfile.mkstemp(dir=tile_dir, prefix=".tile_", suffix=".tif")
    try:
        with os.fdopen(fd, "wb") as handle:
            handle.write(response.content)
        os.replace(tmp_name, dest)
    except Exception:
        if os.path.exists(tmp_name):
            os.unlink(tmp_name)
        raise
    return dest


def _sample_copernicus(
    latitudes: list[float],
    longitudes: list[float],
    *,
    cache_dir: Path | None = None,
) -> list[float]:
    try:
        import rasterio
    except ImportError as exc:
        raise RuntimeError(
            "Le MNT Copernicus local nécessite rasterio. Installez l'extra : pip install 'retraceit[dem]'."
        ) from exc

    n = len(latitudes)
    out = [float("nan")] * n
    cache_root = cache_dir or (Path.home() / ".retraceit" / "dem")
    tiles: dict[str, list[int]] = {}
    for i, (lat, lon) in enumerate(zip(latitudes, longitudes, strict=True)):
        if not (
            math.isfinite(lat)
            and math.isfinite(lon)
            and -90.0 <= lat <= 90.0
            and -180.0 <= lon <= 180.0
        ):
            continue
        tiles.setdefault(copernicus_tile_name(lat, lon), []).append(i)

    for tile_name, indices in tiles.items():
        path = _download_copernicus_tile(tile_name, cache_root)
        if path is None:
            continue
        with rasterio.open(path) as dataset:
            coords = [(longitudes[i], latitudes[i]) for i in indices]
            for i, sample in zip(indices, dataset.sample(coords), strict=True):
                value = float(sample[0])
                nodata = dataset.nodata
                if nodata is not None and value == nodata:
                    out[i] = float("nan")
                elif math.isfinite(value):
                    out[i] = value
                else:
                    out[i] = float("nan")
    return out


def sample_elevation(
    latitudes: list[float],
    longitudes: list[float],
    *,
    source: DemSource = "copernicus",
    cache_dir: Path | None = None,
) -> list[float]:
    """Return elevation values (meters) for each coordinate pair."""
    if len(latitudes) != len(longitudes):
        raise ValueError("latitudes and longitudes must have the same length.")
    if source == "open-elevation":
        return _sample_open_elevation(latitudes, longitudes, cache_dir=cache_dir)
    if source == "copernicus":
        return _sample_copernicus(latitudes, longitudes, cache_dir=cache_dir)
    raise NotImplementedError(
        f"Local DEM lookup for source={source} is not configured yet. "
        "Use source='copernicus' or source='open-elevation'."
    )
