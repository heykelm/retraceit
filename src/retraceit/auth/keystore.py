"""OS keyring wrapper so API keys and tokens are never stored in plaintext."""

from __future__ import annotations

from retraceit.config import KEYRING_API_KEY_ACCOUNT, KEYRING_JWT_ACCOUNT, KEYRING_SERVICE


def _get_keyring():
    import keyring

    return keyring


def save_api_key(api_key: str) -> None:
    _get_keyring().set_password(KEYRING_SERVICE, KEYRING_API_KEY_ACCOUNT, api_key.strip())


def load_api_key() -> str | None:
    return _get_keyring().get_password(KEYRING_SERVICE, KEYRING_API_KEY_ACCOUNT)


def delete_api_key() -> None:
    kr = _get_keyring()
    from keyring.errors import PasswordDeleteError

    try:
        kr.delete_password(KEYRING_SERVICE, KEYRING_API_KEY_ACCOUNT)
    except PasswordDeleteError:
        return


def save_cached_jwt(payload: str) -> None:
    _get_keyring().set_password(KEYRING_SERVICE, KEYRING_JWT_ACCOUNT, payload)


def load_cached_jwt() -> str | None:
    return _get_keyring().get_password(KEYRING_SERVICE, KEYRING_JWT_ACCOUNT)


def delete_cached_jwt() -> None:
    kr = _get_keyring()
    from keyring.errors import PasswordDeleteError

    try:
        kr.delete_password(KEYRING_SERVICE, KEYRING_JWT_ACCOUNT)
    except PasswordDeleteError:
        return
