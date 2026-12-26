"""Boltzmann wealth (Mesa)

Mesa's introductory model: every agent starts with one coin, wanders a grid, and gives a coin to a random
agent sharing its cell. Every agent follows the same fair rule, yet wealth ends up very unequal (close to
an exponential, Boltzmann-Gibbs, distribution). The Gini coefficient tracks the inequality. Mesa's own
random generator is seeded from the run's seed, so runs are reproducible.
"""

import mesa
import numpy as np
from mesa.discrete_space import CellAgent, OrthogonalMooreGrid

import chaox as cx

params = cx.params(
    agents=cx.integer(200, min=10, max=2000, step=10, help="Number of agents"),
    width=cx.integer(20, min=5, max=100, help="Grid width"),
    height=cx.integer(20, min=5, max=100, help="Grid height"),
)
cx.settings(steps=300)


class MoneyAgent(CellAgent):
    def __init__(self, model, cell):
        super().__init__(model)
        self.cell = cell
        self.wealth = 1

    def step(self):
        self.cell = self.cell.neighborhood.select_random_cell()
        others = [agent for agent in self.cell.agents if agent is not self]
        if self.wealth > 0 and others:
            self.random.choice(others).wealth += 1
            self.wealth -= 1


class WealthModel(mesa.Model):
    def __init__(self, agents, width, height, seed):
        super().__init__(rng=seed)
        self.grid = OrthogonalMooreGrid((width, height), torus=True, random=self.random)
        MoneyAgent.create_agents(self, agents, self.random.choices(self.grid.all_cells.cells, k=agents))

    def step(self):
        self.agents.shuffle_do("step")


def gini(wealth):
    """0 when everyone has the same, approaching 1 when one agent has everything."""
    w = np.sort(wealth)
    n = len(w)
    return float(2 * np.sum(np.arange(1, n + 1) * w) / (n * w.sum()) - (n + 1) / n)


def setup(sim):
    p = sim.params
    sim.model = WealthModel(p.agents, p.width, p.height, seed=sim.seed)
    show(sim)


def step(sim, dt):
    sim.model.step()
    show(sim)


def show(sim):
    p = sim.params
    agents = list(sim.model.agents)
    wealth = np.array([agent.wealth for agent in agents])
    # Wealth per cell as a heatmap: values[row, col] with row = y, so the grid is drawn the right way up.
    cells = np.zeros((p.height, p.width))
    for agent in agents:
        x, y = agent.cell.coordinate
        cells[y, x] += agent.wealth
    cx.grid("wealth per cell", cells, palette="magma", vmin=0)
    cx.metric("gini", gini(wealth))
    cx.metric("richest", wealth.max())
    cx.histogram("agents by wealth", wealth, x_label="coins", y_label="agents")


def summary(sim):
    wealth = np.array([agent.wealth for agent in sim.model.agents])
    return {"gini": gini(wealth), "richest": int(wealth.max()), "broke": int((wealth == 0).sum())}
