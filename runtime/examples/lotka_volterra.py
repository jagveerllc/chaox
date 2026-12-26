"""Lotka-Volterra (scipy ODE)

The classic predator-prey equations as a system of ordinary differential equations, solved with scipy's
solve_ivp one step at a time (so the parameters could change between steps):

    dx/dt = alpha x - beta x y        (prey grow, and get eaten)
    dy/dt = delta x y - gamma y       (predators grow by eating, and die)

The populations cycle forever. The phase-plane picture traces the closed orbit, and the conserved
quantity checks the solver's accuracy: it stays constant along the exact solution.
"""

import numpy as np
from scipy.integrate import solve_ivp

import chaox as cx

params = cx.params(
    alpha=cx.number(1.1, min=0.1, max=3.0, help="Prey growth rate"),
    beta=cx.number(0.4, min=0.01, max=2.0, help="Predation rate"),
    delta=cx.number(0.1, min=0.01, max=2.0, help="Predator growth per prey eaten"),
    gamma=cx.number(0.4, min=0.1, max=3.0, help="Predator death rate"),
    prey=cx.number(10.0, min=0.1, max=100.0, help="Starting prey"),
    predators=cx.number(5.0, min=0.1, max=100.0, help="Starting predators"),
)
cx.settings(steps=500, dt=0.1)


def rates(t, y, alpha, beta, delta, gamma):
    prey, predators = y
    return [alpha * prey - beta * prey * predators, delta * prey * predators - gamma * predators]


def conserved(y, p):
    """V = delta x - gamma ln x + beta y - alpha ln y, constant along every orbit."""
    prey, predators = y
    return p.delta * prey - p.gamma * np.log(prey) + p.beta * predators - p.alpha * np.log(predators)


def setup(sim):
    p = sim.params
    sim.y = np.array([p.prey, p.predators])
    sim.v0 = conserved(sim.y, p)
    show(sim)


def step(sim, dt):
    p = sim.params
    solution = solve_ivp(
        rates, (sim.t, sim.t + dt), sim.y, args=(p.alpha, p.beta, p.delta, p.gamma), rtol=1e-9, atol=1e-12
    )
    if not solution.success:
        raise RuntimeError(f"the ODE solver failed: {solution.message}")
    sim.y = solution.y[:, -1]
    show(sim)


def show(sim):
    prey, predators = sim.y
    cx.metric("prey", prey, group="population")
    cx.metric("predators", predators, group="population")
    cx.points(
        "phase plane",
        [prey, predators],
        color="#a78bfa",
        size=5,
        trail=400,
        x_label="prey",
        y_label="predators",
    )
    cx.metric("conserved quantity drift", conserved(sim.y, sim.params) - sim.v0)


def summary(sim):
    prey, predators = sim.y
    return {"prey": float(prey), "predators": float(predators), "drift": float(conserved(sim.y, sim.params) - sim.v0)}
