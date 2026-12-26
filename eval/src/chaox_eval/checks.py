"""The toolkit behaviour checks are written with.

A check gets a :class:`Check` and calls ``expect`` (or the helpers built on it) for each property a correct
model has. Every failed expectation is recorded with a concrete message; data a check can't do without (a
metric that was never emitted, non-finite values) stops it with :class:`CheckAbort`.

Metric names are matched leniently, because each prompt names the metrics but models vary the spelling:
exact first, then ignoring case, spaces, ``_`` and ``-`` (``Queue length`` = ``queue_length``), then ignoring
a trailing plural ``s``.
"""

from __future__ import annotations

import re
import traceback
from collections.abc import Callable, Mapping
from dataclasses import dataclass, field
from typing import Any

import numpy as np

from .outputs import MetricSeries, RunOutputs, SpatialFrames


class CheckAbort(Exception):
    """The check can't go on (missing or unusable data); the message says why."""


@dataclass
class CheckResult:
    passed: bool
    failures: list[str] = field(default_factory=list)
    error: str | None = None  # the check itself raised: a bug in the check, not in the model's code

    def to_json(self) -> dict[str, Any]:
        return {"passed": self.passed, "failures": self.failures, "error": self.error}


def _norm(name: str) -> str:
    return re.sub(r"[^a-z0-9]", "", name.lower())


def find_name(wanted: str, available: list[str]) -> str | None:
    if wanted in available:
        return wanted
    for key in (_norm, lambda s: _norm(s).rstrip("s")):
        target = key(wanted)
        matches = [name for name in available if key(name) == target]
        if matches:
            return matches[0]
    return None


class Series:
    """A metric's samples, with the helpers checks use most."""

    def __init__(self, series: MetricSeries, label: str, steps_requested: int):
        self.name = series.name
        self.label = label
        self.steps = series.steps
        self.t = series.t
        self.values = series.values
        self.steps_requested = steps_requested

    def __len__(self) -> int:
        return len(self.values)

    @property
    def first(self) -> float:
        return float(self.values[0])

    @property
    def last(self) -> float:
        return float(self.values[-1])

    @property
    def min(self) -> float:
        return float(self.values.min())

    @property
    def max(self) -> float:
        return float(self.values.max())

    def window(self, start: float, end: float) -> np.ndarray:
        """Values from the part of the run between two fractions of the requested steps (``0.5, 1.0``)."""
        lo, hi = start * self.steps_requested, end * self.steps_requested
        picked = self.values[(self.steps >= lo) & (self.steps <= hi)]
        if len(picked) == 0:
            raise CheckAbort(f"{self.label} has no samples between {start:.0%} and {end:.0%} of the run")
        return picked

    def step_of(self, index: int) -> int:
        return int(self.steps[index])


