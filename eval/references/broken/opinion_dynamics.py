"""Broken: the second person moves towards the first one's already updated opinion, so the mean drifts."""

import networkx as nx
import numpy as np

import chaox as cx

params = cx.params(
    people=cx.integer(500, min=10, max=20_000),
    links=cx.integer(6, min=2, max=50, help="Neighbours each person starts linked to"),
    rewiring=cx.number(0.1, min=0.0, max=1.0),
    confidence=cx.number(0.3, min=0.0, max=1.0, help="Largest difference two people still talk across"),
    convergence=cx.number(0.3, min=0.0, max=0.5, help="Share of the gap each side moves"),
    meetings=cx.integer(200, min=1, max=100_000, help="Interactions per step"),
)
cx.settings(steps=300, dt=1.0)


def setup(sim):
    p = sim.params
    sim.graph = nx.watts_strogatz_graph(p.people, p.links, p.rewiring, seed=int(sim.rng.integers(2**31)))
    sim.edges = np.array(sim.graph.edges())
    sim.pos = nx.spring_layout(sim.graph, seed=1, iterations=30)
    sim.opinion = sim.rng.uniform(0, 1, p.people)
    show(sim)


def step(sim, dt):
    p = sim.params
    x = sim.opinion
    for i, j in sim.edges[sim.rng.integers(len(sim.edges), size=p.meetings)]:
        gap = x[j] - x[i]
        if abs(gap) < p.confidence:
            x[i] += p.convergence * gap
            x[j] += p.convergence * (x[i] - x[j])
    show(sim)


def show(sim):
    x = sim.opinion
    cx.metric("mean_opinion", x.mean())
    cx.metric("opinion_spread", x.std())
    cx.metric("min_opinion", x.min(), group="range")
    cx.metric("max_opinion", x.max(), group="range")
    cx.metric("link_disagreement", np.abs(x[sim.edges[:, 0]] - x[sim.edges[:, 1]]).mean())
    if sim.step % 10 == 0:  # the network changes slowly; every 10th step is plenty for the player
        cx.network("people", sim.graph, pos=sim.pos, color=x, vmin=0, vmax=1, palette="coolwarm")
