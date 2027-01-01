"""Incremental synchronization of daily Garmin wellness metrics into SQLite."""

from __future__ import annotations

import datetime as dt
import time

from retraceit import storage
from retraceit.config import AppConfig
from retraceit.garmin.client import GarminClient


def sync_wellness(
    client: GarminClient,
    config: AppConfig,
    *,
    days: int = 30,
) -> int:
    """Sync sleep, 24h heart rate, HRV, daily summary, Body Battery, and stress."""
    config.ensure_dirs()
    today = dt.date.today()
    start = today - dt.timedelta(days=max(1, days) - 1)

    bb_by_date: dict[str, dict[str, object]] = {}
    stress_by_date: dict[str, dict[str, object]] = {}
    chunk_start = start
    while chunk_start <= today:
        chunk_end = min(today, chunk_start + dt.timedelta(days=27))
        cs_iso, ce_iso = chunk_start.isoformat(), chunk_end.isoformat()
        for item in client.get_body_battery_range(cs_iso, ce_iso):
            d = item.get("date")
            if d:
                bb_by_date[str(d)] = item
        for item in client.get_stress_range(cs_iso, ce_iso):
            d = item.get("calendarDate")
            if d:
                stress_by_date[str(d)] = item
        chunk_start = chunk_end + dt.timedelta(days=1)

    synced = 0
    for offset in range(days):
        day_iso = (start + dt.timedelta(days=offset)).isoformat()
        sleep = client.get_daily_sleep(day_iso)
        hr = client.get_daily_heart_rate(day_iso)
        hrv = client.get_hrv(day_iso)
        summ = client.get_daily_summary(day_iso)
        bb = bb_by_date.get(day_iso, {})
        stress = stress_by_date.get(day_iso, {})

        hrv_summary = hrv.get("hrvSummary") if isinstance(hrv.get("hrvSummary"), dict) else {}
        stress_values = stress.get("values") if isinstance(stress.get("values"), dict) else {}
        stress_avg = stress_values.get("overallStressLevel")

        row: dict[str, object] = {
            "date": day_iso,
            "sleep_seconds": sleep.get("sleepTimeSeconds"),
            "deep_sleep_seconds": sleep.get("deepSleepSeconds"),
            "light_sleep_seconds": sleep.get("lightSleepSeconds"),
            "rem_sleep_seconds": sleep.get("remSleepSeconds"),
            "sleep_start_local_ms": sleep.get("sleepStartTimestampLocal"),
            "sleep_end_local_ms": sleep.get("sleepEndTimestampLocal"),
            "rhr_bpm": hr.get("restingHeartRate"),
            "hr_min": hr.get("minHeartRate"),
            "hr_max": hr.get("maxHeartRate"),
            "hrv_avg_ms": hrv_summary.get("lastNightAvg"),
            "hrv_status": hrv_summary.get("status"),
            "steps": summ.get("totalSteps"),
            "total_kcal": summ.get("totalKilocalories"),
            "active_kcal": summ.get("activeKilocalories"),
            "stress_avg": stress_avg if isinstance(stress_avg, (int, float)) and stress_avg >= 0 else None,
            "bb_charged": bb.get("charged"),
            "bb_drained": bb.get("drained"),
        }
        storage.upsert_wellness(config.db_path, row)
        synced += 1
        time.sleep(0.08)

    return synced
