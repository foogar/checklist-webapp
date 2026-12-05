"""Minimal router for ASGI apps."""

from __future__ import annotations

import re
from typing import Awaitable, Callable, List, Tuple

from .web import Request, Response, HTTPError

Handler = Callable[[Request], Awaitable[Response]]

ROUTES: List[Tuple[str, re.Pattern[str], Handler]] = []


def route(method: str, pattern: str) -> Callable[[Handler], Handler]:
    compiled = re.compile(pattern)

    def register(handler: Handler) -> Handler:
        ROUTES.append((method, compiled, handler))
        return handler

    return register


async def dispatch(request: Request) -> Response:
    is_head = request.method == "HEAD"
    for method, pattern, handler in ROUTES:
        if method != request.method and not (is_head and method == "GET"):
            continue
        match = pattern.fullmatch(request.path)
        if not match:
            continue
        request.params = match.groupdict()
        response = await handler(request)
        if is_head:
            response.headers.setdefault("Content-Length", str(len(response.body)))
            response.body = b""
        return response
    raise HTTPError(404, "Not found")
