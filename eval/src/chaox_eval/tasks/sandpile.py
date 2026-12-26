from ..checks import Check, align
from . import Task

CELLS = 21 * 21

PROMPT = """\
The Bak–Tang–Wiesenfeld sandpile on a 21 × 21 grid. Each step, drop one grain on a random cell, then topple \
until the grid is stable: a cell with 4 or more grains loses 4 and gives one to each of its 4 neighbours (up, \
down, left and right); grains pushed past the edge of the grid are lost.

Emit these metrics every step:
- `grains`: the number of grains on the grid after toppling
- `added`: the total number of grains dropped so far
- `lost`: the total number of grains that have fallen off the edges so far
- `topplings`: the number of topplings in this step's avalanche
- `max_height`: the most grains on any cell after toppling

Show the grid as a heatmap. It will run for 2,000 steps (dt = 1)."""


def check(c: Check) -> None:
    grains, added, lost = c.metric("grains"), c.metric("added"), c.metric("lost")
    topplings, height = c.metric("topplings"), c.metric("max_height")
    for s in (grains, added, lost, topplings, height):
        c.whole_numbers(s)
        c.at_least(s, 0.0)
    _, (g, a, lo) = align(grains, added, lost)
    bad = abs(g - (a - lo)) > 0.5
    c.expect(
        not bad.any(),
        f"grains on the grid should be grains added minus grains lost, but differ by up to {abs(g - (a - lo)).max():g}",
    )
    c.nondecreasing(added)
    c.nondecreasing(lost)
    c.expect(
        abs(added.last - added.step_of(-1)) <= 1,
        f"one grain is dropped per step, but {added.label} is {added.last:g} after {added.step_of(-1)} steps",
    )
    c.at_most(height, 3.0)
    c.expect(lost.last > 0, "after 2,000 grains the pile should reach the edges and lose grains")
    # Self-organized criticality: the pile settles near 2.1 grains per cell, with avalanches of all sizes.
    density = grains.window(0.75, 1.0).mean() / CELLS
    c.expect(
        1.8 <= density <= 2.3,
        f"the critical pile holds about 2.1 grains per cell, but this one averages {density:.3g} over the last quarter",
    )
    c.expect(
        topplings.max >= 50,
        f"a critical sandpile has large avalanches, but the largest had {topplings.max:g} topplings",
    )
    c.shows("grid", "the sandpile", shape=(21, 21))


TASK = Task(
    id="sandpile",
    title="Sandpile (self-organized criticality)",
    difficulty="medium",
    prompt=PROMPT,
    steps=2000,
    dt=1.0,
    metrics=("grains", "added", "lost", "topplings", "max_height"),
    check=check,
)