class Check:
    def __init__(self, outputs: Mapping[str, RunOutputs]):
        self.outputs = outputs
        self.failures: list[str] = []

    def run(self, run: str = "default") -> RunOutputs:
        if run not in self.outputs:
            raise CheckAbort(f"run {run!r} has no outputs")
        return self.outputs[run]

    # --- data ---------------------------------------------------------------------------------------------

    def metric(self, name: str, *, run: str = "default", min_samples: int = 10, finite: bool = True) -> Series:
        out = self.run(run)
        found = find_name(name, list(out.metrics))
        where = "" if run == "default" else f" in run {run!r}"
        if found is None:
            emitted = ", ".join(f"`{n}`" for n in list(out.metrics)[:12]) or "none"
            raise CheckAbort(f"metric `{name}` was not emitted{where} (metrics emitted: {emitted})")
        series = out.metrics[found]
        label = f"`{found}`{where}"
        if len(series) < min_samples:
            raise CheckAbort(f"{label} has {len(series)} samples; the check needs at least {min_samples}")
        if finite:
            bad = ~np.isfinite(series.values)
            if bad.any():
                first = int(series.steps[np.argmax(bad)])
                raise CheckAbort(f"{label} has {int(bad.sum())} missing or non-finite values (first at step {first})")
        return Series(series, label, out.steps_requested)

    def spatial(self, name: str, kind: str, *, run: str = "default", min_frames: int = 2) -> SpatialFrames:
        out = self.run(run)
        channels = out.spatial()
        found = find_name(name, [n for n, frames in channels.items() if frames and frames[0][1].get("kind") == kind])
        if found is None:
            raise CheckAbort(
                f"no {kind} channel named `{name}` (spatial channels: "
                f"{', '.join(f'`{n}`' for n in channels) or 'none'})"
            )
        frames = channels[found]
        if len(frames) < min_frames:
            raise CheckAbort(f"{kind} channel `{found}` has {len(frames)} frames; the check needs {min_frames}")
        return frames

    def shows(
        self,
        kind: str,
        what: str,
        *,
        run: str = "default",
        items: int | None = None,
        shape: tuple[int, int] | None = None,
    ) -> SpatialFrames | None:
        """A spatial channel of ``kind`` (any name) showing ``what``, as a prompt asks: with ``items`` points, or
        a grid of ``shape`` (either way round). Records a failure and returns None if there is none."""
        found: list[str] = []
        for name, frames in self.run(run).spatial().items():
            if not frames or frames[-1][1].get("kind") != kind:
                continue
            found.append(name)
            last = frames[-1][1]
            if kind == "points" and (items is None or len(np.asarray(last["xy"]).reshape(-1, 2)) == items):
                return frames
            if kind == "grid" and (shape is None or np.shape(last["values"]) in (shape, shape[::-1])):
                return frames
            if kind == "network" and (items is None or _node_count(last) == items):
                return frames
        unit = "nodes" if kind == "network" else "points"
        size = f" of {items} {unit}" if items else f" of {shape[0]} × {shape[1]} cells" if shape else ""
        others = f" (it has {', '.join(f'`{n}`' for n in found)})" if found else ""
        self.expect(False, f"the prompt asks to show {what}, but no {kind} channel{size} shows it{others}")
        return None

    # --- expectations -------------------------------------------------------------------------------------

    def expect(self, ok: bool | np.bool_, message: str) -> bool:
        if not ok:
            self.failures.append(message)
        return bool(ok)

    def at_least(self, s: Series, low: float, *, tol: float = 0.0) -> bool:
        i = int(np.argmin(s.values))
        return self.expect(
            s.values[i] >= low - tol,
            f"{s.label} fell to {s.values[i]:.6g} at step {s.step_of(i)} (must stay at least {low:g})",
        )

    def at_most(self, s: Series, high: float, *, tol: float = 0.0) -> bool:
        i = int(np.argmax(s.values))
        return self.expect(
            s.values[i] <= high + tol,
            f"{s.label} rose to {s.values[i]:.6g} at step {s.step_of(i)} (must stay at most {high:g})",
        )

    def conserved(self, s: Series, *, rel: float = 0.0, abs_tol: float = 0.0, label: str | None = None) -> bool:
        """The series stays at its first value within ``abs_tol + rel * |first|``."""
        dev = np.abs(s.values - s.values[0])
        i = int(np.argmax(dev))
        allowed = abs_tol + rel * abs(s.values[0])
        return self.expect(
            dev[i] <= allowed,
            f"{label or s.label} is not conserved: {s.values[0]:.6g} at step "
            f"{s.step_of(0)} but {s.values[i]:.6g} at step {s.step_of(i)} "
            f"(allowed drift {allowed:.3g})",
        )

    def nondecreasing(self, s: Series, *, tol: float = 0.0) -> bool:
        drops = np.diff(s.values)
        i = int(np.argmin(drops)) if len(drops) else 0
        return self.expect(
            len(drops) == 0 or drops[i] >= -tol,
            f"{s.label} must never decrease but went from "
            f"{s.values[i]:.6g} to {s.values[i + 1]:.6g} at step {s.step_of(i + 1)}",
        )

    def nonincreasing(self, s: Series, *, tol: float = 0.0) -> bool:
        rises = np.diff(s.values)
        i = int(np.argmax(rises)) if len(rises) else 0
        return self.expect(
            len(rises) == 0 or rises[i] <= tol,
            f"{s.label} must never increase but went from "
            f"{s.values[i]:.6g} to {s.values[i + 1]:.6g} at step {s.step_of(i + 1)}",
        )

    def whole_numbers(self, s: Series) -> bool:
        off = np.abs(s.values - np.round(s.values))
        i = int(np.argmax(off))
        return self.expect(off[i] < 1e-6, f"{s.label} must be a count but is {s.values[i]:.6g} at step {s.step_of(i)}")


def _node_count(payload: dict[str, Any]) -> int:
    nodes = payload.get("nodes")
    if isinstance(nodes, int | float):
        return int(nodes)
    return len(nodes) if isinstance(nodes, list | tuple) else -1


def align(*series: Series) -> tuple[np.ndarray, list[np.ndarray]]:
    """The steps every series has a sample for, and each series' values at those steps."""
    common = series[0].steps
    for s in series[1:]:
        common = np.intersect1d(common, s.steps)
    if len(common) == 0:
        raise CheckAbort("the metrics " + ", ".join(s.label for s in series) + " share no steps")
    return common, [s.values[np.searchsorted(s.steps, common)] for s in series]


def run_check(check: Callable[[Check], None], outputs: Mapping[str, RunOutputs]) -> CheckResult:
    c = Check(outputs)
    try:
        check(c)
    except CheckAbort as e:
        c.failures.append(str(e))
    except Exception:
        return CheckResult(False, c.failures, error=traceback.format_exc(limit=6))
    return CheckResult(not c.failures, c.failures)
