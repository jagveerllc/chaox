import numpy as np

from ..checks import Check
from . import Task

WALKERS = 2000

PROMPT = """\
Simulate 2,000 independent random walkers on a line. They all start at position 0, and every step each \
walker moves one unit left or right with equal probability.

Emit these metrics every step:
- `mean_position`: the mean position of all walkers
- `msd`: the mean squared displacement from the start

Show the walkers' positions as a 2D scatter plot. It will run for 400 steps (dt = 1)."""


def check(c: Check) -> None:
    mean, msd = c.metric("mean_position"), c.metric("msd")
    c.at_least(msd, 0.0)
    # Unbiased ±1 steps: the mean stays near 0 (its spread after k steps is sqrt(k / 2000)).
    bound = 6 * np.sqrt(np.maximum(mean.steps, 1) / WALKERS) + 0.05
    worst = int(np.argmax(np.abs(mean.values) / bound))
    c.expect(
        abs(mean.values[worst]) <= bound[worst],
        f"the walk drifts: {mean.label} is {mean.values[worst]:.3g} at step {mean.step_of(worst)}",
    )
    # Diffusion: the mean squared displacement after k steps is k.
    late = msd.steps >= 0.25 * msd.steps_requested
    ratio = msd.values[late] / np.maximum(msd.steps[late], 1)
    c.expect(
        late.any() and bool(np.all(np.abs(ratio - 1) < 0.2)),
        f"{msd.label} should grow like the number of steps (msd ≈ step), but msd / step ranges from "
        f"{ratio.min():.3g} to {ratio.max():.3g}"
        if late.any()
        else f"{msd.label} has no late samples",
    )
    c.shows("points", "the walkers' positions", items=2000)


TASK = Task(
    id="random_walk",
    title="Random walkers (diffusion)",
    difficulty="easy",
    prompt=PROMPT,
    steps=400,
    dt=1.0,
    metrics=("mean_position", "msd"),
    check=check,
)
