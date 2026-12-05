"""v2 -> v3 migration tests.

The synthetic fixture covers the shape in CI. Set ``CHECKLIST_V2_DB`` to a real
v2 backup to run the same checks against production data without committing it.
"""

from __future__ import annotations

import os
import shutil
import sqlite3
from dataclasses import replace
from pathlib import Path

import pytest

from kind_knight_framework import Settings, database

from checklist import APP_DIR
from checklist.schema import APP_MIGRATIONS

V2_SCHEMA = """
CREATE TABLE users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    email TEXT UNIQUE NOT NULL,
    name TEXT,
    google_sub TEXT,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE lists (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL,
    title TEXT NOT NULL,
    is_resettable BOOLEAN DEFAULT 0,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    version INTEGER NOT NULL DEFAULT 1,
    updated_at TEXT,
    reset_hour INTEGER,
    reset_tz TEXT,
    next_reset_at TEXT,
    FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE
);
CREATE TABLE list_shares (
    list_id INTEGER NOT NULL,
    user_id INTEGER NOT NULL,
    role TEXT NOT NULL DEFAULT 'editor',
    created_at TEXT,
    joined_at TEXT,
    via_token_id INTEGER,
    PRIMARY KEY(list_id, user_id)
);
CREATE TABLE tasks (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    list_id INTEGER NOT NULL,
    title TEXT NOT NULL,
    status TEXT CHECK(status IN ('pending', 'completed')) DEFAULT 'pending',
    position INTEGER DEFAULT 0,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    created_by INTEGER,
    completed_at TEXT,
    completed_by INTEGER,
    updated_at TEXT,
    deleted_at TEXT,
    category TEXT
);
"""


def _make_v2_database(path: Path) -> None:
    conn = sqlite3.connect(path)
    try:
        conn.executescript(V2_SCHEMA)
        conn.execute("PRAGMA user_version=4")
        conn.execute(
            "INSERT INTO users (id, email, name, google_sub) VALUES (1, ?, ?, ?)",
            ("owner@example.com", "Owner", "google-1"),
        )
        conn.execute(
            "INSERT INTO users (id, email, name, google_sub) VALUES (2, ?, ?, NULL)",
            ("guest@example.com", "Guest"),
        )
        conn.execute(
            "INSERT INTO lists (id, user_id, title) VALUES (10, 1, 'Shopping')"
        )
        conn.execute(
            "INSERT INTO list_shares (list_id, user_id, role) VALUES (10, 2, 'editor')"
        )
        for task_id in range(1, 6):
            conn.execute(
                "INSERT INTO tasks (id, list_id, title, position) VALUES (?, 10, ?, 0)",
                (task_id, f"Task {task_id}"),
            )
        conn.commit()
    finally:
        conn.close()


def _migrate(path: Path) -> int:
    settings = replace(
        Settings.from_env(APP_DIR),
        database_path=path,
        session_secret="z" * 48,
        dev_auth_enabled=True,
        session_cookie_secure=False,
    )
    database.configure(settings)
    return database.init_db(extra_migrations=APP_MIGRATIONS)


def _assert_migrated(path: Path) -> None:
    conn = sqlite3.connect(path)
    conn.row_factory = sqlite3.Row
    try:
        assert conn.execute("PRAGMA user_version").fetchone()[0] == 6
        users = [dict(row) for row in conn.execute("SELECT * FROM users ORDER BY id")]
        assert [user["id"] for user in users] == [1, 2]
        assert [user["email"] for user in users] == [
            "owner@example.com",
            "guest@example.com",
        ]
        assert "google_sub" not in users[0]

        accounts = [
            dict(row)
            for row in conn.execute(
                "SELECT user_id, provider, subject, email, email_verified "
                "FROM oauth_accounts ORDER BY user_id"
            )
        ]
        assert accounts == [
            {
                "user_id": 1,
                "provider": "google",
                "subject": "google-1",
                "email": "owner@example.com",
                "email_verified": 1,
            }
        ]

        # v2 displayed equal positions by descending id; the migration keeps
        # that order but spaces the values out.
        order = [
            row[0]
            for row in conn.execute(
                "SELECT id FROM tasks WHERE list_id = 10 ORDER BY position ASC"
            )
        ]
        assert order == [5, 4, 3, 2, 1]
        assert conn.execute(
            "SELECT count(*) FROM tasks WHERE position = 0"
        ).fetchone()[0] == 0
        assert conn.execute(
            "SELECT count(*) FROM lists WHERE updated_at IS NULL"
        ).fetchone()[0] == 0
    finally:
        conn.close()


def test_synthetic_v2_database_migrates(app_settings, tmp_path):
    path = tmp_path / "v2.db"
    _make_v2_database(path)

    assert _migrate(path) == 6
    _assert_migrated(path)

    # A restart must not attempt the migration again.
    assert _migrate(path) == 6


@pytest.mark.skipif(
    not os.getenv("CHECKLIST_V2_DB"),
    reason="set CHECKLIST_V2_DB to a real v2 backup to run this test",
)
def test_real_v2_backup_migrates(tmp_path):
    source = Path(os.environ["CHECKLIST_V2_DB"])
    path = tmp_path / "prod-copy.db"
    shutil.copy2(source, path)

    conn = sqlite3.connect(path)
    conn.row_factory = sqlite3.Row
    try:
        before = {
            "users": conn.execute("SELECT count(*) FROM users").fetchone()[0],
            "lists": conn.execute("SELECT count(*) FROM lists").fetchone()[0],
            "tasks": conn.execute("SELECT count(*) FROM tasks").fetchone()[0],
            "google_subs": conn.execute(
                "SELECT count(*) FROM users "
                "WHERE google_sub IS NOT NULL AND google_sub != ''"
            ).fetchone()[0],
        }
    finally:
        conn.close()

    assert _migrate(path) == 6

    conn = sqlite3.connect(path)
    conn.row_factory = sqlite3.Row
    try:
        after = {
            "users": conn.execute("SELECT count(*) FROM users").fetchone()[0],
            "lists": conn.execute("SELECT count(*) FROM lists").fetchone()[0],
            "tasks": conn.execute("SELECT count(*) FROM tasks").fetchone()[0],
        }
        accounts = conn.execute(
            "SELECT count(*) FROM oauth_accounts WHERE provider = 'google'"
        ).fetchone()[0]
        columns = {
            row[1] for row in conn.execute("PRAGMA table_info(users)")
        }
        version = conn.execute("PRAGMA user_version").fetchone()[0]
        integrity = conn.execute("PRAGMA integrity_check").fetchone()[0]
    finally:
        conn.close()

    assert before["users"] == after["users"]
    assert before["lists"] == after["lists"]
    assert before["tasks"] == after["tasks"]
    assert accounts == before["google_subs"]
    assert "google_sub" not in columns
    assert version == 6
    assert integrity == "ok"
