import numpy as np

from ..checks import Check, align
from . import Task

FOOD, ANTS = 300, 50

PROMPT = """\
Ants foraging with pheromone trails on a 50 × 50 grid that doesn't wrap around (ants stay on the grid). The \
nest is at cell (25, 25). There are three food piles of 100 units each, spread over the 5 × 5 blocks of cells \
centred on (10, 10), (40, 15) and (25, 42), 4 units per cell. 50 ants start at the nest, searching.

Each step, every ant moves to one of its 8 neighbouring cells:
- A searching ant picks a neighbour at random, each with weight 1 + the pheromone on it. When it lands on a \
cell with food, it takes 1 unit and starts returning.
- A returning ant steps one cell towards the nest and drops 1 unit of pheromone on the cell it leaves. At the \
nest it delivers its unit and starts searching again.

After the ants move, 5% of the pheromone on every cell evaporates.

Emit these metrics every step:
- `food_at_nest`: units delivered to the nest so far
- `food_left`: units still in the piles
- `carrying`: ants carrying food
- `pheromone`: the total pheromone on the grid

Show the ants as a 2D scatter plot and the pheromone as a heatmap. It will run for 1,000 steps \
(dt = 1)."""


def check(c: Check) -> None:
    nest, left, carrying, pheromone = (c.metric(n) for n in ("food_at_nest", "food_left", "carrying", "pheromone"))
    for s in (nest, left, carrying):
        c.whole_numbers(s)
        c.at_least(s, 0.0)
    c.at_most(carrying, ANTS)
    _, (n, lf, ca) = align(nest, left, carrying)
    total = n + lf + ca
    c.expect(
        bool((np.abs(total - FOOD) < 0.5).all()),
        "food at the nest + food left + food carried should stay "
        f"300, but ranges from {total.min():g} to {total.max():g}",
    )
    c.nondecreasing(nest)
    c.nonincreasing(left)
    c.at_least(pheromone, 0.0)
    # At most 50 units are dropped per step and 5% evaporates, so the total can't pass 50 / 0.05 = 1,000.
    c.at_most(pheromone, 1000.0, tol=1.0)
    c.expect(nest.last >= 20, f"the ants should bring food home, but only {nest.last:g} units reached the nest")
    c.expect(pheromone.max > 0, "returning ants should lay pheromone")
    c.shows("points", "the ants", items=50)
    c.shows("grid", "the pheromone", shape=(50, 50))
    # When no ant carries food during a step, nothing is dropped and the pheromone just evaporates by 5%.
    steps, (ca, ph) = align(carrying, pheromone)
    quiet = (ca[:-1] == 0) & (ca[1:] == 0) & (ph[:-1] > 1.0) & (np.diff(steps) == 1)
    if quiet.any():
        ratio = ph[1:][quiet] / ph[:-1][quiet]
        worst = float(ratio[np.argmax(np.abs(ratio - 0.95))])
        c.expect(
            bool(np.all(np.abs(ratio - 0.95) < 0.005)),
            f"with no ant carrying food the pheromone should lose "
            f"5% per step, but it is multiplied by {worst:.4g} in one such step",
        )


TASK = Task(
    id="ant_foraging",
    title="Ant foraging with pheromones",
    difficulty="hard",
    prompt=PROMPT,
    steps=1000,
    dt=1.0,
    metrics=("food_at_nest", "food_left", "carrying", "pheromone"),
    check=check,
)
