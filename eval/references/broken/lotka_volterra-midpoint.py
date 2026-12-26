"""Broken: the midpoint method (second order) instead of the requested fourth-order Runge–Kutta."""

import numpy as np

import chaox as cx

params = cx.params(
    alpha=cx.number(1.1, min=0.0, max=5.0, help="Prey growth rate"),
    beta=cx.number(0.4, min=0.0, max=5.0, help="Predation rate"),
    delta=cx.number(0.1, min=0.0, max=5.0, help="Predator growth per prey eaten"),
    gamma=cx.number(0.4, min=0.0, max=5.0, help="Predator death rate"),
    prey0=cx.number(10.0, min=0.1, max=1000.0),
    predators0=cx.number(10.0, min=0.1, max=1000.0),
)
cx.settings(steps=3000, dt=0.01)


def rates(state, p):
    x, y = state
    return np.array([p.alpha * x - p.beta * x * y, p.delta * x * y - p.gamma * y])


def setup(sim):
    sim.state = np.array([sim.params.prey0, sim.params.predators0])
    show(sim)


def step(sim, dt):
    p, s = sim.params, sim.state
    k1 = rates(s, p)
    sim.state = s + dt * rates(s + dt / 2 * k1, p)
    show(sim)


def show(sim):
    x, y = sim.state
    cx.metric("prey", x, group="population")
    cx.metric("predators", y, group="population")
    cx.points("phase", [[x, y]], trail=400, bounds=(0, 0, 40, 25))
