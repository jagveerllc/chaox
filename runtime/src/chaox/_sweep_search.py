"""A sweep that searches (C15): differential evolution, in rounds.

The first round spreads its tries evenly over the axes. In each round after it, every try starts from one of the best so
far and moves towards the best of all, and by the difference of two others, and replaces the one it started from when it
did at least as well.

A try is a place in the unit cube, one coordinate per axis. The tries of a round follow from the spec and how the rounds
before it did, and nothing else: they are worked out again wherever they are needed. So this must never change what an
existing spec tries. ``backend/Chaox.Application/Sweeps/SweepSearch.cs`` does the same sums, and the tests of both
expect the same tries.
"""

from __future__ import annotations

import math
from collections.abc import Callable, Iterable
from dataclasses import dataclass
from typing import Any

from ._values import number

__all__ = ["Goal", "round_for", "tries"]


@dataclass
class Goal:
    """What a search looks for: a number that should be low, high or near ``target``. ``metric`` is a number of
    ``summary()``, else a metric's last value, by its name or as the results' columns have it."""

    metric: str
    highest: bool = False
    target: float | None = None

    @property
    def columns(self) -> list[str]:
        """The columns that may hold the goal's number, the likeliest first."""
        key = self.metric.replace("\\", "\\\\").replace(".", "\\.")
        return ["summary." + self.metric, "summary." + key, self.metric]

    def distance(self, value: float | None) -> float:
        """How far a try with this number is from the goal: lower is better, and no number is the worst."""
        if value is None:
            return math.inf
        if self.target is not None:
            return abs(value - self.target)
        return -value if self.highest else value

    def to_json(self) -> dict[str, Any]:
        aim: Any = "highest" if self.highest else "lowest"
        if self.target is not None:
            aim = int(self.target) if self.target.is_integer() and abs(self.target) < 1e15 else self.target
        return {"metric": self.metric, "aim": aim}


def average(numbers: Iterable[Any], count: int) -> float | None:
    """The average of a try's ``count`` runs, or None when one of them has no number."""
    total, seen = 0.0, 0
    for value in numbers:
        if number(value) is None:
            return None
        total += value
        seen += 1
    mean = total / count
    return mean if seen == count and math.isfinite(mean) else None


def round_for(axes: int) -> int:
    """Tries per round: few enough to learn often, enough to tell the axes apart."""
    return min(max(2 * axes + 4, 8), 32)


def tries(axes: int, samples: int, size: int, draw: Callable[[], float], distances: list[float]) -> list[list[float]]:
    """The tries of every round whose earlier rounds are in ``distances`` (one per try, whole rounds). ``draw`` gives
    random numbers from 0 to 1, from the spec's own seed."""

    def below(count: int) -> int:
        return int(draw() * count)

    first = min(size, samples)
    out = [[0.0] * axes for _ in range(first)]
    for a in range(axes):
        # The axis in as many equal parts as tries, each part used once.
        parts = list(range(first))
        for i in range(first - 1, 0, -1):
            j = below(i + 1)
            parts[i], parts[j] = parts[j], parts[i]
        for i in range(first):
            out[i][a] = (parts[i] + draw()) / first

    best = list(range(first))
    for start in range(size, samples, size):
        if start > len(distances):
            break
        if start > size:
            for i in range(size):
                if distances[start - size + i] <= distances[best[i]]:
                    best[i] = start - size + i
        top = out[min(best, key=lambda t: distances[t])]
        for i in range(min(size, samples - start)):
            # Two others, different from each other and from this one.
            one = below(size - 1)
            one += one >= i
            two = below(size - 2)
            for taken in sorted((i, one)):
                two += two >= taken

            origin = out[best[i]]
            pace = 0.4 + 0.5 * draw()
            always = below(axes)
            place = list(origin)
            for a in range(axes):
                if draw() >= 0.9 and a != always:
                    continue
                place[a] += pace * (top[a] - origin[a]) + pace * (out[best[one]][a] - out[best[two]][a])
                if place[a] < 0:
                    place[a] = origin[a] * draw()
                elif place[a] >= 1:
                    place[a] = 1 - (1 - origin[a]) * (1 - draw())
            out.append(place)
    return out
