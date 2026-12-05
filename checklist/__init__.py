"""Collaborative Checklists v3.

The framework supplies the web pipeline, sessions, OAuth and database helpers.
This package contains only the checklist behaviour: the shell, lists, sharing
and the offline client.
"""

from __future__ import annotations

from pathlib import Path

__version__ = "3.0.1"

# Repository root: `.env`, `static/` and the deploy files live here.
APP_DIR = Path(__file__).resolve().parent.parent
