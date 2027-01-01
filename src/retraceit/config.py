"""Configuration paths and default anomaly thresholds."""

from __future__ import annotations

from dataclasses import dataclass, field
from pathlib import Path

APP_NAME = "retraceit"
KEYRING_SERVICE = "retraceit"
KEYRING_API_KEY_ACCOUNT = "garmin_personal_api_key"
KEYRING_JWT_ACCOUNT = "garmin_jwt_cache"

GARMIN_PERSONAL_API_BASE_URL = "https://personal.connectapi.garmin.com"
GARMIN_PERSONAL_API_TOKEN_URL = (
    f"{GARMIN_PERSONAL_API_BASE_URL}/"
    "personalapitoken-service/personal-api/personal-api-key/token"
)
GARMIN_PERSONAL_API_KEY_PAGE_URL = "https://connect.garmin.com/app/settings/personalApiToken"

DEFAULT_WEB_HOST = "127.0.0.1"
DEFAULT_WEB_PORT = 8765


@dataclass(frozen=True)
class SportThresholds:
    """Default anomaly detection thresholds for a sport."""

    max_speed_mps: float = 12.0
    max_accel_mps2: float = 4.0
    max_grade_pct: float = 45.0
    max_elevation_gain_diff_pct: float = 20.0
    max_gap_seconds: float = 15.0
    rolling_pace_window_seconds: int = 8


DEFAULT_THRESHOLDS = SportThresholds()
SPORT_THRESHOLDS: dict[str, SportThresholds] = {
    "running": DEFAULT_THRESHOLDS,
    "cycling": SportThresholds(max_speed_mps=25.0, max_accel_mps2=6.0, max_grade_pct=35.0),
    "walking": SportThresholds(max_speed_mps=5.0, max_accel_mps2=3.0),
    "hiking": SportThresholds(max_speed_mps=5.0, max_accel_mps2=3.0, max_grade_pct=100.0),
}
_SPORT_CODES = {1: "running", 2: "cycling", 11: "walking", 17: "hiking", 21: "cycling"}


def thresholds_for_sport(sport: object) -> SportThresholds:
    """Return thresholds for a FIT sport, falling back to running values."""
    if isinstance(sport, int):
        name = _SPORT_CODES.get(sport, "")
    else:
        name = str(sport).strip().lower() if sport is not None else ""
    if name == "e_biking":
        name = "cycling"
    return SPORT_THRESHOLDS.get(name, DEFAULT_THRESHOLDS)


@dataclass(frozen=True)
class AppConfig:
    """Local paths and runtime configuration."""

    data_dir: Path = field(default_factory=lambda: Path.home() / ".retraceit")
    web_host: str = DEFAULT_WEB_HOST
    web_port: int = DEFAULT_WEB_PORT
    token_refresh_margin_seconds: int = 3600
    thresholds: SportThresholds = field(default_factory=SportThresholds)

    @property
    def db_path(self) -> Path:
        return self.data_dir / "retraceit.db"

    @property
    def activities_dir(self) -> Path:
        return self.data_dir / "activities"

    @property
    def dem_cache_dir(self) -> Path:
        return self.data_dir / "dem"

    def thresholds_for(self, sport: object) -> SportThresholds:
        """Use explicit custom thresholds, otherwise those of the recorded sport."""
        if self.thresholds != DEFAULT_THRESHOLDS:
            return self.thresholds
        return thresholds_for_sport(sport)

    def ensure_dirs(self) -> None:
        self.data_dir.mkdir(parents=True, exist_ok=True)
        self.activities_dir.mkdir(parents=True, exist_ok=True)
        self.dem_cache_dir.mkdir(parents=True, exist_ok=True)
