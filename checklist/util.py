"""Small shared helpers."""

from __future__ import annotations

from datetime import datetime, timezone


def utcnow() -> str:
    """Return the current UTC time in the compact form the API uses.

    The database stores TEXT timestamps. Writing them from one helper keeps
    SQLite's default ``CURRENT_TIMESTAMP`` format and the application's
    ``...Z`` format from mixing.
    """

    return (
        datetime.now(timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z")
    )
