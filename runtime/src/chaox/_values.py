"""Small helpers that several commands and the MCP tools share: values of unknown type, values as text, and the time."""

from __future__ import annotations

import json
import math
from datetime import UTC, datetime
from typing import Any

__all__ = ["clipped", "now", "number", "show", "whole"]


def whole(value: Any) -> int | None:
    """``value`` when it is an integer (true and false aren't), else None."""
    return value if isinstance(value, int) and not isinstance(value, bool) else None


def number(value: Any) -> int | float | None:
    """``value`` when it is a finite number (an integer too large for a float isn't one), else None."""
    if isinstance(value, bool) or not isinstance(value, int | float):
        return None
    try:
        return value if math.isfinite(value) else None
    except OverflowError:
        return None


def clipped(value: Any, limit: int) -> str | None:
    """The first ``limit`` characters when it is text, else None."""
    return value[:limit] if isinstance(value, str) else None


def show(value: Any, limit: int = 120) -> str:
    """Any value as short text: numbers with 6 significant digits, "none" for None, text as it is, the rest as JSON."""
    if isinstance(value, float):
        text = f"{value:.6g}"
    elif value is None:
        text = "none"
    elif isinstance(value, str):
        text = value
    else:
        try:
            text = json.dumps(value, ensure_ascii=False, default=str)
        except (TypeError, ValueError, RecursionError):
            text = "…"
    return text if len(text) <= limit else text[: limit - 1] + "…"


def now() -> str:
    """The time in UTC, as the records keep it."""
    return datetime.now(UTC).strftime("%Y-%m-%dT%H:%M:%SZ")
