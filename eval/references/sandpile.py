"""The Bak–Tang–Wiesenfeld sandpile: one grain at a time, avalanches of every size (self-organized criticality)."""

import numpy as np

import chaox as cx

params = cx.params(size=cx.integer(21, min=3, max=200, help="Cells along each side"))
cx.settings(steps=2000, dt=1.0)


def setup(sim):
    n = sim.params.size
    sim.pile = np.zeros((n, n), dtype=np.int64)
    sim.added = sim.lost = sim.topplings = 0
    show(sim)


def step(sim, dt):
    n = sim.params.size
    r, c = sim.rng.integers(n, size=2)
    sim.pile[r, c] += 1
    sim.added += 1
    topplings = 0
    while True:
        unstable = sim.pile >= 4
        count = int(unstable.sum())
        if count == 0:
            break
        topplings += count
        # Topple every unstable cell at once (the final state doesn't depend on the order).
        sim.pile -= 4 * unstable
        padded = np.pad(unstable.astype(np.int64), 1)
        sim.pile += padded[:-2, 1:-1] + padded[2:, 1:-1] + padded[1:-1, :-2] + padded[1:-1, 2:]
        # Grains sent past an edge: one per unstable cell per edge it touches.
        sim.lost += int(unstable[0, :].sum() + unstable[-1, :].sum() + unstable[:, 0].sum() + unstable[:, -1].sum())
    sim.topplings = topplings
    show(sim)


def show(sim):
    cx.metric("grains", sim.pile.sum())
    cx.metric("added", sim.added)
    cx.metric("lost", sim.lost)
    cx.metric("topplings", sim.topplings)
    cx.metric("max_height", sim.pile.max())
    cx.grid("pile", sim.pile, vmin=0, vmax=3, palette="magma")
