import asyncio
from kind_knight_framework.router import dispatch
from kind_knight_framework.web import Request

# Import the test to register the route
import kind_knight_framework.tests.test_framework


async def main():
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
    print(res.status, res.body)


asyncio.run(main())
