"""Kind Knight Framework package.

Optional feature loader.
"""

import json
import importlib
import logging
import os
from pathlib import Path

# Load optional features from optional.json
_optional_path = Path(__file__).parent / "optional.json"

_LOGGER = logging.getLogger(__name__)


def _load_optional():
    if not _optional_path.is_file():
        return
    try:
        data = json.loads(_optional_path.read_text(encoding="utf-8"))
    except Exception as exc:  # pragma: no cover
        _LOGGER.warning("Failed to read optional.json: %s", exc)
        return
    features = data.get("features", [])
    if not isinstance(features, list):
        _LOGGER.warning("Optional features should be a list, got %s", type(features))
        return
    for name in features:
        try:
            importlib.import_module(f".optional.{name}", __name__)
        except Exception as exc:  # pragma: no cover
            _LOGGER.warning("Failed to load optional feature %s: %s", name, exc)

# Loading on import keeps behaviour backwards compatible.
_load_optional()

