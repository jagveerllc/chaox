"""Broken: each person is vaccinated with probability 0.3, so about 300 people are, not exactly 300.

(On a seed where the draw happens to give exactly 300, such as 10 and 13, the run is a correct one and passes.)
"""

import networkx as nx
import numpy as np

import chaox as cx

params = cx.params(
    people=cx.integer(1000, min=20, max=200_000),
    links=cx.integer(6, min=2, max=50),
    rewiring=cx.number(0.1, min=0.0, max=1.0),
    vaccinated=cx.number(0.3, min=0.0, max=0.95, help="Share vaccinated at the start"),
    initial_infected=cx.integer(10, min=1, max=1000),
    transmission=cx.number(0.1, min=0.0, max=1.0, help="Chance per step an infected person infects a neighbour"),
    recovery=cx.number(0.1, min=0.0, max=1.0, help="Chance per step an infected person recovers"),
)
cx.settings(steps=300, dt=1.0)

S, I, R, V = 0, 1, 2, 3
COLORS = np.array(["#4c78a8", "#e45756", "#54a24b", "#b279a2"])


def setup(sim):
    p = sim.params
    sim.graph = nx.watts_strogatz_graph(p.people, p.links, p.rewiring, seed=int(sim.rng.integers(2**31)))
    sim.adjacency = nx.to_scipy_sparse_array(sim.graph, format="csr")
    sim.pos = nx.circular_layout(sim.graph)
    sim.state = np.full(p.people, S)
    sim.state[sim.rng.random(p.people) < p.vaccinated] = V
    unvaccinated = np.flatnonzero(sim.state == S)
    sim.state[sim.rng.choice(unvaccinated, p.initial_infected, replace=False)] = I
    show(sim)


def step(sim, dt):
    p = sim.params
    infected = sim.state == I
    # Independent chances from each infected neighbour: 1 − (1 − p)^k.
    k = sim.adjacency @ infected.astype(float)
    chance = 1 - (1 - p.transmission) ** k
    newly = (sim.state == S) & (sim.rng.random(p.people) < chance)
    recover = infected & (sim.rng.random(p.people) < p.recovery)
    sim.state[newly] = I
    sim.state[recover] = R
    show(sim)


def show(sim):
    counts = np.bincount(sim.state, minlength=4)
    for name, kind in (("susceptible", S), ("infected", I), ("recovered", R), ("vaccinated", V)):
        cx.metric(name, counts[kind], group="people")
    if sim.step % 5 == 0:
        cx.network("contacts", sim.graph, pos=sim.pos, color=COLORS[sim.state].tolist(), size=3)
