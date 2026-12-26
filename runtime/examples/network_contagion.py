"""Epidemic on a small-world network

An SIR epidemic (susceptible, infected, recovered) spreading over a Watts-Strogatz small-world network
built with networkx, with part of the population vaccinated at the start. Each infected neighbour passes
the infection on with a fixed probability per unit of time; infected people recover at a fixed rate.
State lives in numpy arrays and the spread is vectorised over the edge list.
"""

import networkx as nx
import numpy as np

import chaox as cx

params = cx.params(
    people=cx.integer(400, min=20, max=5000, step=10, help="Number of people (nodes)"),
    contacts=cx.integer(6, min=2, max=20, step=2, help="Contacts per person (an even number)"),
    rewire=cx.number(0.05, min=0.0, max=1.0, help="Share of contacts rewired to random people"),
    infection_rate=cx.number(
        0.1, min=0.0, max=1.0, help="Infections per infected contact per day", unit="1/day", live=True
    ),
    recovery_rate=cx.number(
        0.1, min=0.01, max=1.0, help="Recoveries per infected person per day", unit="1/day", live=True
    ),
    vaccinated=cx.number(0.2, min=0.0, max=0.95, help="Share vaccinated at the start"),
    initial_infected=cx.integer(5, min=1, max=50),
)
cx.settings(steps=300, dt=0.5)

SUSCEPTIBLE, INFECTED, RECOVERED, VACCINATED = 0, 1, 2, 3
# The colour of each state, in the order of their numbers; distinct when colour-blind.
STATES = {"Susceptible": "#0072b2", "Infected": "#d55e00", "Recovered": "#009e73", "Vaccinated": "#bab0ac"}


def setup(sim):
    p = sim.params
    sim.graph = nx.watts_strogatz_graph(p.people, p.contacts, p.rewire, seed=sim.seed)
    sim.edges = np.array(sim.graph.edges)
    sim.layout = nx.spring_layout(sim.graph, seed=sim.seed, iterations=40)
    sim.state = np.full(p.people, SUSCEPTIBLE)
    order = sim.rng.permutation(p.people)
    n_vaccinated = int(p.vaccinated * p.people)
    sim.state[order[:n_vaccinated]] = VACCINATED
    sim.state[order[n_vaccinated : n_vaccinated + p.initial_infected]] = INFECTED
    sim.peak = (0, 0.0)  # (infected, time)
    show(sim)


def infected_neighbours(sim):
    """How many infected neighbours each person has, counted over both ends of every edge."""
    infected = (sim.state == INFECTED).astype(float)
    a, b = sim.edges[:, 0], sim.edges[:, 1]
    n = len(sim.state)
    return np.bincount(a, weights=infected[b], minlength=n) + np.bincount(b, weights=infected[a], minlength=n)


def step(sim, dt):
    p = sim.params
    # With k infected neighbours, each passing it on at infection_rate, the chance of escaping them all
    # for dt is exp(-infection_rate * k * dt). Infected and susceptible people are disjoint, so one draw serves both.
    p_infect = 1 - np.exp(-p.infection_rate * infected_neighbours(sim) * dt)
    p_recover = 1 - np.exp(-p.recovery_rate * dt)
    draw = sim.rng.random(len(sim.state))
    newly_infected = (sim.state == SUSCEPTIBLE) & (draw < p_infect)
    recovered = (sim.state == INFECTED) & (draw < p_recover)
    sim.state[newly_infected] = INFECTED
    sim.state[recovered] = RECOVERED
    infected = int((sim.state == INFECTED).sum())
    if infected > sim.peak[0]:
        sim.peak = (infected, sim.t + dt)
    show(sim)


def show(sim):
    cx.network("contacts", sim.graph, pos=sim.layout, color=sim.state, states=STATES, size=4)
    n = len(sim.state)
    for name, code in (("susceptible", SUSCEPTIBLE), ("infected", INFECTED), ("recovered", RECOVERED)):
        cx.metric(name, (sim.state == code).sum() / n, group="share of people")


def done(sim):
    return not (sim.state == INFECTED).any()


def summary(sim):
    unvaccinated = (sim.state != VACCINATED).sum()
    return {
        "attack_rate": float(
            (sim.state == RECOVERED).sum() / max(unvaccinated, 1)
        ),  # share of the unvaccinated who caught it
        "peak_infected": sim.peak[0],
        "peak_time": sim.peak[1],
        "ended_at": sim.t,
    }
