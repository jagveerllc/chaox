"""Broken: the random slowdown comes before braking for the car ahead (the rules in the wrong order), so a
car never dawdles behind another one and traffic flows faster than the Nagel–Schreckenberg model allows."""

import numpy as np

import chaox as cx

params = cx.params(
    cars=cx.integer(50, min=1, max=1000),
    road=cx.integer(200, min=10, max=10_000, help="Cells on the ring"),
    max_speed=cx.integer(5, min=1, max=20),
    slowdown=cx.number(0.3, min=0.0, max=1.0, help="Chance of a random slowdown"),
)
cx.settings(steps=500, dt=1.0)


def setup(sim):
    p = sim.params
    sim.pos = np.arange(p.cars) * (p.road // p.cars)
    sim.vel = np.zeros(p.cars, dtype=int)
    sim.flow = 0
    show(sim)


def gaps(pos, road):
    """Empty cells in front of each car (positions sorted)."""
    return np.diff(np.append(pos, pos[0] + road)) - 1


def step(sim, dt):
    p = sim.params
    order = np.argsort(sim.pos)
    pos, vel = sim.pos[order], sim.vel[order]
    vel = np.minimum(vel + 1, p.max_speed)
    slow = sim.rng.random(vel.size) < p.slowdown
    vel = np.where(slow, np.maximum(vel - 1, 0), vel)
    vel = np.minimum(vel, gaps(pos, p.road))
    moved = pos + vel
    sim.flow = int(np.count_nonzero(moved >= p.road))
    sim.pos, sim.vel = moved % p.road, vel
    show(sim)


def show(sim):
    road = sim.params.road
    cx.metric("cars", sim.pos.size)
    cx.metric("mean_speed", sim.vel.mean())
    cx.metric("min_gap", gaps(np.sort(sim.pos), road).min())
    cx.metric("flow", sim.flow)
    angle = 2 * np.pi * sim.pos / road
    cx.points("road", np.column_stack([np.cos(angle), np.sin(angle)]), color=sim.vel, vmin=0,
              vmax=sim.params.max_speed, bounds=(-1.2, -1.2, 1.2, 1.2))
