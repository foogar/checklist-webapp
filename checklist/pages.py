"""Pages, PWA assets and the health endpoint.

The shell is static HTML with placeholder asset versions; no user data is
rendered into it, which is what lets the service worker cache it and makes an
offline start possible.
"""

from __future__ import annotations

import hashlib
import mimetypes
import sqlite3
from pathlib import Path

from kind_knight_framework import (
    HTTPError,
    Request,
    Response,
    database,
    json_response,
    serve_static,
    text_response,
)

_CACHE: dict[str, tuple[int, int, bytes, str]] = {}


def _read_static(request: Request, relative: str) -> tuple[bytes, str, str] | None:
    """Read a static file and keep an mtime-keyed cache for hashing."""

    base = Path(request.state["settings"].static_dir).resolve()
    try:
        target = (base / relative).resolve()
    except OSError:
        return None
    if not target.is_relative_to(base) or not target.is_file():
        return None

    stat = target.stat()
    key = str(target)
    cached = _CACHE.get(key)
    if cached and cached[0] == stat.st_mtime_ns and cached[1] == stat.st_size:
        data, etag = cached[2], cached[3]
    else:
        data = target.read_bytes()
        etag = '"' + hashlib.sha256(data).hexdigest()[:16] + '"'
        _CACHE[key] = (stat.st_mtime_ns, stat.st_size, data, etag)

    suffix = target.suffix.lower()
    content_type = mimetypes.guess_type(target.name)[0] or "application/octet-stream"
    return data, content_type, etag


def _asset_version(request: Request, relative: str) -> str:
    found = _read_static(request, relative)
    return found[2].strip('"') if found else "0"


async def index(request: Request) -> Response:
    found = _read_static(request, "index.html")
    if found is None:
        raise HTTPError(404, "Not found")
    html = found[0].decode("utf-8")
    html = html.replace("__ASSET_CSS__", _asset_version(request, "app.css"))
    html = html.replace("__ASSET_JS__", _asset_version(request, "app.js"))
    return Response(
        status=200,
        body=html.encode("utf-8"),
        headers={
            "Content-Type": "text/html; charset=utf-8",
            # The shell changes URL references on deploy, but the document
            # itself must be revalidated so a browser picks up the new URLs.
            "Cache-Control": "no-cache",
        },
    )


async def offline_page(request: Request) -> Response:
    return serve_static(
        request,
        "offline.html",
        "no-cache",
        base_dir=request.state["settings"].static_dir,
    )


async def favicon(request: Request) -> Response:
    return serve_static(
        request,
        "icon-192.png",
        "public, max-age=86400",
        base_dir=request.state["settings"].static_dir,
    )


async def manifest(request: Request) -> Response:
    return json_response(
        {
            "id": "/",
            "name": "Collaborative Checklists",
            "short_name": "Checklists",
            "description": "Shared checklists for the household.",
            "start_url": "/",
            "scope": "/",
            "display": "standalone",
            "background_color": "#f8fafc",
            "theme_color": "#2563eb",
            "icons": [
                {
                    "src": "/static/icon-192.png",
                    "sizes": "192x192",
                    "type": "image/png",
                    "purpose": "any",
                },
                {
                    "src": "/static/icon-512.png",
                    "sizes": "512x512",
                    "type": "image/png",
                    "purpose": "any",
                },
                {
                    "src": "/static/icon-maskable-512.png",
                    "sizes": "512x512",
                    "type": "image/png",
                    "purpose": "maskable",
                },
            ],
        },
        headers={
            "Content-Type": "application/manifest+json",
            "Cache-Control": "no-cache",
        },
    )


async def service_worker(request: Request) -> Response:
    response = serve_static(
        request,
        "sw.js",
        "no-cache",
        base_dir=request.state["settings"].static_dir,
    )
    response.headers["Service-Worker-Allowed"] = "/"
    return response


async def robots(request: Request) -> Response:
    return text_response("User-agent: *\nDisallow: /\n")


async def health(request: Request) -> Response:
    """Liveness probe.

    A transient database lock must not take the site out of rotation, so the
    status stays 200 and the database result is reported in the body.
    """

    try:
        with database.connection() as conn:
            conn.execute("SELECT 1").fetchone()
        database_status = "ok"
    except sqlite3.Error as exc:
        database_status = f"error: {exc}"
    return json_response({"status": "ok", "database": database_status})


def register(router) -> None:
    """Attach this module's routes to an explicit per-app ``Router``."""

    router.route("GET", r"/")(index)
    router.route("GET", r"/offline\.html")(offline_page)
    router.route("GET", r"/favicon\.ico")(favicon)
    router.route("GET", r"/manifest\.json")(manifest)
    router.route("GET", r"/sw\.js")(service_worker)
    router.route("GET", r"/robots\.txt")(robots)
    router.route("GET", r"/health")(health)
