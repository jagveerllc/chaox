"""Migration between cities (CSV data file)

Twelve cities read from a data file, cities.csv, with pandas: each city's name, its position in km, its workers and
its jobs. Every day a share of each city's unemployed look for work elsewhere. They look where the vacancies are and
take a job d km away with the chance exp(-d / range), so near jobs go first and far ones slowly, and no city takes more
people than it has vacancies. Cities short of jobs shrink, cities with vacancies grow, and the region's unemployment
falls towards what its jobs allow, the faster the farther people will move. The map colours each city by its
unemployment, and its arrows show where people move: the wider, the more.

In Chaox, cities.csv is one of the simulation's data files; chaox run reads it from data/ next to migration.py. The
cities are made up for this example.
"""

import numpy as np
import pandas as pd

import chaox as cx

params = cx.params(
    mobility=cx.number(0.02, min=0.0, max=0.2, help="Share of the unemployed looking elsewhere each day", unit="1/day"),
    range=cx.number(30.0, min=1.0, max=300.0, help="How far people will move for work", unit="km"),
)
cx.settings(steps=365, dt=1.0)

# Read once, when the file loads: one row per city.
CITIES = pd.read_csv(cx.data("cities.csv"))
NAMES = CITIES["city"].tolist()
XY = CITIES[["x_km", "y_km"]].to_numpy(dtype=float)
DISTANCE = np.linalg.norm(XY[:, None, :] - XY[None, :, :], axis=-1)  # km between every two cities


def setup(sim):
    sim.workers = CITIES["workers"].to_numpy(dtype=float)
    sim.jobs = CITIES["jobs"].to_numpy(dtype=float)
    sim.start = unemployment(sim)
    sim.moved = 0.0
    show(sim, np.zeros_like(DISTANCE))


def unemployment(sim):
    """The region's share of workers without a job."""
    return np.maximum(sim.workers - sim.jobs, 0).sum() / sim.workers.sum()


def step(sim, dt):
    p = sim.params
    unemployed = np.maximum(sim.workers - sim.jobs, 0)
    vacancies = np.maximum(sim.jobs - sim.workers, 0)
    if vacancies.sum() == 0:
        show(sim, np.zeros_like(DISTANCE))
        return
    # The unemployed who look elsewhere look where the vacancies are, and take a job d km away with the chance
    # exp(-d / range): near jobs go first, far ones slowly.
    take = (vacancies / vacancies.sum())[None, :] * np.exp(-DISTANCE / p.range)
    np.fill_diagonal(take, 0.0)  # a city with vacancies has no unemployed: nobody moves to their own city
    flows = (p.mobility * dt * unemployed)[:, None] * take  # flows[i, j]: people moving from city i to city j
    # A city takes at most its vacancies: what would arrive beyond them stays at home.
    arriving = flows.sum(axis=0)
    flows *= np.divide(vacancies, arriving, out=np.ones_like(arriving), where=arriving > vacancies)
    sim.workers += flows.sum(axis=0) - flows.sum(axis=1)
    sim.moved += flows.sum()
    show(sim, flows / dt)


def show(sim, flows):
    """Draw the cities, and flows[i, j] people a day moving from city i to city j."""
    rate = np.maximum(sim.workers - sim.jobs, 0) / sim.workers
    cx.points(
        "map",
        XY,
        size=3 + np.sqrt(sim.workers) / 25,
        color=100 * rate,
        palette="coolwarm",
        vmin=0,
        vmax=20,
        label=NAMES,
        bounds=(0, 0, 100, 100),
    )
    # An arrow for every route that at least one person a day takes, from 3 km after a city to 3 km before the next.
    origin, target = np.nonzero(flows >= 1)
    gap = 3 * (XY[target] - XY[origin]) / DISTANCE[origin, target][:, None]
    cx.shapes(
        "moves",
        [{"arrow": ends} for ends in np.stack([XY[origin] + gap, XY[target] - gap], axis=1)],
        color="#8b8fa3",
        width=np.sqrt(flows[origin, target]) / 2,
        layer_on="map",
    )
    cx.metric("unemployment", 100 * unemployment(sim), unit="%")
    cx.metric("moving", flows.sum(), unit="people/day")
    cx.value(
        "by city",
        [
            {"city": name, "workers": round(w), "jobs": round(j), "unemployed %": round(100 * r, 1)}
            for name, w, j, r in zip(NAMES, sim.workers, sim.jobs, rate, strict=True)
        ],
    )


def summary(sim):
    workers, jobs = sim.workers.sum(), sim.jobs.sum()
    return {
        "unemployment_start": round(100 * sim.start, 2),
        "unemployment": round(100 * unemployment(sim), 2),
        "lowest_possible": round(100 * max(workers - jobs, 0) / workers, 2),
        "moved": round(sim.moved),
        "workers": round(workers),
    }
