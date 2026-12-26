"""The Boltzmann wealth model: agents with a coin give it to a random other agent; inequality emerges."""

import numpy as np

import chaox as cx

params = cx.params(agents=cx.integer(500, min=2, max=100_000, help="Number of agents"))
cx.settings(steps=300, dt=1.0)


def gini(wealth):
    w = np.sort(wealth)
    n = len(w)
    if w.sum() == 0:
        return 0.0
    return float((2 * np.arange(1, n + 1) - n - 1) @ w / (n * w.sum()))


def setup(sim):
    sim.wealth = np.ones(sim.params.agents, dtype=np.int64)
    show(sim)


def step(sim, dt):
    n = sim.wealth.size
    givers = np.flatnonzero(sim.wealth > 0)
    # A uniformly random other agent: draw from n - 1 and skip over the giver.
    receivers = sim.rng.integers(0, n - 1, size=givers.size)
    receivers += receivers >= givers
    np.subtract.at(sim.wealth, givers, 1)
    np.add.at(sim.wealth, receivers, 1)
    show(sim)


def show(sim):
    cx.metric("total_wealth", sim.wealth.sum())
    cx.metric("gini", gini(sim.wealth))
    cx.metric("min_wealth", sim.wealth.min())
    coins, agents = np.unique(sim.wealth, return_counts=True)
    cx.value("wealth histogram", {"coins": coins.tolist(), "agents": agents.tolist()})
