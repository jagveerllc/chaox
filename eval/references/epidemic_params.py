"""A deterministic SIR model whose infection and recovery rates are parameters an agent can sweep."""

import numpy as np

import chaox as cx

params = cx.params(
    beta=cx.number(0.3, min=0.0, max=5.0, unit="1/day", help="Infection rate β"),
    gamma=cx.number(0.1, min=0.0, max=5.0, unit="1/day", help="Recovery rate γ"),
    population=cx.integer(10_000, min=10, max=10_000_000),
    initial_infected=cx.integer(10, min=1, max=1000),
)
cx.settings(steps=800, dt=0.5)


def rates(y, p):
    s, i, _ = y
    infection = p.beta * s * i / p.population
    recovery = p.gamma * i
    return np.array([-infection, infection - recovery, recovery])


def setup(sim):
    p = sim.params
    sim.y = np.array([p.population - p.initial_infected, p.initial_infected, 0.0])
    show(sim)


def step(sim, dt):
    p, y = sim.params, sim.y
    k1 = rates(y, p)
    k2 = rates(y + dt / 2 * k1, p)
    k3 = rates(y + dt / 2 * k2, p)
    k4 = rates(y + dt * k3, p)
    sim.y = y + dt / 6 * (k1 + 2 * k2 + 2 * k3 + k4)
    show(sim)


def show(sim):
    s, i, r = sim.y
    cx.metric("susceptible", s, group="people")
    cx.metric("infected", i, group="people")
    cx.metric("recovered", r, group="people")


def summary(sim):
    s, i, r = sim.y
    return {"attack_rate": r / sim.params.population, "R0": sim.params.beta / sim.params.gamma}
