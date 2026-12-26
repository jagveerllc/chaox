from functools import cache

import numpy as np

from ..checks import Check, align
from . import Task

SIZE, HOT, STEPS, DT = 50, 100.0, 500, 0.2

PROMPT = """\
Simulate heat spreading through a 50 × 50 metal plate. The temperature starts at 0 everywhere except a \
10 × 10 square in one corner of the plate (touching two of its edges), which starts at 100. The edges are \
insulated: no heat flows in or out. Use the explicit finite-difference scheme for the heat equation \
(the 5-point Laplacian) with diffusivity 1 and a grid spacing of 1.

Emit these metrics every step:
- `total_heat`: the sum of the temperatures of all cells
- `max_temp` and `min_temp`: the highest and lowest cell temperature
- `corner_temp`: the temperature of the cell in the opposite corner

Show the plate as a heatmap. It will run for 500 steps of dt = 0.2 (stable for this scheme)."""


@cache
def reference() -> tuple[np.ndarray, np.ndarray]:
    """Max and opposite-corner temperature after each step, from the scheme the prompt describes."""
    t = np.zeros((SIZE, SIZE))
    t[:10, :10] = HOT
    highs, corners = [t.max()], [t[-1, -1]]
    for _ in range(STEPS):
        p = np.pad(t, 1, mode="edge")
        t = t + DT * (p[:-2, 1:-1] + p[2:, 1:-1] + p[1:-1, :-2] + p[1:-1, 2:] - 4 * t)
        highs.append(t.max())
        corners.append(t[-1, -1])
    return np.array(highs), np.array(corners)


def check(c: Check) -> None:
    total, hi, lo = c.metric("total_heat"), c.metric("max_temp"), c.metric("min_temp")
    corner = c.metric("corner_temp")
    c.expect(
        abs(total.first - 10_000) <= 100,
        f"a 10 × 10 square at 100 holds 10,000 units of heat, but {total.label} starts at {total.first:.6g}",
    )
    c.conserved(total, rel=1e-3, label=f"{total.label} (the edges are insulated)")
    # The maximum principle: the hottest cell only cools, the coldest only warms, nothing leaves [0, 100].
    c.nonincreasing(hi, tol=1e-6 * HOT)
    c.nondecreasing(lo, tol=1e-6 * HOT)
    c.at_most(hi, HOT, tol=1e-6)
    c.at_least(lo, 0.0, tol=1e-6)
    # The scheme's own numbers: how fast the corner cools (the diffusivity, dt and the insulated corner) and how
    # little heat reaches the far corner (periodic edges would make it a neighbour of the hot one).
    high_ref, corner_ref = reference()
    steps, (h, k) = align(hi, corner)
    best: tuple[float, float, int] | None = None
    for offset in (-1, 0, 1):  # a metric emitted before the update is a step behind
        i = steps + offset
        ok = (i >= 0) & (i <= STEPS)
        if not ok.any():
            continue
        rel = np.abs(h[ok] - high_ref[i[ok]]) / high_ref[i[ok]]
        gap = np.abs(k[ok] - corner_ref[i[ok]])
        score = (float(rel.max()), float(gap.max()), offset)
        if best is None or score[:2] < best[:2]:
            best = score
    if c.expect(best is not None, f"{hi.label} has no samples within the run"):
        assert best is not None
        c.expect(
            best[0] <= 0.03,
            f"{hi.label} differs from the scheme by up to {best[0]:.1%}: wrong diffusivity, "
            "time step, stencil or edges",
        )
        c.expect(
            best[1] <= 0.03 * corner_ref[-1] + 0.05,
            f"{corner.label} differs from the scheme by up to "
            f"{best[1]:.3g} (the far corner barely warms: {corner_ref[-1]:.3g} at the end)",
        )
    c.shows("grid", "the plate", shape=(SIZE, SIZE))


TASK = Task(
    id="heat_diffusion",
    title="Heat diffusion with insulated edges",
    difficulty="easy",
    prompt=PROMPT,
    steps=STEPS,
    dt=DT,
    metrics=("total_heat", "max_temp", "min_temp", "corner_temp"),
    check=check,
    stochastic=False,
)
