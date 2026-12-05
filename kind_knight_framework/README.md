# Kind Knight Framework

A minimal, framework‑like foundation extracted from the original **Checklist** web‑app.  It bundles the core, reusable pieces of the app – a tiny ASGI router, static file serving, signed‑cookie session & CSRF helpers, an in‑memory rate limiter, and SQLite utilities – while deliberately keeping everything framework‑agnostic.

## Quick start

```bash
# clone the framework
git clone https://github.com/foogar/kind-knight-framework.git
cd kind-knight-framework

# install as a local editable package
pip install -e .

# create a new app that uses it
mkdir myapp && cd myapp
pip install -e ../kind-knight-framework

# minimal ASGI app (myapp/main.py)
from kind_knight_framework.router import route, dispatch
from kind_knight_framework.web import Request, Response, json_response

@route("GET", r"/hello")
async def hello(request: Request) -> Response:
    return json_response({"msg": "hello"})

async def app(scope, receive, send):
    if scope["type"] != "http":
        return
    body = b""
    while True:
        event = await receive()
        body += event.get("body", b"")
        if not event.get("more_body"):
            break
    request = Request.from_scope(scope, body)
    response = await dispatch(request)
    await send({"type": "http.response.start", "status": response.status, "headers": [(k.encode(), v.encode()) for k, v in response.headers.items()]})
    await send({"type": "http.response.body", "body": response.body})
```

Run with `uvicorn myapp:app`.

## Features

* **Router** – register routes with a decorator; dispatch handles path matching and method filtering.
* **Static** – serve files from a `static` directory with ETag support and in‑memory caching.
* **Auth** – signed‑cookie sessions, CSRF validation, origin checks – no server‑side store.
* **Rate limit** – sliding‑window per‑user/IP limiter.
* **SQLite** – connection helpers, pragma settings, and migration helper.
* **Web primitives** – `Request`, `Response`, `HTTPError`, `json_response`, etc.

## Extending

Add your own modules (e.g., database models, business logic) on top of this foundation.  The framework is intentionally lightweight so you can drop in any async framework (FastAPI, Starlette, plain ASGI, etc.) if you prefer.

## License

MIT – see the original project’s LICENSE for details.
