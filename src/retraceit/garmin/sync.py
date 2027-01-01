"""Incremental synchronization of FIT activities to local disk and SQLite."""

from __future__ import annotations

import re
import time

from retraceit import storage
from retraceit.config import AppConfig
from retraceit.garmin.client import GarminClient

_SAFE_ACTIVITY_ID_RE = re.compile(r"^[A-Za-z0-9_-]+$")


def _extract_activity_type(activity: dict[str, object]) -> str | None:
    activity_type = activity.get("activityType")
    if isinstance(activity_type, dict):
        key = activity_type.get("typeKey")
        return str(key) if key else None
    if isinstance(activity_type, str):
        return activity_type
    return None


def sync_activities(
    client: GarminClient,
    config: AppConfig,
    *,
    since: str | None = None,
    activity_type: str | None = None,
    limit: int = 50,
    fetch_all: bool = False,
    max_activities: int = 500,
) -> list[str]:
    """Download new FIT files and index metadata (including Garmin activityName) in SQLite."""
    config.ensure_dirs()
    synced_ids: list[str] = []
    start = 0
    seen = 0

    while seen < max_activities:
        page_limit = min(limit, max_activities - seen)
        activities = client.list_activities(
            since=since,
            activity_type=activity_type,
            start=start,
            limit=page_limit,
        )
        if not activities:
            break

        for activity in activities:
            raw_id = activity.get("activityId") or activity.get("id")
            if raw_id is None:
                continue
            activity_id = str(raw_id)
            if not _SAFE_ACTIVITY_ID_RE.match(activity_id):
                continue
            raw_name = activity.get("activityName")
            name = str(raw_name).strip() if raw_name else None
            sport = _extract_activity_type(activity)
            raw_started = activity.get("startTimeLocal") or activity.get("startTimeGMT")
            started_at = str(raw_started) if raw_started else None
            out_path = (config.activities_dir / f"{activity_id}.fit").resolve()
            if not out_path.is_relative_to(config.activities_dir.resolve()):
                continue

            if not out_path.exists():
                fit_bytes = client.download_fit(activity_id)
                out_path.write_bytes(fit_bytes)
                synced_ids.append(activity_id)
                time.sleep(0.15)

            storage.upsert_activity(
                config.db_path,
                activity_id=activity_id,
                name=name,
                sport=sport,
                started_at=started_at,
                fit_path=str(out_path),
            )
            seen += 1

        if not fetch_all or len(activities) < page_limit:
            break
        start += len(activities)

    return synced_ids
