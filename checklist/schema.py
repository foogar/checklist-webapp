"""App-owned schema migrations.

The framework owns ``PRAGMA user_version`` up to ``SCHEMA_VERSION`` (5). This
module adds the checklist columns and tables above that, so a fresh database
and an existing checklist database end up in the same shape.

Every step is idempotent: the framework may have created the base tables, and an
existing database already has some of the columns. Nothing here assumes which
case it is running against.
"""

from __future__ import annotations

import sqlite3
from typing import Callable


def _columns(conn: sqlite3.Connection, table: str) -> set[str]:
    return {row[1] for row in conn.execute(f"PRAGMA table_info({table})")}


def _add_column(conn: sqlite3.Connection, table: str, name: str, decl: str) -> None:
    """Add a column when it is missing.

    SQLite has no ``ADD COLUMN IF NOT EXISTS``. The table and column names are
    literals in this module, never request data.
    """

    if name not in _columns(conn, table):
        conn.execute(f"ALTER TABLE {table} ADD COLUMN {name} {decl}")


def _migrate_6(conn: sqlite3.Connection) -> None:
    """Bring the framework base schema up to the checklist shape."""

    # Lists: optimistic version, timestamps and the daily reset schedule.
    _add_column(conn, "lists", "version", "INTEGER NOT NULL DEFAULT 1")
    _add_column(conn, "lists", "updated_at", "TEXT")
    _add_column(conn, "lists", "reset_hour", "INTEGER")
    _add_column(conn, "lists", "reset_tz", "TEXT")
    _add_column(conn, "lists", "next_reset_at", "TEXT")

    # Tasks: author/completion metadata, soft delete and the category chip.
    _add_column(
        conn,
        "tasks",
        "created_by",
        "INTEGER REFERENCES users(id) ON DELETE SET NULL",
    )
    _add_column(conn, "tasks", "completed_at", "TEXT")
    _add_column(
        conn,
        "tasks",
        "completed_by",
        "INTEGER REFERENCES users(id) ON DELETE SET NULL",
    )
    _add_column(conn, "tasks", "updated_at", "TEXT")
    _add_column(conn, "tasks", "deleted_at", "TEXT")
    _add_column(conn, "tasks", "category", "TEXT")

    # Shares carry a role and know whether they arrived through an invite.
    _add_column(conn, "list_shares", "role", "TEXT NOT NULL DEFAULT 'editor'")
    _add_column(conn, "list_shares", "created_at", "TEXT")
    _add_column(conn, "list_shares", "joined_at", "TEXT")
    _add_column(conn, "list_shares", "via_token_id", "INTEGER")

    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS invite_tokens (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            token_hash TEXT NOT NULL UNIQUE,
            list_id INTEGER NOT NULL,
            role TEXT NOT NULL DEFAULT 'editor',
            created_by INTEGER NOT NULL,
            created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
            expires_at TEXT,
            uses INTEGER NOT NULL DEFAULT 0,
            max_uses INTEGER NOT NULL DEFAULT 1,
            revoked_at TEXT,
            FOREIGN KEY(list_id) REFERENCES lists(id) ON DELETE CASCADE,
            FOREIGN KEY(created_by) REFERENCES users(id) ON DELETE CASCADE
        )
        """
    )
    conn.execute(
        "CREATE INDEX IF NOT EXISTS idx_invite_tokens_list ON invite_tokens(list_id)"
    )

    # Removal is sticky: someone removed while an invite is circulating must
    # not be able to rejoin through it.
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS list_blocks (
            list_id INTEGER NOT NULL,
            user_id INTEGER NOT NULL,
            blocked_by INTEGER,
            created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
            PRIMARY KEY (list_id, user_id),
            FOREIGN KEY(list_id) REFERENCES lists(id) ON DELETE CASCADE,
            FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE
        )
        """
    )

    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS activity (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            list_id INTEGER NOT NULL,
            user_id INTEGER,
            action TEXT NOT NULL,
            task_id INTEGER,
            detail TEXT,
            created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
            FOREIGN KEY(list_id) REFERENCES lists(id) ON DELETE CASCADE,
            FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE SET NULL
        )
        """
    )
    conn.execute(
        "CREATE INDEX IF NOT EXISTS idx_activity_list ON activity(list_id, id DESC)"
    )

    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS idempotency (
            key TEXT PRIMARY KEY,
            user_id INTEGER NOT NULL,
            status INTEGER NOT NULL,
            response_json TEXT NOT NULL,
            created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
        )
        """
    )

    conn.execute(
        "CREATE INDEX IF NOT EXISTS idx_tasks_list_position "
        "ON tasks(list_id, deleted_at, position)"
    )

    # Backfill values that the new columns need to be meaningful. Existing
    # rows may share position 0 and were displayed by descending id; rewriting
    # them preserves what users see and leaves room to insert between two rows.
    list_ids = [row[0] for row in conn.execute("SELECT id FROM lists")]
    for list_id in list_ids:
        rows = conn.execute(
            "SELECT id FROM tasks WHERE list_id = ? ORDER BY position ASC, id DESC",
            (list_id,),
        ).fetchall()
        for index, (task_id,) in enumerate(rows, start=1):
            conn.execute(
                "UPDATE tasks SET position = ? WHERE id = ?", (index * 1024, task_id)
            )

    conn.execute("UPDATE lists SET updated_at = COALESCE(updated_at, created_at)")
    conn.execute("UPDATE tasks SET updated_at = COALESCE(updated_at, created_at)")


APP_MIGRATIONS: dict[int, Callable[[sqlite3.Connection], None]] = {6: _migrate_6}
