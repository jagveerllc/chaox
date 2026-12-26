"""Schelling's segregation model: mild preferences for like neighbours segregate a mixed grid."""

import numpy as np

import chaox as cx

params = cx.params(
    size=cx.integer(30, min=5, max=200),
    occupancy=cx.number(0.9, min=0.1, max=0.99, help="Share of cells with an agent"),
    threshold=cx.number(0.4, min=0.0, max=1.0, help="Least share of like neighbours an agent accepts"),
)
cx.settings(steps=100, dt=1.0)

EMPTY = 0


def neighbour_counts(grid):
    """Per cell: neighbours of type 1, of type 2 (8 neighbours, wrapping)."""
    a = (grid == 1).astype(int)
    b = (grid == 2).astype(int)
    shifts = [(dr, dc) for dr in (-1, 0, 1) for dc in (-1, 0, 1) if (dr, dc) != (0, 0)]
    count = lambda m: sum(np.roll(np.roll(m, dr, 0), dc, 1) for dr, dc in shifts)  # noqa: E731
    return count(a), count(b)


def assess(grid, threshold):
    na, nb = neighbour_counts(grid)
    same = np.where(grid == 1, na, nb)
    occupied = na + nb
    agents = grid != EMPTY
    share = np.divide(same, occupied, out=np.ones(grid.shape), where=occupied > 0)
    unhappy = agents & (occupied > 0) & (share < threshold)
    return unhappy, share[agents & (occupied > 0)]


def setup(sim):
    p = sim.params
    cells = p.size * p.size
    agents = round(cells * p.occupancy)
    kinds = np.zeros(cells, dtype=int)
    kinds[: agents // 2] = 1
    kinds[agents // 2 : agents] = 2
    sim.grid = sim.rng.permutation(kinds).reshape(p.size, p.size)
    show(sim)


def step(sim, dt):
    unhappy, _ = assess(sim.grid, sim.params.threshold)
    movers = np.argwhere(unhappy)
    empty = [tuple(c) for c in np.argwhere(sim.grid == EMPTY)]
    for r, c in sim.rng.permutation(movers):
        i = sim.rng.integers(len(empty))
        er, ec = empty[i]
        sim.grid[er, ec], sim.grid[r, c] = sim.grid[r, c], EMPTY
        empty[i] = (r, c)
    show(sim)


def show(sim):
    unhappy, shares = assess(sim.grid, sim.params.threshold)
    cx.metric("agents", np.count_nonzero(sim.grid))
    cx.metric("unhappy", np.count_nonzero(unhappy))
    cx.metric("segregation", shares.mean() if shares.size else 0.0)
    cx.grid("town", sim.grid[::-1], vmin=0, vmax=2, palette="coolwarm")
