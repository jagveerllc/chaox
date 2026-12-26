"""Fixture for the player's interop tests: text labels (one for all, and one per point) and CSS colors per point."""

import numpy as np

import chaox as cx

params = cx.params(n=cx.integer(6, min=1, max=20))
cx.settings(steps=20, dt=1.0)


def show(sim):
    n = len(sim.pos)
    colors = ["tomato" if i % 2 else "#38bdf8" for i in range(n)]
    cx.points("agents", sim.pos, color=colors, label="agent", size=6, bounds=(0, 0, 100, 100))
    cx.points("named", sim.pos[:3] + [0, 12], color="rgb(250, 204, 21)", label=["a", "b", "c"], bounds=(0, 0, 100, 100))
    cx.metric("height", float(sim.pos[0, 1]))


def setup(sim):
    n = sim.params.n
    sim.pos = np.column_stack([10.0 + 80.0 * np.arange(n) / max(1, n - 1), np.full(n, 50.0)])
    show(sim)


def step(sim, dt):
    sim.pos[:, 1] = 50 + 30 * np.sin(sim.t / 3 + np.arange(len(sim.pos)))
    show(sim)
    if sim.step % 5 == 0:
        cx.log(f"t = {sim.t}")
