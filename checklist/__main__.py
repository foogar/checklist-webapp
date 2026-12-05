"""Command line entry point: serve, migrate, backup and restore."""

from __future__ import annotations

import argparse
import sqlite3
import sys

from kind_knight_framework import Settings, database

from . import APP_DIR
from .schema import APP_MIGRATIONS


def _backup(source_path: str, out_path: str) -> int:
    source = sqlite3.connect(source_path)
    try:
        destination = sqlite3.connect(out_path)
        try:
            source.backup(destination)
        finally:
            destination.close()
    finally:
        source.close()
    print(f"Backed up {source_path} to {out_path}")
    return 0


def _restore(source_path: str, target_path: str) -> int:
    source = sqlite3.connect(source_path)
    try:
        destination = sqlite3.connect(target_path)
        try:
            source.backup(destination)
        finally:
            destination.close()
    finally:
        source.close()
    print(f"Restored {source_path} to {target_path}")
    return 0


def main() -> int:
    settings = Settings.from_env(APP_DIR)

    parser = argparse.ArgumentParser(description="Collaborative Checklists")
    subparsers = parser.add_subparsers(dest="command")

    subparsers.add_parser("serve", help="run the server (default)")
    backup_parser = subparsers.add_parser("backup", help="write a consistent copy")
    backup_parser.add_argument("--out", required=True)
    restore_parser = subparsers.add_parser("restore", help="replace the database")
    restore_parser.add_argument("--from", dest="source", required=True)
    subparsers.add_parser("migrate", help="apply pending migrations and exit")

    args = parser.parse_args()

    if args.command == "backup":
        return _backup(str(settings.database_path), args.out)
    if args.command == "restore":
        return _restore(args.source, str(settings.database_path))
    if args.command == "migrate":
        database.configure(settings)
        print(database.init_db(extra_migrations=APP_MIGRATIONS))
        return 0

    if settings.dev_auth_enabled:
        print(
            "\n"
            "  *** DEV_AUTH_ENABLED is ON ***\n"
            "  /auth/dev-login can sign you in as ANY email address, with no\n"
            "  password and no provider check. Never enable this on a deployment\n"
            "  reachable by anyone else.\n",
            file=sys.stderr,
        )

    import uvicorn

    uvicorn.run(
        "checklist.main:app",
        host=settings.host,
        port=settings.port,
        log_level="info",
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
