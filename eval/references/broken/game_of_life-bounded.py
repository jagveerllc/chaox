"""Broken: the board doesn't wrap around (cells beyond the edge count as dead), so the glider crashes into
the corner."""

import numpy as np

import chaox as cx

params = cx.params(size=cx.integer(40, min=8, max=400, help="Board width and height"))
cx.settings(steps=100, dt=1.0)

GLIDER = [(35, 36), (36, 37), (37, 35), (37, 36), (37, 37)]


def setup(sim):
    n = sim.params.size
    sim.board = np.zeros((n, n), dtype=np.int8)
    for r, c in GLIDER:
        sim.board[r % n, c % n] = 1
    show(sim)


def step(sim, dt):
    b = sim.board
    n = b.shape[0]
    p = np.pad(b, 1)
    neighbours = sum(
        p[1 + dr : 1 + dr + n, 1 + dc : 1 + dc + n]
        for dr in (-1, 0, 1)
        for dc in (-1, 0, 1)
        if (dr, dc) != (0, 0)
    )
    sim.board = ((neighbours == 3) | ((b == 1) & (neighbours == 2))).astype(np.int8)
    show(sim)


def show(sim):
    cx.metric("alive", int(sim.board.sum()))
    # Row 0 at the top, as in the description (the grid channel draws row 0 at the bottom).
    cx.grid("board", sim.board[::-1], vmin=0, vmax=1, palette="gray")
