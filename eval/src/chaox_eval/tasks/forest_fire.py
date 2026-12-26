import numpy as np

from ..checks import Check, align
from . import Task

SIZE = 60
CELLS = SIZE * SIZE

PROMPT = """\
A forest fire on a 60 × 60 grid. Each cell holds a tree with probability 0.7 and is empty otherwise. At the \
start every tree in the leftmost column is on fire. Each step, every burning tree burns out (it becomes ash) \
and sets fire to the trees among its four neighbours (up, down, left and right). Trees don't grow back and \
the grid doesn't wrap around.

Emit these metrics every step:
- `trees`: the number of trees that haven't burnt
- `burning`: the number of trees on fire
- `burnt`: the number of cells of ash

Show the forest as a heatmap. It will run for 300 steps (dt = 1)."""


def check(c: Check) -> None:
    trees, burning, burnt = c.metric("trees"), c.metric("burning"), c.metric("burnt")
    for s in (trees, burning, burnt):
        c.whole_numbers(s)
        c.at_least(s, 0.0)
    _, (t, f, a) = align(trees, burning, burnt)
    total = t + f + a
    c.expect(
        bool((total == total[0]).all()),
        f"trees + burning + burnt should stay the number of trees, but goes "
        f"from {total[0]:g} to between {total.min():g} and {total.max():g}",
    )
    c.expect(
        0.6 * CELLS <= total[0] <= 0.8 * CELLS,
        f"with a 0.7 tree density there should be about 2,520 trees, not {total[0]:g}",
    )
    c.nonincreasing(trees)
    c.nondecreasing(burnt)
    c.expect(
        25 <= burning.first <= 60,
        f"the fire starts in the leftmost column (about 42 trees), but {burning.label} starts at {burning.first:g}",
    )
    c.expect(
        burning.last == 0, f"the fire should have burnt out after 300 steps, but {burning.label} is {burning.last:g}"
    )
    # Above the percolation threshold (about 0.59) the fire crosses the forest and burns most of it.
    c.expect(
        a[-1] >= 0.5 * total[0],
        f"at density 0.7 the fire should burn most of the forest, but only {a[-1]:g} of {total[0]:g} trees burnt",
    )
    # Spreading only up, down, left and right, from one edge, without wrapping around, the fire takes a while:
    # over 20 seeds of the reference half the forest has burnt by step 38-48 and the fire is out at step 82-119.
    # Diagonal spread gets there by step 31 and is out by 65; a wrap-around grid by 23 and 60.
    if a[-1] > 0:
        half = int(burnt.steps[np.argmax(burnt.values >= 0.5 * burnt.values[-1])])
        c.expect(
            half >= 34,
            f"half the burnt forest has burnt by step {half}: too fast for a fire that spreads to "
            "the 4 neighbours only, from the left edge, without wrapping around (expected step 34 or later)",
        )
    out = burning.steps[(burning.values == 0) & (burning.steps > 0)]
    if len(out):
        c.expect(
            out[0] >= 70,
            f"the fire is out at step {out[0]}: too soon for a fire that crosses 60 columns "
            "spreading to the 4 neighbours (expected step 70 or later)",
        )
    c.shows("grid", "the forest", shape=(SIZE, SIZE))


TASK = Task(
    id="forest_fire",
    title="Forest fire",
    difficulty="medium",
    prompt=PROMPT,
    steps=300,
    dt=1.0,
    metrics=("trees", "burning", "burnt"),
    check=check,
)
