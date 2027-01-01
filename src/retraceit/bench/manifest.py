"""Benchmark manifest loading and validation."""

from __future__ import annotations

from dataclasses import dataclass, field
from pathlib import Path

import pandas as pd

CATEGORIES = ("track", "race", "climb", "city", "trail", "forest")
TRACK_LAP_M = 400.0
_EXPORT_EXTS = (".fit", ".gpx", ".tcx")


class ManifestError(ValueError):
    """Raised when the manifest is missing or malformed."""


@dataclass
class SourceSpec:
    """Strava or Garmin values: an exported file, manual values, or both."""

    file: Path | None = None
    distance_m: float | None = None
    ascent_m: float | None = None


@dataclass
class ActivitySpec:
    id: str
    raw: Path
    sport: str | None = None
    category: str | None = None
    ref_distance_m: float | None = None
    ref_ascent_m: float | None = None
    track_laps: float | None = None
    annotated_jumps: list[tuple[pd.Timestamp, pd.Timestamp]] = field(default_factory=list)
    strava: SourceSpec = field(default_factory=SourceSpec)
    garmin: SourceSpec = field(default_factory=SourceSpec)
    showcase: bool = False
    notes: str = ""


@dataclass
class Manifest:
    path: Path
    activities: list[ActivitySpec]
    synthetic: bool = False
    description: str = ""


def _num(value: object, where: str) -> float | None:
    if value is None:
        return None
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise ManifestError(f"{where} doit être un nombre, reçu : {value!r}")
    return float(value)


def _ts(value: object, where: str) -> pd.Timestamp:
    try:
        ts = pd.Timestamp(str(value))
    except (ValueError, TypeError) as exc:
        raise ManifestError(f"{where} : horodatage invalide {value!r}") from exc
    return ts.tz_localize("UTC") if ts.tzinfo is None else ts.tz_convert("UTC")


def _find_export(folder: Path, stem: str) -> Path | None:
    for ext in _EXPORT_EXTS:
        candidate = folder / f"{stem}{ext}"
        if candidate.is_file():
            return candidate
    return None


def _source(entry: object, folder: Path, base: Path, stem: str, where: str) -> SourceSpec:
    spec = SourceSpec()
    if isinstance(entry, str):
        spec.file = (base / entry).resolve()
    elif isinstance(entry, dict):
        if entry.get("file"):
            spec.file = (base / str(entry["file"])).resolve()
        spec.distance_m = _num(entry.get("distance_m"), f"{where}.distance_m")
        spec.ascent_m = _num(entry.get("ascent_m"), f"{where}.ascent_m")
    elif entry is not None:
        raise ManifestError(f"{where} doit être un chemin ou un objet")
    if spec.file is None:
        spec.file = _find_export(folder, stem)
    if spec.file is not None and not spec.file.is_file():
        raise ManifestError(f"{where} : fichier introuvable {spec.file}")
    return spec


def load_manifest(path: Path) -> Manifest:
    """Load a YAML manifest. Relative paths are resolved from the manifest's folder."""
    try:
        import yaml
    except ImportError as exc:  # pragma: no cover - depends on install extras
        raise ManifestError("PyYAML est requis pour le benchmark : uv sync --extra bench") from exc

    path = Path(path)
    if not path.is_file():
        raise ManifestError(f"Manifest introuvable : {path}")
    data = yaml.safe_load(path.read_text(encoding="utf-8")) or {}
    if not isinstance(data, dict) or not isinstance(data.get("activities"), list):
        raise ManifestError("Le manifest doit contenir une liste 'activities'.")
    base = path.parent.resolve()
    data_dir = (base / str(data.get("data_dir", "data"))).resolve()

    activities: list[ActivitySpec] = []
    seen: set[str] = set()
    for i, entry in enumerate(data["activities"]):
        where = f"activities[{i}]"
        if not isinstance(entry, dict) or not entry.get("id"):
            raise ManifestError(f"{where} : champ 'id' obligatoire")
        act_id = str(entry["id"])
        if act_id in seen:
            raise ManifestError(f"{where} : id en double {act_id!r}")
        seen.add(act_id)
        folder = data_dir / act_id
        raw = (base / str(entry["raw"])).resolve() if entry.get("raw") else folder / "raw.fit"
        if not raw.is_file():
            raise ManifestError(f"{where} ({act_id}) : FIT brut introuvable {raw}")

        ref = entry.get("reference") or {}
        if not isinstance(ref, dict):
            raise ManifestError(f"{where}.reference doit être un objet")
        laps = _num(ref.get("track_laps"), f"{where}.reference.track_laps")
        dist = _num(ref.get("distance_m"), f"{where}.reference.distance_m")
        if dist is None and laps is not None:
            dist = laps * TRACK_LAP_M

        jumps: list[tuple[pd.Timestamp, pd.Timestamp]] = []
        for j, rng in enumerate(entry.get("annotated_jumps") or []):
            if not isinstance(rng, (list, tuple)) or len(rng) != 2:
                raise ManifestError(f"{where}.annotated_jumps[{j}] doit être [début, fin]")
            start = _ts(rng[0], f"{where}.annotated_jumps[{j}]")
            end = _ts(rng[1], f"{where}.annotated_jumps[{j}]")
            if end < start:
                raise ManifestError(f"{where}.annotated_jumps[{j}] : fin avant début")
            jumps.append((start, end))

        activities.append(
            ActivitySpec(
                id=act_id,
                raw=raw,
                sport=str(entry["sport"]) if entry.get("sport") else None,
                category=str(entry["category"]) if entry.get("category") else None,
                ref_distance_m=dist,
                ref_ascent_m=_num(ref.get("ascent_m"), f"{where}.reference.ascent_m"),
                track_laps=laps,
                annotated_jumps=jumps,
                strava=_source(entry.get("strava"), folder, base, "strava", f"{where}.strava"),
                garmin=_source(entry.get("garmin"), folder, base, "garmin", f"{where}.garmin"),
                showcase=bool(entry.get("showcase", False)),
                notes=str(entry.get("notes") or ""),
            )
        )
    return Manifest(
        path=path,
        activities=activities,
        synthetic=bool(data.get("synthetic", False)),
        description=str(data.get("description") or ""),
    )
