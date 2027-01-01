"""Garmin Personal API Key authentication (exchanged for a 24h JWT)."""

from __future__ import annotations

import base64
import json
import time

from retraceit.auth import keystore
from retraceit.auth.base import AuthError
from retraceit.config import (
    GARMIN_PERSONAL_API_KEY_PAGE_URL,
    GARMIN_PERSONAL_API_TOKEN_URL,
)


def _decode_jwt_exp(token: str) -> float | None:
    """Extract the `exp` claim from a JWT without verifying its signature."""
    parts = token.split(".")
    if len(parts) != 3:
        return None
    payload_b64 = parts[1] + "=" * (-len(parts[1]) % 4)
    try:
        payload = json.loads(base64.urlsafe_b64decode(payload_b64).decode("utf-8"))
    except (ValueError, json.JSONDecodeError):
        return None
    exp = payload.get("exp")
    return float(exp) if isinstance(exp, (int, float)) else None


class PersonalKeyProvider:
    """Phase 1 AuthProvider using the user's own Garmin Personal API key."""

    def __init__(self, refresh_margin_seconds: int = 3600) -> None:
        self.refresh_margin_seconds = refresh_margin_seconds
        self._token: str | None = None
        self._expires_at: float = 0.0

    def is_configured(self) -> bool:
        return bool(keystore.load_api_key())

    def store_api_key(self, api_key: str) -> None:
        cleaned = api_key.strip()
        if not cleaned:
            raise AuthError("La clé API ne peut pas être vide.")
        keystore.save_api_key(cleaned)
        self._token = None
        self._expires_at = 0.0
        keystore.delete_cached_jwt()

    def clear(self) -> None:
        self._token = None
        self._expires_at = 0.0
        keystore.delete_cached_jwt()
        keystore.delete_api_key()

    def _is_valid(self, now: float | None = None) -> bool:
        if not self._token:
            return False
        current = time.time() if now is None else now
        return current + self.refresh_margin_seconds < self._expires_at

    def _load_from_cache(self) -> None:
        raw = keystore.load_cached_jwt()
        if not raw:
            return
        try:
            data = json.loads(raw)
        except json.JSONDecodeError:
            return
        token = data.get("token")
        expires_at = data.get("expires_at")
        if isinstance(token, str) and isinstance(expires_at, (int, float)):
            self._token = token
            self._expires_at = float(expires_at)

    def _save_to_cache(self) -> None:
        if not self._token:
            return
        keystore.save_cached_jwt(json.dumps({"token": self._token, "expires_at": self._expires_at}))

    def get_access_token(self, *, force_refresh: bool = False) -> str:
        if not force_refresh:
            if not self._token:
                self._load_from_cache()
            if self._is_valid():
                assert self._token is not None
                return self._token

        api_key = keystore.load_api_key()
        if not api_key:
            raise AuthError(
                "Aucune clé API Garmin enregistrée. "
                f"Lancez `retraceit login` (création : {GARMIN_PERSONAL_API_KEY_PAGE_URL})."
            )

        import httpx

        response = httpx.post(
            GARMIN_PERSONAL_API_TOKEN_URL,
            headers={"Authorization": f"ApiKey {api_key}"},
            timeout=15.0,
        )
        if response.status_code in (401, 403):
            raise AuthError(
                "Clé API Garmin expirée ou révoquée. "
                f"Créez-en une nouvelle sur {GARMIN_PERSONAL_API_KEY_PAGE_URL}."
            )
        response.raise_for_status()

        token = response.text.strip()
        if not token:
            raise AuthError("Réponse vide lors de l'échange de la clé API contre un JWT.")

        self._token = token
        self._expires_at = _decode_jwt_exp(token) or (time.time() + 24 * 3600)
        self._save_to_cache()
        return token
