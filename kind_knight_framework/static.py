"""Static file serving with caching."""

from __future__ import annotations

import hashlib
import mimetypes
import re
from pathlib import Path
from typing import Tuple, Optional

from .config import settings
from .web import Request, Response, HTTPError

STATIC_DIR = settings.base_dir / "static"

CONTENT_TYPES = {
    ".html": "text/html; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".json": "application/json",
    ".webmanifest": "application/manifest+json",
    ".png": "image/png",
    ".svg": "image/svg+xml",
    ".ico": "image/x-icon",
    ".woff2": "font/woff2",
}

_static_cache: dict[str, Tuple[int, int, bytes, str]] = {}


def _read_static(relative: str) -> Optional[Tuple[bytes, str, str]]:
    base = STATIC_DIR.resolve()
    try:
        target = (base / relative).resolve()
    except OSError:
        return None
    if not target.is_relative_to(base) or not target.is_file():
        return None

    stat = target.stat()
    key = str(target)
    cached = _static_cache.get(key)
    if cached and cached[0] == stat.st_mtime_ns and cached[1] == stat.st_size:
        data, etag = cached[2], cached[3]
    else:
        data = target.read_bytes()
        etag = '"' + hashlib.sha256(data).hexdigest()[:16] + '"'
        _static_cache[key] = (stat.st_mtime_ns, stat.st_size, data, etag)

    suffix = target.suffix.lower()
    content_type = CONTENT_TYPES.get(suffix) or mimetypes.guess_type(target.name)[0]
    return data, content_type or "application/octet-stream", etag


def serve_static(
    request: Request, relative: str, cache_control: str = "public, max-age=86400"
) -> Response:
    found = _read_static(relative)
    if found is None:
        raise HTTPError(404, "Not found")
    data, content_type, etag = found
    if request.header("if-none-match") == etag:
        return Response(304, headers={"ETag": etag, "Cache-Control": cache_control})
    return Response(
        status=200,
        body=data,
        headers={
            "Content-Type": content_type,
            "ETag": etag,
            "Cache-Control": cache_control,
        },
    )
