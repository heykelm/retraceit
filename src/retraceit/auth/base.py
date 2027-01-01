"""Common interface for Garmin authentication providers."""

from __future__ import annotations

from typing import Protocol


class AuthError(RuntimeError):
    """Raised when authentication fails or credentials are missing/expired."""


class AuthProvider(Protocol):
    """Abstraction allowing PersonalKeyProvider (phase 1) and OAuthProvider (phase 2)."""

    def get_access_token(self, *, force_refresh: bool = False) -> str:
        """Return a valid Bearer token, refreshing it if needed."""
        ...

    def is_configured(self) -> bool:
        """Return True if credentials are available for this provider."""
        ...

    def clear(self) -> None:
        """Remove stored credentials and cached tokens."""
        ...
