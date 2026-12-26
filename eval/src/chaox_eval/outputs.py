"""What a run produced (from its C4 recording), in the shape the behaviour checks read."""

from __future__ import annotations

import csv
from collections.abc import Callable, Iterable
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

import numpy as np

from .recording import MetricRow, Recording

# Spatial channel kinds the checks can read: points (xy, shape (n, 2)), grid (values, 2D) and network (nodes).
SpatialFrames = list[tuple[int, dict[str, Any]]]


@dataclass
class MetricSeries:
    """One metric over a run: one sample per step that emitted it, in step order."""

    name: str
    steps: np.ndarray
    t: np.ndarray
    values: np.ndarray

    def __len__(self) -> int:
        return len(self.values)


@dataclass
class RunOutputs:
    steps_requested: int
    dt: float
    metrics: dict[str, MetricSeries]
    summary: dict[str, Any] | None = None
    logs: list[str] = field(default_factory=list)
    _spatial_loader: Callable[[], dict[str, SpatialFrames]] | None = None
    _spatial: dict[str, SpatialFrames] | None = None

    def spatial(self) -> dict[str, SpatialFrames]:
        """Spatial channels by name: a list of ``(step, payload)`` (decoded on first use)."""
        if self._spatial is None:
            self._spatial = self._spatial_loader() if self._spatial_loader else {}
        return self._spatial

    def write_metrics_csv(self, path: Path) -> None:
        rows = sorted(
            (
                (int(s), float(t), series.name, v)
                for series in self.metrics.values()
                for s, t, v in zip(series.steps, series.t, series.values, strict=True)
            ),
            key=lambda r: (r[0], r[2]),
        )
        with path.open("w", newline="", encoding="utf-8") as f:
            writer = csv.writer(f)
            writer.writerow(["step", "t", "name", "value"])
            for step, t, name, value in rows:
                writer.writerow([step, repr(t), name, "" if np.isnan(value) else repr(float(value))])


def series_from_rows(rows: Iterable[MetricRow]) -> dict[str, MetricSeries]:
    """Group long-format rows by name; a later value for the same step replaces an earlier one (as in C1)."""
    by_name: dict[str, dict[int, tuple[float, float]]] = {}
    for row in rows:
        value = np.nan if row.value is None else float(row.value)
        by_name.setdefault(row.name, {})[row.step] = (row.t, value)
    out = {}
    for name, samples in by_name.items():
        steps = sorted(samples)
        out[name] = MetricSeries(
            name,
            np.array(steps, dtype=np.int64),
            np.array([samples[s][0] for s in steps], dtype=np.float64),
            np.array([samples[s][1] for s in steps], dtype=np.float64),
        )
    return out


def from_recording(recording: Recording, steps_requested: int) -> RunOutputs:
    run = recording.run

    def spatial() -> dict[str, SpatialFrames]:
        found: dict[str, SpatialFrames] = {}
        for frame in recording.frames():
            for name, payload in (frame.get("channels") or {}).items():
                if isinstance(payload, dict) and payload.get("kind") in ("points", "grid", "network"):
                    found.setdefault(name, []).append((int(frame.get("step", 0)), payload))
        return found

    return RunOutputs(
        steps_requested=steps_requested,
        dt=float(run.get("dt") or 1.0),
        metrics=series_from_rows(recording.metric_rows()),
        summary=run.get("summary") if isinstance(run.get("summary"), dict) else None,
        logs=[str(e.get("message", "")) for e in recording.logs(limit=200)],
        _spatial_loader=spatial,
    )
