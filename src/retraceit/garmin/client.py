"""Garmin Personal API HTTP client.

Endpoints verified against Garmin's official Personal API documentation:
- GET /activitylist-service/activities/search/activities
- GET /download-service/files/activity/{activityId}
"""

from __future__ import annotations

import io
import time
import zipfile

import httpx

from retraceit.auth.base import AuthProvider
from retraceit.config import GARMIN_PERSONAL_API_BASE_URL


def _extract_fit_bytes(payload: bytes) -> bytes:
    """Extract the .fit binary from a zip archive, or return raw bytes if already FIT."""
    if payload[:4] == b"PK\x03\x04":
        with zipfile.ZipFile(io.BytesIO(payload)) as archive:
            fit_names = [name for name in archive.namelist() if name.lower().endswith(".fit")]
            if not fit_names:
                raise ValueError(
                    f"Archive downloaded from Garmin contains no .fit file: {archive.namelist()}"
                )
            return archive.read(fit_names[0])
    return payload


class GarminClient:
    """Bearer-authenticated client for Garmin Personal API with 401 token refresh."""

    def __init__(
        self,
        auth: AuthProvider,
        *,
        base_url: str = GARMIN_PERSONAL_API_BASE_URL,
        timeout: float = 30.0,
    ) -> None:
        self.auth = auth
        self.base_url = base_url.rstrip("/")
        self.timeout = timeout

    def _get(self, path: str, *, params: dict[str, object] | None = None) -> httpx.Response:
        url = f"{self.base_url}{path}"
        token = self.auth.get_access_token(force_refresh=False)
        for attempt in range(4):
            response = httpx.get(
                url,
                params=params,
                headers={"Authorization": f"Bearer {token}"},
                timeout=self.timeout,
            )
            if response.status_code == 401 and attempt == 0:
                token = self.auth.get_access_token(force_refresh=True)
                continue
            if response.status_code == 429 and attempt < 3:
                retry_after = response.headers.get("Retry-After")
                delay = float(retry_after) if retry_after and retry_after.isdigit() else (2.0 ** (attempt + 1))
                time.sleep(min(delay, 30.0))
                continue
            response.raise_for_status()
            return response
        response.raise_for_status()
        return response

    def list_activities(
        self,
        *,
        since: str | None = None,
        until: str | None = None,
        activity_type: str | None = None,
        start: int = 0,
        limit: int = 20,
    ) -> list[dict[str, object]]:
        """List activities from Garmin Personal API."""
        params: dict[str, object] = {"start": start, "limit": limit}
        if since:
            params["startDate"] = since
        if until:
            params["endDate"] = until
        if activity_type:
            params["activityType"] = activity_type
        response = self._get(
            "/activitylist-service/activities/search/activities",
            params=params,
        )
        data = response.json()
        if not isinstance(data, list):
            raise TypeError(f"Unexpected activity list response type: {type(data).__name__}")
        return data

    def get_activity_details(self, activity_id: str) -> dict[str, object]:
        """Fetch official activity summary/details JSON from Garmin Personal API."""
        response = self._get(f"/activity-service/activity/{activity_id}")
        data = response.json()
        if not isinstance(data, dict):
            raise TypeError(f"Unexpected activity detail response type: {type(data).__name__}")
        return data

    def download_fit(self, activity_id: str) -> bytes:
        """Download the original FIT file bytes for an activity (unwrapping ZIP if needed)."""
        response = self._get(f"/download-service/files/activity/{activity_id}")
        return _extract_fit_bytes(response.content)

    def get_daily_sleep(self, calendar_date: str) -> dict[str, object]:
        """Fetch daily sleep data (`YYYY-MM-DD`)."""
        data = self._get("/sleep-service/sleep/dailySleep", params={"date": calendar_date}).json()
        return data if isinstance(data, dict) else {}

    def get_daily_heart_rate(self, calendar_date: str) -> dict[str, object]:
        """Fetch 24h heart rate data (`YYYY-MM-DD`)."""
        data = self._get(
            "/wellness-service/wellness/dailyHeartRate",
            params={"date": calendar_date},
        ).json()
        return data if isinstance(data, dict) else {}

    def get_hrv(self, calendar_date: str) -> dict[str, object]:
        """Fetch overnight HRV summary and readings (`YYYY-MM-DD`)."""
        data = self._get(f"/hrv-service/hrv/{calendar_date}").json()
        return data if isinstance(data, dict) else {}

    def get_daily_summary(self, calendar_date: str) -> dict[str, object]:
        """Fetch daily user summary (steps, calories, distance)."""
        data = self._get(
            "/usersummary-service/usersummary/daily",
            params={"calendarDate": calendar_date},
        ).json()
        return data if isinstance(data, dict) else {}

    def get_body_battery_range(self, start_date: str, end_date: str) -> list[dict[str, object]]:
        """Fetch daily Body Battery reports for a date range."""
        data = self._get(
            "/wellness-service/wellness/bodyBattery/reports/daily",
            params={"startDate": start_date, "endDate": end_date},
        ).json()
        return data if isinstance(data, list) else []

    def get_stress_range(self, start_date: str, end_date: str) -> list[dict[str, object]]:
        """Fetch daily stress summaries for a date range."""
        data = self._get(
            f"/usersummary-service/stats/stress/daily/{start_date}/{end_date}"
        ).json()
        return data if isinstance(data, list) else []
