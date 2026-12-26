"""Forest fire

The Drossel-Schwabl forest-fire cellular automaton. Each cell is empty, a tree or burning. Every step,
burning cells burn out, fire spreads to trees next to a fire, lightning sets a few trees alight, and
empty ground regrows. The forest settles into a state where fires of every size happen. The whole grid
updates at once with numpy array operations.
"""

import numpy as np

import chaox as cx

params = cx.params(
    size=cx.integer(150, min=20, max=500, step=10, help="Cells along each side"),
    growth=cx.number(0.01, min=0.0, max=0.2, help="Chance an empty cell grows a tree, per step", live=True),
    lightning=cx.number(1e-5, min=0.0, max=0.01, help="Chance a tree is struck, per step", live=True),
    density=cx.number(0.5, min=0.0, max=1.0, help="Share of cells starting as trees"),
)
cx.settings(steps=600)

EMPTY, TREE, FIRE = 0, 1, 2


def setup(sim):
    p = sim.params
    sim.cells = np.where(sim.rng.random((p.size, p.size)) < p.density, TREE, EMPTY)
    sim.fires = 0
    show(sim)


def burning_neighbour(burning):
    """True where any of the four neighbours (up, down, left, right) is burning; the edges don't wrap."""
    near = np.zeros_like(burning)
    near[1:, :] |= burning[:-1, :]
    near[:-1, :] |= burning[1:, :]
    near[:, 1:] |= burning[:, :-1]
    near[:, :-1] |= burning[:, 1:]
    return near


def step(sim, dt):
    p = sim.params
    cells = sim.cells
    tree, burning = cells == TREE, cells == FIRE
    draw = sim.rng.random(cells.shape)
    struck = tree & (draw < p.lightning)
    catches = tree & (burning_neighbour(burning) | struck)
    grows = (cells == EMPTY) & (draw < p.growth)

    sim.cells = np.where(burning, EMPTY, cells)
    sim.cells[catches] = FIRE
    sim.cells[grows] = TREE
    sim.fires += int(struck.sum())
    show(sim)


def show(sim):
    cells = sim.cells
    cx.grid(
        "forest", cells, vmin=EMPTY, vmax=FIRE, states={"Empty": "#182535", "Tree": "#26a67d", "Burning": "#ff9347"}
    )
    cx.metric("trees", (cells == TREE).mean(), group="share of cells")
    cx.metric("burning", (cells == FIRE).mean(), group="share of cells")


def summary(sim):
    return {"tree_density": float((sim.cells == TREE).mean()), "lightning_strikes": sim.fires}
