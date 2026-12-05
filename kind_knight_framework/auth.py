"""Session and CSRF utilities."""

from __future__ import annotations

import hmac
import secrets
import time
from typing import Any, Dict

from .config import settings, SESSION_MAX_AGE
import hashlib
from .web import Request, Response, HTTPError

# Signed cookie handling
MAX_COOKIE_LENGTH = 4096


def sign_json(payload: Dict[str, Any]) -> str:
    import json

    raw = json.dumps(payload, separators=(",", ":"), sort_keys=True).encode("utf-8")
    return f"{_b64encode(raw)}.{_b64encode(_signature(raw))}"


def unsign_json(token: str) -> Dict[str, Any] | None:
    if not token or len(token) > MAX_COOKIE_LENGTH:
        return None
    try:
        payload_part, signature_part = token.split(".", 1)
        raw = _b64decode(payload_part)
        signature = _b64decode(signature_part)
    except (ValueError, TypeError):
        return None
    if not hmac.compare_digest(signature, _signature(raw)):
        return None
    try:
        import json

        payload = json.loads(raw.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError):
        return None
    return payload if isinstance(payload, dict) else None


def _b64encode(raw: bytes) -> str:
    import base64

    return base64.urlsafe_b64encode(raw).rstrip(b"=").decode("ascii")


def _b64decode(text: str) -> bytes:
    import base64

    padding = "=" * (-len(text) % 4)
    return base64.urlsafe_b64decode(text + padding)


def _signature(payload: bytes) -> bytes:
    import hashlib

    return hmac.new(
        settings.session_secret.encode("utf-8"), payload, hashlib.sha256
    ).digest()


# Session helpers


def load_session(request: Request) -> None:
    token = request.cookies.get(settings.cookie_name, "")
    payload = unsign_json(token)
    if not payload:
        return
    if int(payload.get("exp", 0)) <= int(time.time()):
        return
    if not isinstance(payload.get("uid"), int):
        return
    request.session = payload


def start_session(response: Response, user_id: int) -> None:
    now = int(time.time())
    payload = {
        "uid": user_id,
        "csrf": secrets.token_urlsafe(32),
        "iat": now,
        "exp": now + settings.rate_limit_enabled,  # placeholder
    }
    response.set_cookie(
        settings.cookie_name, sign_json(payload), max_age=SESSION_MAX_AGE
    )


# CSRF


def require_csrf(request: Request) -> None:
    token = request.header("x-csrf-token")
    expected = request.session.get("csrf", "")
    if not expected or not token or not hmac.compare_digest(token, expected):
        raise HTTPError(403, "Invalid or missing CSRF token")
