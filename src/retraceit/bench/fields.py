"""Measure how many FIT fields survive the correction unchanged."""

from __future__ import annotations

import math
from collections import defaultdict
from pathlib import Path

import fitdecode

# Fields the writer is allowed to change (corrected values and recomputed totals).
MUTABLE_RECORD_FIELDS = {
    "position_lat",
    "position_long",
    "altitude",
    "enhanced_altitude",
    "speed",
    "enhanced_speed",
    "distance",
}
MUTABLE_TOTAL_FIELDS = {
    "total_distance",
    "total_ascent",
    "total_descent",
    "avg_speed",
    "enhanced_avg_speed",
    "max_speed",
    "enhanced_max_speed",
}


def _messages(path: Path) -> list[tuple[str, dict[str, object]]]:
    out = []
    with fitdecode.FitReader(path, check_crc=fitdecode.CrcCheck.RAISE) as reader:
        for frame in reader:
            if isinstance(frame, fitdecode.FitDataMessage):
                fields: dict[str, object] = {}
                for f in frame.fields:
                    name = (
                        f.name
                        if f.field_def is None or not hasattr(f.field_def, "developer_data_index")
                        else f"dev:{f.name}"
                    )
                    fields[name] = f.value
                out.append((frame.name, fields))
    return out


def _same(a: object, b: object) -> bool:
    if isinstance(a, float) and isinstance(b, float) and math.isnan(a) and math.isnan(b):
        return True
    if isinstance(a, (list, tuple)) and isinstance(b, (list, tuple)):
        return len(a) == len(b) and all(_same(x, y) for x, y in zip(a, b, strict=True))
    return a == b


def preserved_fields(original: Path, corrected: Path) -> dict[str, object]:
    """Fraction of fields (excluding those the correction may legitimately change) kept identical.

    Messages are paired by type and order of appearance. A missing message counts all its
    fields as lost.
    """
    before = _messages(original)
    after = _messages(corrected)
    by_name_after: dict[str, list[dict[str, object]]] = defaultdict(list)
    for name, fields in after:
        by_name_after[name].append(fields)
    seen: dict[str, int] = defaultdict(int)

    total = kept = 0
    rec_total = rec_kept = 0
    changed: dict[str, int] = defaultdict(int)
    for name, fields in before:
        idx = seen[name]
        seen[name] += 1
        match = by_name_after[name][idx] if idx < len(by_name_after[name]) else None
        mutable = (
            MUTABLE_RECORD_FIELDS
            if name == "record"
            else MUTABLE_TOTAL_FIELDS
            if name in ("session", "lap")
            else set()
        )
        for fname, value in fields.items():
            if value is None or fname in mutable:
                continue
            ok = match is not None and fname in match and _same(value, match[fname])
            total += 1
            kept += ok
            if name == "record":
                rec_total += 1
                rec_kept += ok
            if not ok:
                changed[f"{name}.{fname}"] += 1
    return {
        "fields_total": total,
        "fields_kept": kept,
        "fraction": round(kept / total, 4) if total else None,
        "record_fraction": round(rec_kept / rec_total, 4) if rec_total else None,
        "messages_before": len(before),
        "messages_after": len(after),
        "changed_fields": dict(sorted(changed.items())),
    }
