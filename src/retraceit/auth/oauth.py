"""Garmin Business API OAuth 2.0 + PKCE (S256) provider (phase 2)."""

from __future__ import annotations

import base64
import hashlib
import secrets
import time
from dataclasses import dataclass
from urllib.parse import urlencode

import httpx

from retraceit.auth.base import AuthError

GARMIN_OAUTH_AUTHORIZE_URL = "https://connect.garmin.com/oauth2Confirm"
GARMIN_OAUTH_TOKEN_URL = "https://diauth.garmin.com/di-oauth2-service/oauth/token"


def _b64url(raw: bytes) -> str:
    return base64.urlsafe_b64encode(raw).decode("ascii").rstrip("=")


def generate_pkce_pair() -> tuple[str, str]:
    """Return `(code_verifier, code_challenge)` for OAuth 2.0 PKCE S256."""
    verifier = _b64url(secrets.token_bytes(48))
    challenge = _b64url(hashlib.sha256(verifier.encode("ascii")).digest())
    return verifier, challenge


@dataclass
class OAuthTokenSet:
    access_token: str
    refresh_token: str | None = None
    expires_at: float = 0.0
    scope: str | None = None


class OAuthProvider:
    """Phase 2 AuthProvider using Garmin Connect Developer Program OAuth 2.0 + PKCE."""

    def __init__(
        self,
        *,
        client_id: str,
        client_secret: str,
        redirect_uri: str,
        token_set: OAuthTokenSet | None = None,
        refresh_margin_seconds: int = 3600,
    ) -> None:
        self.client_id = client_id
        self.client_secret = client_secret
        self.redirect_uri = redirect_uri
        self.token_set = token_set
        self.refresh_margin_seconds = refresh_margin_seconds

    def build_authorization_url(self, *, code_challenge: str, state: str) -> str:
        """Build the Garmin Connect OAuth 2.0 PKCE consent URL."""
        params = urlencode(
            {
                "response_type": "code",
                "client_id": self.client_id,
                "code_challenge": code_challenge,
                "code_challenge_method": "S256",
                "redirect_uri": self.redirect_uri,
                "state": state,
            }
        )
        return f"{GARMIN_OAUTH_AUTHORIZE_URL}?{params}"

    def exchange_code(self, *, code: str, code_verifier: str) -> OAuthTokenSet:
        """Exchange an authorization code and PKCE verifier for tokens."""
        return self._request_token(
            {
                "grant_type": "authorization_code",
                "code": code,
                "code_verifier": code_verifier,
                "client_id": self.client_id,
                "client_secret": self.client_secret,
                "redirect_uri": self.redirect_uri,
            }
        )

    def refresh_access_token(self) -> OAuthTokenSet:
        """Refresh the access token using the rotating refresh token."""
        if not self.token_set or not self.token_set.refresh_token:
            raise AuthError("Aucun refresh_token Garmin disponible.")
        return self._request_token(
            {
                "grant_type": "refresh_token",
                "refresh_token": self.token_set.refresh_token,
                "client_id": self.client_id,
                "client_secret": self.client_secret,
            }
        )

    def _request_token(self, form_data: dict[str, str]) -> OAuthTokenSet:
        response = httpx.post(
            GARMIN_OAUTH_TOKEN_URL,
            data=form_data,
            headers={"Content-Type": "application/x-www-form-urlencoded"},
            timeout=15.0,
        )
        if response.status_code in (400, 401, 403):
            raise AuthError(f"Échec OAuth Garmin (HTTP {response.status_code}).")
        response.raise_for_status()
        payload = response.json()
        access = payload.get("access_token")
        if not isinstance(access, str) or not access:
            raise AuthError("Réponse OAuth Garmin sans access_token.")
        expires_in = float(payload.get("expires_in") or 86400)
        token_set = OAuthTokenSet(
            access_token=access,
            refresh_token=payload.get("refresh_token"),
            expires_at=time.time() + expires_in,
            scope=payload.get("scope"),
        )
        self.token_set = token_set
        return token_set

    def is_configured(self) -> bool:
        return bool(self.client_id and self.client_secret and self.token_set)

    def get_access_token(self, *, force_refresh: bool = False) -> str:
        if not self.token_set:
            raise AuthError("Aucun jeton OAuth Garmin enregistré.")
        if force_refresh or time.time() + self.refresh_margin_seconds >= self.token_set.expires_at:
            self.refresh_access_token()
        return self.token_set.access_token

    def clear(self) -> None:
        self.token_set = None
