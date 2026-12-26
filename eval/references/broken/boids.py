"""Broken: the separation rule has the wrong sign, so close birds pull together instead of apart: the birds
never settle into an ordered flock (polarization stays low)."""

import numpy as np

import chaox as cx

params = cx.params(
    birds=cx.integer(100, min=2, max=2000),
    world=cx.number(100.0, min=10.0, max=1000.0, help="Width and height of the wrap-around world"),
    view=cx.number(10.0, min=1.0, max=50.0, help="Radius for alignment and cohesion"),
    personal_space=cx.number(2.0, min=0.1, max=10.0, help="Radius for separation"),
    alignment=cx.number(0.1, min=0.0, max=1.0),
    cohesion=cx.number(0.01, min=0.0, max=1.0),
    separation=cx.number(0.5, min=0.0, max=5.0),
)
cx.settings(steps=500, dt=1.0)

MIN_SPEED, MAX_SPEED = 0.5, 2.0


def offsets(pos, world):
    """Shortest vector from each bird to each other bird across the wrap-around edges."""
    d = pos[None, :, :] - pos[:, None, :]
    return (d + world / 2) % world - world / 2


def setup(sim):
    p = sim.params
    sim.pos = sim.rng.uniform(0, p.world, (p.birds, 2))
    angle = sim.rng.uniform(0, 2 * np.pi, p.birds)
    sim.vel = np.column_stack([np.cos(angle), np.sin(angle)])
    show(sim)


def step(sim, dt):
    p = sim.params
    d = offsets(sim.pos, p.world)
    dist = np.linalg.norm(d, axis=2)
    np.fill_diagonal(dist, np.inf)
    near = dist < p.view
    close = dist < p.personal_space
    count = np.maximum(near.sum(axis=1, keepdims=True), 1)
    has = near.any(axis=1, keepdims=True)
    align = np.where(has, near @ sim.vel / count - sim.vel, 0.0)
    cohere = np.where(has, (near[:, :, None] * d).sum(axis=1) / count, 0.0)
    safe = np.where(close, dist, 1.0)
    separate = (close[:, :, None] * d / safe[:, :, None] ** 2).sum(axis=1)
    vel = sim.vel + p.alignment * align + p.cohesion * cohere + p.separation * separate
    speed = np.linalg.norm(vel, axis=1, keepdims=True)
    sim.vel = vel / np.maximum(speed, 1e-12) * np.clip(speed, MIN_SPEED, MAX_SPEED)
    sim.pos = (sim.pos + sim.vel * dt) % p.world
    show(sim)


def show(sim):
    p = sim.params
    speed = np.linalg.norm(sim.vel, axis=1)
    heading = sim.vel / speed[:, None]
    dist = np.linalg.norm(offsets(sim.pos, p.world), axis=2)
    np.fill_diagonal(dist, np.inf)
    cx.metric("count", len(sim.pos))
    cx.metric("mean_speed", speed.mean())
    cx.metric("polarization", np.linalg.norm(heading.mean(axis=0)))
    cx.metric("nearest_distance", dist.min(axis=1).mean())
    cx.points("birds", sim.pos, color=np.arctan2(heading[:, 1], heading[:, 0]), palette="turbo",
              vmin=-np.pi, vmax=np.pi, bounds=(0, 0, p.world, p.world))
