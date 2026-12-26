import networkx as nx
import numpy as np
from scipy.spatial import cKDTree

import chaox as cx

params = cx.params(n=cx.integer(200, min=10, max=2000))
cx.settings(steps=100, dt=1.0)


def setup(sim):
    sim.graph = nx.watts_strogatz_graph(sim.params.n, 4, 0.1, seed=sim.seed)
    sim.pos = sim.rng.uniform(0, 1, (sim.params.n, 2))
    cx.log(f"nodes={sim.graph.number_of_nodes()}")


def step(sim, dt):
    tree = cKDTree(sim.pos)
    pairs = tree.query_pairs(0.05, output_type="ndarray")
    sim.pos = (sim.pos + sim.rng.normal(0, 0.01, sim.pos.shape)) % 1.0
    cx.points("nodes", sim.pos, bounds=(0, 0, 1, 1))
    cx.metric("close pairs", len(pairs))
