"""App authentication routes and helpers.

Sessions, OAuth callbacks and logout live in the framework. This module keeps
the checklist-specific pieces: the current-user API, the compatibility aliases
for v2 links, and the development login.
"""

from __future__ import annotations

from urllib.parse import urlencode

from kind_knight_framework import (
    HTTPError,
    Request,
    Response,
    database,
    json_response,
    redirect,
    route,
    session_user_id,
    start_session,
)

from .util import utcnow


def _settings(request: Request):
    return request.state["settings"]


def current_user(request: Request):
    """Return the signed-in user, or ``None``."""

    uid = session_user_id(request)
    return database.get_user(uid) if uid is not None else None


def require_user(request: Request):
    """Return the signed-in user or reject the request."""

    user = current_user(request)
    if user is None:
        raise HTTPError(401, "Sign in required")
    return user


def safe_next(value: str) -> str:
    """Return a local path, or ``/`` for anything that could redirect away.

    OAuth's own ``next`` handling is in the framework. This is only for the
    development login, which accepts the value directly from the query string.
    """

    value = (value or "").strip()
    if not value.startswith("/") or value.startswith("//"):
        return "/"
    if "\\" in value or any(ord(char) < 32 for char in value):
        return "/"
    return value


@route("GET", r"/api/me")
async def api_me(request: Request) -> Response:
    """Return the signed-in user and CSRF token for the shell.

    Signed out is a successful response with ``user: null``: the client uses it
    to decide whether to render the welcome screen, and boot must not fail just
    because there is no session yet.
    """

    uid = session_user_id(request)
    user = database.get_user(uid) if uid is not None else None
    accounts = database.list_oauth_accounts(uid) if uid is not None else []
    return json_response(
        {
            "user": user,
            "csrf": request.session.get("csrf", ""),
            "server_time": utcnow(),
            "accounts": [
                {
                    "provider": account["provider"],
                    "email": account["email"],
                    "email_verified": bool(account["email_verified"]),
                }
                for account in accounts
            ],
        }
    )


@route("GET", r"/auth/login")
async def legacy_login(request: Request) -> Response:
    """Keep the v2 ``/auth/login`` link working."""

    next_path = request.query_one("next")
    target = "/auth/google/login"
    if next_path:
        target += "?" + urlencode({"next": next_path})
    return redirect(target, status=302)


@route("GET", r"/auth/callback")
async def legacy_callback(request: Request) -> Response:
    """Keep an in-flight v2 Google callback working during the cutover."""

    query = urlencode(
        [(name, value) for name, values in request.query.items() for value in values]
    )
    target = "/auth/google/callback"
    if query:
        target += "?" + query
    return redirect(target, status=302)


@route("GET", r"/auth/dev-login")
async def dev_login(request: Request) -> Response:
    """Sign in as any address, only while ``DEV_AUTH_ENABLED`` is on."""

    settings = _settings(request)
    if not settings.dev_auth_enabled:
        raise HTTPError(404, "Not found")

    email = request.query_one("email", "dev@localhost").strip().lower()
    if not email or "@" not in email or len(email) > 254:
        raise HTTPError(400, "A valid email is required")

    user = database.user_by_email(email)
    user_id = int(user["id"]) if user else database.create_user(email, email.split("@")[0])

    response = redirect(safe_next(request.query_one("next")), status=302)
    start_session(
        response,
        user_id,
        epoch=database.session_epoch(user_id) or 0,
        config=settings,
    )
    return response
