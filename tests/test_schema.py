"""App migration coverage for a fresh database."""

from __future__ import annotations

import sqlite3

from kind_knight_framework import database


def _columns(path, table):
    conn = sqlite3.connect(path)
    try:
        return {row[1] for row in conn.execute(f"PRAGMA table_info({table})")}
    finally:
        conn.close()


def test_empty_database_path_keeps_the_default_filename(monkeypatch):
    from checklist import APP_DIR
    from checklist.config import settings_from_env

    monkeypatch.setenv("DATABASE_PATH", "")
    assert settings_from_env().database_path == APP_DIR / "checklist.db"

    monkeypatch.delenv("DATABASE_PATH", raising=False)
    assert settings_from_env().database_path == APP_DIR / "checklist.db"


def test_fresh_database_reaches_app_schema(app_settings, client):
    from checklist.schema import APP_MIGRATIONS

    # Database initialisation is deferred to lifespan startup / first
    # request, so drive one request before inspecting the file directly.
    assert client.get("/health").status == 200

    conn = sqlite3.connect(app_settings.database_path)
    try:
        version = conn.execute("PRAGMA user_version").fetchone()[0]
        tables = {
            row[0]
            for row in conn.execute(
                "SELECT name FROM sqlite_master WHERE type = 'table'"
            )
        }
    finally:
        conn.close()

    assert version == 6
    assert {
        "invite_tokens",
        "list_blocks",
        "activity",
        "idempotency",
    } <= tables

    assert {"version", "reset_hour", "reset_tz", "next_reset_at"} <= _columns(
        app_settings.database_path, "lists"
    )
    assert {
        "category",
        "completed_at",
        "completed_by",
        "deleted_at",
        "updated_at",
    } <= _columns(app_settings.database_path, "tasks")
    assert {"role", "joined_at", "via_token_id"} <= _columns(
        app_settings.database_path, "list_shares"
    )

    # A restart must be a no-op rather than an attempted second migration.
    assert database.init_db(extra_migrations=APP_MIGRATIONS) == 6
