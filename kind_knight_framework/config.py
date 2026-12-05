"""Configuration for the framework."""

from __future__ import annotations

import os
from dataclasses import dataclass
from pathlib import Path

BASE_DIR = Path(__file__).resolve().parent

# Load environment variables from .env if present


def load_env_file(path: Path) -> None:
    try:
        text = path.read_text(encoding="utf-8")
    except OSError:
        return
    for raw in text.splitlines():
        line = raw.strip()
        if not line or line.startswith("#"):
            continue
        if line.startswith("export "):
            line = line[len("export ") :].lstrip()
        if "=" not in line:
            continue
        key, value = line.split("=", 1)
        key = key.strip()
        value = value.strip()
        if len(value) >= 2 and value[0] == value[-1] and value[0] in "\"'":
            value = value[1:-1]
        if key:
            os.environ.setdefault(key, value)


load_env_file(BASE_DIR / ".env")

SESSION_MAX_AGE = 60 * 60 * 24 * 30


def _flag(name: str, default: bool) -> bool:
    raw = os.getenv(name)
    if raw is None or not raw.strip():
        return default
    return raw.strip().lower() in {"1", "true", "yes", "on"}


def _int(name: str, default: int, minimum: int = 1) -> int:
    raw = os.getenv(name, "").strip()
    try:
        value = int(raw)
    except ValueError:
        return default
    return value if value >= minimum else default


@dataclass(frozen=True)
class Settings:
    base_dir: Path
    database_path: Path
    session_secret: str
    session_cookie_secure: bool
    csp_enabled: bool
    dev_auth_enabled: bool
    google_client_id: str
    google_client_secret: str
    public_base_url: str
    rate_limit_enabled: bool
    rate_limit_requests: int
    rate_limit_window: int
    rate_limit_auth_requests: int
    rate_limit_auth_window: int
    host: str
    port: int

    @property
    def cookie_name(self) -> str:
        return "__Host-checklist" if self.session_cookie_secure else "checklist_session"

    @property
    def google_configured(self) -> bool:
        return bool(self.google_client_id and self.google_client_secret)


# Load settings from environment

settings = Settings(
    base_dir=BASE_DIR,
    database_path=Path(os.getenv("DATABASE_PATH", "checklist.db")),
    session_secret=os.getenv("SESSION_SECRET", ""),
    session_cookie_secure=_flag("SESSION_COOKIE_SECURE", False),
    csp_enabled=_flag("CSP_ENABLED", True),
    dev_auth_enabled=_flag("DEV_AUTH_ENABLED", False),
    google_client_id=os.getenv("GOOGLE_CLIENT_ID", ""),
    google_client_secret=os.getenv("GOOGLE_CLIENT_SECRET", ""),
    public_base_url=os.getenv("PUBLIC_BASE_URL", ""),
    rate_limit_enabled=_flag("RATE_LIMIT_ENABLED", True),
    rate_limit_requests=_int("RATE_LIMIT_REQUESTS", 600),
    rate_limit_window=_int("RATE_LIMIT_WINDOW", 60),
    rate_limit_auth_requests=_int("RATE_LIMIT_AUTH_REQUESTS", 20),
    rate_limit_auth_window=_int("RATE_LIMIT_AUTH_WINDOW", 60),
    host=os.getenv("HOST", "127.0.0.1"),
    port=_int("PORT", 8000),
)
