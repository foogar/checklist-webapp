"""Pytest setup for the v3 suite.

Environment is set before the app is imported: the framework reads ``.env`` and
the process environment at import time.
"""

from __future__ import annotations

import atexit
import os
import shutil
import sys
import tempfile
from dataclasses import replace
from pathlib import Path

import pytest

TESTS_DIR = Path(__file__).resolve().parent
ROOT = TESTS_DIR.parent
WORKDIR = Path(tempfile.mkdtemp(prefix="checklist-v3-test-"))
atexit.register(shutil.rmtree, WORKDIR, ignore_errors=True)

os.environ["DATABASE_PATH"] = str(WORKDIR / "bootstrap.db")
os.environ["SESSION_SECRET"] = "z" * 48
os.environ["DEV_AUTH_ENABLED"] = "1"
os.environ["RATE_LIMIT_ENABLED"] = "0"
os.environ["PUBLIC_BASE_URL"] = "http://testserver"
os.environ["OAUTH_GOOGLE_CLIENT_ID"] = "test-google-id"
os.environ["OAUTH_GOOGLE_CLIENT_SECRET"] = "test-google-secret"
os.environ["OAUTH_GITHUB_CLIENT_ID"] = "test-github-id"
os.environ["OAUTH_GITHUB_CLIENT_SECRET"] = "test-github-secret"
os.environ["OAUTH_GITHUB_TRUST_EMAIL"] = "1"
for _name in (
    "OAUTH_FACEBOOK_CLIENT_ID",
    "OAUTH_FACEBOOK_CLIENT_SECRET",
    "FACEBOOK_CLIENT_ID",
    "FACEBOOK_CLIENT_SECRET",
):
    os.environ.pop(_name, None)

# The v2 unittest suite still drives the old root modules; it is ported file by
# file into pytest, so keep it out of collection until then.
collect_ignore = ["test_api.py"]

if str(TESTS_DIR) not in sys.path:
    sys.path.insert(0, str(TESTS_DIR))


@pytest.fixture
def app_settings(tmp_path):
    from checklist import APP_DIR
    from kind_knight_framework import Settings

    return replace(
        Settings.from_env(APP_DIR),
        database_path=tmp_path / "test.db",
        session_secret="z" * 48,
        session_cookie_secure=False,
        dev_auth_enabled=True,
        rate_limit_enabled=False,
        public_base_url="http://testserver",
    )


@pytest.fixture
def client(app_settings):
    from asgi_client import TestClient
    from checklist.main import create_app

    return TestClient(create_app(app_settings))
