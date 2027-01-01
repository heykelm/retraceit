"""Local SQLite storage for synced activity metadata, wellness metrics, and cache."""

from __future__ import annotations

import contextlib
import sqlite3
from pathlib import Path

SCHEMA_SQL = """
CREATE TABLE IF NOT EXISTS activities (
    id TEXT PRIMARY KEY,
    name TEXT,
    sport TEXT,
    started_at TEXT,
    fit_path TEXT,
    reliability_score INTEGER,
    synced_at TEXT DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS daily_wellness (
    date TEXT PRIMARY KEY,
    sleep_seconds INTEGER,
    deep_sleep_seconds INTEGER,
    light_sleep_seconds INTEGER,
    rem_sleep_seconds INTEGER,
    sleep_start_local_ms INTEGER,
    sleep_end_local_ms INTEGER,
    rhr_bpm INTEGER,
    hr_min INTEGER,
    hr_max INTEGER,
    hrv_avg_ms REAL,
    hrv_status TEXT,
    steps INTEGER,
    total_kcal REAL,
    active_kcal REAL,
    stress_avg INTEGER,
    bb_charged INTEGER,
    bb_drained INTEGER,
    synced_at TEXT DEFAULT CURRENT_TIMESTAMP
);
"""

_INITIALIZED_PATHS: set[Path] = set()


def connect(db_path: Path) -> sqlite3.Connection:
    """Open SQLite with WAL + busy_timeout and ensure schema once per path."""
    resolved = db_path.resolve()
    resolved.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(resolved, timeout=5.0)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA busy_timeout = 5000")
    conn.execute("PRAGMA journal_mode = WAL")
    if resolved not in _INITIALIZED_PATHS or not resolved.exists():
        conn.executescript(SCHEMA_SQL)
        cols = {row["name"] for row in conn.execute("PRAGMA table_info(activities)").fetchall()}
        if "name" not in cols:
            conn.execute("ALTER TABLE activities ADD COLUMN name TEXT")
        _INITIALIZED_PATHS.add(resolved)
    return conn


def upsert_activity(
    db_path: Path,
    *,
    activity_id: str,
    name: str | None = None,
    sport: str | None = None,
    started_at: str | None = None,
    fit_path: str | None = None,
    reliability_score: int | None = None,
) -> None:
    """Insert or update an activity row in SQLite."""
    with contextlib.closing(connect(db_path)) as conn, conn:
        conn.execute(
            """
            INSERT INTO activities (id, name, sport, started_at, fit_path, reliability_score)
            VALUES (?, ?, ?, ?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET
                name = COALESCE(excluded.name, activities.name),
                sport = COALESCE(excluded.sport, activities.sport),
                started_at = COALESCE(excluded.started_at, activities.started_at),
                fit_path = COALESCE(excluded.fit_path, activities.fit_path),
                reliability_score = COALESCE(
                    excluded.reliability_score, activities.reliability_score
                ),
                synced_at = CURRENT_TIMESTAMP
            """,
            (activity_id, name, sport, started_at, fit_path, reliability_score),
        )


def list_activities(db_path: Path) -> list[dict[str, object]]:
    """Return indexed activities ordered by most recent start date."""
    with contextlib.closing(connect(db_path)) as conn:
        rows = conn.execute(
            "SELECT id, name, sport, started_at, fit_path, reliability_score, synced_at "
            "FROM activities ORDER BY started_at DESC"
        ).fetchall()
    return [dict(row) for row in rows]


def upsert_wellness(db_path: Path, row: dict[str, object]) -> None:
    """Insert or update a daily wellness snapshot in SQLite."""
    cols = [
        "date",
        "sleep_seconds",
        "deep_sleep_seconds",
        "light_sleep_seconds",
        "rem_sleep_seconds",
        "sleep_start_local_ms",
        "sleep_end_local_ms",
        "rhr_bpm",
        "hr_min",
        "hr_max",
        "hrv_avg_ms",
        "hrv_status",
        "steps",
        "total_kcal",
        "active_kcal",
        "stress_avg",
        "bb_charged",
        "bb_drained",
    ]
    values = [row.get(col) for col in cols]
    placeholders = ", ".join("?" for _ in cols)
    updates = ", ".join(
        f"{col} = COALESCE(excluded.{col}, daily_wellness.{col})" for col in cols if col != "date"
    )
    with contextlib.closing(connect(db_path)) as conn, conn:
        conn.execute(
            f"""
            INSERT INTO daily_wellness ({", ".join(cols)})
            VALUES ({placeholders})
            ON CONFLICT(date) DO UPDATE SET
                {updates},
                synced_at = CURRENT_TIMESTAMP
            """,
            values,
        )


def list_wellness(db_path: Path, *, limit: int = 90) -> list[dict[str, object]]:
    """Return daily wellness snapshots ordered by most recent date."""
    safe_limit = max(1, min(int(limit), 365))
    with contextlib.closing(connect(db_path)) as conn:
        rows = conn.execute(
            "SELECT * FROM daily_wellness ORDER BY date DESC LIMIT ?",
            (safe_limit,),
        ).fetchall()
    return [dict(row) for row in rows]
