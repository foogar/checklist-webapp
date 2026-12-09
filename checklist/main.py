"""Build the checklist ASGI application on top of Kind Knight Framework.

The framework owns routing, sessions, OAuth, rate limiting, static files,
security headers and the database. This module supplies the checklist-specific
configuration, HTML error pages, cache policy and app migrations.
"""

from __future__ import annotations

from html import escape as html_escape

from kind_knight_framework import (
    CspConfig,
    HTTPError,
    Request,
    Response,
    SecurityConfig,
    Settings,
    html_response,
    json_response,
    make_app,
    route,
)
from kind_knight_framework.auth import oauth
from kind_knight_framework.logger import RequestLogger

from . import auth as _auth_routes  # noqa: F401 - registers app auth routes
from . import lists_api
from . import pages as _page_routes  # noqa: F401 - registers app pages
from .config import settings_from_env
from .schema import APP_MIGRATIONS

lists_api.register(route)

CHECKLIST_CSP = CspConfig(
    default_src=("'self'",),
    script_src=("'self'",),
    style_src=("'self'",),
    img_src=("'self'", "data:"),
    font_src=("'self'",),
    connect_src=("'self'",),
    manifest_src=("'self'",),
    worker_src=("'self'",),
    object_src=("'none'",),
    base_uri=("'none'",),
    form_action=("'self'",),
    frame_ancestors=("'none'",),
    extra={"require-trusted-types-for": ("'script'",)},
)

CHECKLIST_SECURITY = SecurityConfig(
    hsts_include_subdomains=True,
    extra={"X-DNS-Prefetch-Control": "off"},
    csp=CHECKLIST_CSP,
)

_OAUTH_INSTALLED = False


def error_response(request: Request, error: HTTPError) -> Response:
    """Render JSON for API paths and a small local page for everything else."""

    if request.path.startswith("/api/"):
        return json_response(
            {"detail": error.detail}, status=error.status, headers=error.headers
        )

    detail = html_escape(error.detail)
    if error.status == 404:
        response = html_response(
            '<!doctype html><meta charset="utf-8"><title>Not found</title>'
            '<link rel="stylesheet" href="/static/app.css">'
            '<main class="page"><h1>Not found</h1>'
            '<p><a href="/">Back to checklists</a></p></main>',
            status=404,
        )
    else:
        response = html_response(
            '<!doctype html><meta charset="utf-8"><title>Something went wrong</title>'
            '<link rel="stylesheet" href="/static/app.css">'
            '<main class="page"><h1>Something went wrong</h1>'
            f"<p>{detail}</p>"
            '<p><a href="/">Back to checklists</a></p></main>',
            status=error.status,
        )
    # Keep headers such as Allow on a 405; the JSON branch already does.
    response.headers.update(error.headers)
    return response


class CachePolicy:
    """Apply the app's cache rules without duplicating the framework pipeline.

    Static assets keep the framework's long-lived cache. Per-user API responses
    must never be cached, and the shell is revalidated so it picks up new asset
    URLs after a deploy.
    """

    def __init__(self, app) -> None:
        self.app = app

    async def __call__(self, scope, receive, send) -> None:
        if scope.get("type") != "http":
            await self.app(scope, receive, send)
            return

        path = scope.get("path", "")

        async def send_with_headers(message):
            if message.get("type") == "http.response.start":
                headers = list(message.get("headers", []))
                names = {name.lower() for name, _ in headers}
                if path.startswith("/api/"):
                    if b"cache-control" not in names:
                        headers.append((b"cache-control", b"no-store"))
                elif path == "/":
                    if b"cache-control" not in names:
                        headers.append((b"cache-control", b"no-cache"))
                message = {**message, "headers": headers}
            await send(message)

        await self.app(scope, receive, send_with_headers)


def create_app(settings: Settings | None = None):
    """Create an app instance. Tests pass a temporary ``Settings``."""

    global _OAUTH_INSTALLED

    settings = settings or settings_from_env()
    app = make_app(
        settings,
        health=False,  # the app supplies the /health response
        request_logger=RequestLogger(),
        security=CHECKLIST_SECURITY,
        error_handler=error_response,
        migrations=APP_MIGRATIONS,
        static_dir=settings.static_dir,
        max_body_bytes=64 * 1024,
    )
    if not _OAUTH_INSTALLED:
        oauth.install(app)
        _OAUTH_INSTALLED = True
    else:
        app.oauth_prefix = "/auth"
    return CachePolicy(app)


app = create_app()
