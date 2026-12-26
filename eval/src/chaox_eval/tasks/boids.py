import numpy as np

from ..checks import Check
from . import Task

PROMPT = """\
Boids: 100 birds in a 100 × 100 world (positions from 0 to 100) that wraps around at the edges. Each starts \
at a random position, flying in a random direction at speed 1. Each step, every bird steers by three rules: \
separation (move away from birds closer than 2), alignment (match the average velocity of birds within 10) \
and cohesion (move towards the average position of birds within 10). Then its speed is kept between 0.5 and \
2, and it moves by its velocity times dt. Distances are measured across the wrap-around edges.

Emit these metrics every step:
- `count`: the number of birds
- `mean_speed`: the birds' mean speed
- `polarization`: the length of the average of the birds' unit heading vectors (0 for random headings, 1 when \
all fly the same way)
- `nearest_distance`: the average distance from a bird to its nearest neighbour

Show the birds' positions as a 2D scatter plot named `birds`. It will run for 500 steps of dt = 1."""


def _nearest(xy: np.ndarray, world: float = 100.0) -> float:
    d = xy[None, :, :] - xy[:, None, :]
    d = (d + world / 2) % world - world / 2
    dist = np.hypot(d[..., 0], d[..., 1])
    np.fill_diagonal(dist, np.inf)
    return float(dist.min(axis=1).mean())


def check(c: Check) -> None:
    count, speed = c.metric("count"), c.metric("mean_speed")
    pol, nearest = c.metric("polarization"), c.metric("nearest_distance")
    c.conserved(count, label=f"{count.label} (birds don't appear or vanish)")
    c.expect(count.first == 100, f"there are 100 birds, not {count.first:g}")
    c.at_least(speed, 0.5, tol=0.01)
    c.at_most(speed, 2.0, tol=0.01)
    c.at_least(pol, 0.0)
    c.at_most(pol, 1.0, tol=1e-6)
    # Calibrated over 20 seeds: the reference ends at 0.80-0.98, a flock with the wrong separation at most 0.56.
    late = pol.window(0.8, 1.0).mean()
    c.expect(
        pol.first < 0.4 and late >= 0.65,
        f"alignment should order the flock (polarization 0.65 or more by "
        f"the end), but {pol.label} goes from {pol.first:.3g} to {late:.3g} (last 20%)",
    )
    c.expect(
        nearest.window(0.8, 1.0).mean() >= 0.5,
        f"separation should keep birds apart, but {nearest.label} falls to {nearest.window(0.8, 1.0).mean():.3g}",
    )
    c.expect(
        nearest.window(0.8, 1.0).mean() < 0.8 * nearest.first,
        f"cohesion should bring birds together, but {nearest.label} stays near {nearest.first:.3g}",
    )
    birds = c.spatial("birds", "points")
    xy = np.concatenate([np.asarray(payload["xy"], dtype=float).reshape(-1, 2) for _, payload in birds])
    c.expect(
        bool(((xy >= -1e-6) & (xy <= 100 + 1e-6)).all()),
        f"birds left the 0–100 world (positions from {xy.min():.4g} to {xy.max():.4g})",
    )
    # The nearest-neighbour distance is measured across the wrap-around edges.
    step, last = birds[-1]
    i = np.flatnonzero(nearest.steps == step)
    if len(i) and len(np.asarray(last["xy"]).reshape(-1, 2)) > 1:
        expected = _nearest(np.asarray(last["xy"], dtype=float).reshape(-1, 2))
        c.expect(
            abs(nearest.values[i[0]] - expected) <= 0.05 * expected + 1e-3,
            f"at step {step} the birds' mean nearest-neighbour distance across the edges is {expected:.4g}, "
            f"but {nearest.label} says {nearest.values[i[0]]:.4g}",
        )


TASK = Task(
    id="boids",
    title="Boids flocking",
    difficulty="medium",
    prompt=PROMPT,
    steps=500,
    dt=1.0,
    metrics=("count", "mean_speed", "polarization", "nearest_distance"),
    check=check,
)
