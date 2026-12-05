"""App settings.

The framework defaults to ``app.db``. The checklist app has always used
``checklist.db`` beside the code, so preserve that when ``DATABASE_PATH`` is
unset or left empty in ``.env``. An explicitly configured path always wins.
"""

from __future__ import annotations

import os
from dataclasses import replace

from kind_knight_framework import Settings

from . import APP_DIR


def settings_from_env() -> Settings:
    settings = Settings.from_env(APP_DIR)
    if not os.getenv("DATABASE_PATH", "").strip():
        settings = replace(settings, database_path=APP_DIR / "checklist.db")
    return settings
