"""Shared validation of the C4 metric stream for recordings, sweeps and agent results."""

from __future__ import annotations

import csv
import math
import re
from collections.abc import Iterable, Iterator
from typing import Any

_DECIMAL = re.compile(r"[+-]?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)(?:[eE][+-]?[0-9]+)?")


def _terminated(lines: Iterable[str]) -> Iterator[str]:
    for line in lines:
        # The writer emits LF. Losing only the last digits can preserve both the count and a plausible value.
        if not line.endswith("\n"):
            raise ValueError("unterminated metric row")
        yield line


def verified_rows(
    lines: Iterable[str], run: dict[str, Any], *, max_metrics: int | None = None
) -> Iterator[tuple[int, float, str, float | None]]:
    """Validate a C4 stream. Consumers must finish the iterator before using any derived numbers."""
    section = run.get("metrics")
    expected = section.get("rows") if isinstance(section, dict) else None
    completed = run.get("steps_completed")
    if type(expected) is not int or expected < 0:
        raise ValueError("invalid metric row count")
    if type(completed) is not int or completed < 0:
        raise ValueError("invalid step count")
    previous: dict[str, int] = {}
    total = 0
    reader = csv.reader(_terminated(lines), strict=True)
    if next(reader, None) != ["step", "t", "name", "value"]:
        raise ValueError("invalid metric header")
    for row in reader:
        total += 1
        if len(row) != 4 or total > expected:
            raise ValueError("invalid metric row")
        if not row[0].isascii() or not row[0].isdigit():
            raise ValueError("invalid metric step")
        if not _DECIMAL.fullmatch(row[1]) or (row[3] and not _DECIMAL.fullmatch(row[3])):
            raise ValueError("invalid metric number")
        step, time, name = int(row[0]), float(row[1]), row[2]
        value = float(row[3]) if row[3] else None
        if (
            not previous.get(name, -1) < step <= completed
            or not math.isfinite(time)
            or (value is not None and not math.isfinite(value))
        ):
            raise ValueError("invalid metric observation")
        previous[name] = step
        if not name.strip() or len(name) > 200 or (max_metrics is not None and len(previous) > max_metrics):
            raise ValueError("invalid metric names")
        yield step, time, name, value
    if total != expected:
        raise ValueError("incomplete metric file")
