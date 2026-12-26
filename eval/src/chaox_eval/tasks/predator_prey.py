import numpy as np

from ..checks import Check, Series
from . import Task

CELLS = 40 * 40

PROMPT = """\
An agent-based predator–prey model of wolves and sheep on a 40 × 40 grid that wraps around at the edges. \
Every cell starts with grass; grass a sheep eats grows back 30 steps later. Start with 100 sheep and 25 \
wolves on random cells; sheep start with a random energy from 1 to 8, wolves from 1 to 40.

Each step, in random order, every animal moves to a random one of its 8 neighbouring cells and loses 1 \
energy. A sheep on a cell with grass eats it and gains 4 energy. A wolf on a cell with a sheep eats one of \
them (that sheep dies) and gains 20 energy. An animal whose energy reaches 0 dies. Then every living animal \
reproduces with probability 4% (sheep) or 5% (wolves): it halves its energy and gives the other half to a \
newborn on its cell.

Emit metrics named `sheep` and `wolves` (how many are alive) and `grass` (how many cells have grass) every \
step. Show the animals as a 2D scatter plot and the grass as a heatmap. It will run for 500 steps \
(dt = 1)."""


def _populations(c: Check, s: Series, start: float) -> None:
    c.whole_numbers(s)
    c.at_least(s, 0.0)
    c.expect(0.6 * start <= s.first <= 1.4 * start, f"{s.label} should start near {start:g}, not {s.first:g}")
    v = s.values
    # No animal comes from nowhere: an extinct population stays extinct, and each animal has at most one young
    # per step, so a population can at most double.
    dead = np.flatnonzero(v == 0)
    if len(dead):
        c.expect(
            bool((v[dead[0] :] == 0).all()), f"{s.label} comes back after dying out at step {s.step_of(int(dead[0]))}"
        )
    jumps = v[1:] > 2 * v[:-1] + 1e-9
    if jumps.any():
        i = int(np.argmax(jumps))
        c.expect(
            False, f"{s.label} more than doubles in one step ({v[i]:g} to {v[i + 1]:g} at step {s.step_of(i + 1)})"
        )
    c.expect(bool((np.diff(v) < 0).any()), f"{s.label} never falls: animals that starve or are eaten must die")


def check(c: Check) -> None:
    sheep, wolves, grass = c.metric("sheep"), c.metric("wolves"), c.metric("grass")
    _populations(c, sheep, 100)
    _populations(c, wolves, 25)
    c.whole_numbers(grass)
    c.at_least(grass, 0.0)
    c.at_most(grass, CELLS)
    c.expect(grass.first >= 0.85 * CELLS, f"every cell starts with grass, but {grass.label} starts at {grass.first:g}")
    c.expect(grass.min < 0.9 * CELLS, f"sheep should eat grass, but {grass.label} never falls below {grass.min:g}")
    c.expect(bool((np.diff(grass.values) > 0).any()), f"eaten grass grows back, but {grass.label} never rises")
    c.shows("points", "the animals")
    c.shows("grid", "the grass", shape=(40, 40))


TASK = Task(
    id="predator_prey",
    title="Wolves and sheep (agent-based)",
    difficulty="hard",
    prompt=PROMPT,
    steps=500,
    dt=1.0,
    metrics=("sheep", "wolves", "grass"),
    check=check,
)
