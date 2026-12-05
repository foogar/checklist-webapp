"""Simple tests for the framework."""

# import pytest
from kind_knight_framework.router import route, dispatch
from kind_knight_framework.web import Request, Response


@route("GET", r"/hello")
async def hello(request: Request) -> Response:
    return Response(body=b"Hello")


# @pytest.mark.asyncio
async def test_route_dispatch():
    req = Request(
        method="GET",
        path="/hello",
        query={},
        headers={},
        cookies={},
        body=b"",
        client_host="127.0.0.1",
        scheme="http",
    )
    res = await dispatch(req)
    assert res.status == 200
    assert res.body == b"Hello"
