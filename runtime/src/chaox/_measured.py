"""cx.measured(): real numbers for a metric, drawn over its line, and how far the line is from them."""

from __future__ import annotations

import math
from typing import Any

import numpy as np

from ._channels import ChannelError, _array, _name, _session

__all__ = ["Measured", "error_name", "measured"]


def error_name(metric: str) -> str:
    """The result number that says how far a metric is from its measured values."""
    return f"{metric} error"


class Measured:
    """One metric's measured values, compared with its line while the run goes."""

    def __init__(self, t: list[float], values: list[float]):
        self.t = t
        self.values = values
        self.compared = 0
        self._next = 0
        self._squares = 0.0
        self._last: tuple[float, float] | None = None

    def observe(self, t: float, value: float) -> None:
        """The metric is ``value`` at ``t``: compares what was measured since its value before. Between two values the
        line is straight, as the player draws it. What was measured before the first one isn't compared."""
        before, self._last = self._last, (t, value)
        while self._next < len(self.t) and self.t[self._next] <= t:
            at, given = self.t[self._next], self.values[self._next]
            self._next += 1
            if at == t:
                line = value
            elif before is None:
                continue
            else:
                line = before[1] + (value - before[1]) * ((at - before[0]) / (t - before[0]))
            self._squares += (line - given) ** 2
            self.compared += 1

    def error(self, hold_until: float | None = None) -> tuple[float | None, int]:
        """The root mean square of the differences, and how many values it compares. ``hold_until`` is the planned end
        of a run that done() ended early: until then the metric keeps its last value."""
        squares, compared = self._squares, self.compared
        if hold_until is not None and self._last is not None:
            for at, given in zip(self.t[self._next :], self.values[self._next :], strict=True):
                if at > hold_until:
                    break
                squares += (self._last[1] - given) ** 2
                compared += 1
        if not compared or not math.isfinite(squares):
            return None, compared
        return math.sqrt(squares / compared), compared

    def to_json(self) -> dict[str, list[float]]:
        return {"t": self.t, "values": self.values}


def measured(name: str, t: Any, values: Any) -> None:
    """Compare a metric with real numbers: ``cx.measured("infected", table["day"], table["cases"])`` in setup().

    The player draws them as dots over the metric's line, and the run's result gets ``"infected error"``: how far the
    line is from the dots, as the root mean square of the differences. ``t`` is in the run's own time (what step()
    emits is at ``sim.t + dt``), in any order. Rows with a missing number are left out.
    """
    session = _session("cx.measured")
    name = _name(name, "cx.measured")
    call = f"cx.measured({name!r})"
    times, numbers = _array(t, f"{call} t", np.float64), _array(values, f"{call} values", np.float64)
    if times.ndim != 1 or times.shape != numbers.shape:
        raise ChannelError(f"{call} needs one time for each value, got {times.shape} times and {numbers.shape} values")
    known = np.isfinite(times) & np.isfinite(numbers)
    times, numbers = times[known], numbers[known]
    if not times.size:
        raise ChannelError(f"{call} has no measured values")
    order = np.argsort(times, kind="stable")
    session._measure(name, Measured(times[order].tolist(), numbers[order].tolist()))
