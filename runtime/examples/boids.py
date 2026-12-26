"""Boids flocking

Craig Reynolds' boids (1986): each bird follows three local rules (keep apart from the closest
neighbours, match their heading, move towards their centre) and a flock emerges. Vectorised with numpy
over all pairs of boids, on a square that wraps around at the edges.
"""

import numpy as np

import chaox as cx

params = cx.params(
    n=cx.integer(200, min=10, max=1000, step=10, help="Number of boids"),
    radius=cx.number(10.0, min=2.0, max=30.0, help="How far a boid sees its neighbours", live=True),
    separation=cx.number(0.05, min=0.0, max=0.3, help="Steering away from boids that are too close", live=True),
    alignment=cx.number(0.05, min=0.0, max=0.3, help="Steering towards the neighbours' heading", live=True),
    cohesion=cx.number(0.005, min=0.0, max=0.05, help="Steering towards the neighbours' centre", live=True),
    max_speed=cx.number(2.0, min=0.5, max=5.0, unit="units/s", live=True),
)
cx.settings(steps=600, dt=1.0)

SIZE = 100.0


def setup(sim):
    p = sim.params
    sim.pos = sim.rng.uniform(0, SIZE, (p.n, 2))
    direction = sim.rng.normal(0, 1, (p.n, 2))  # Gaussian vectors point in uniformly random directions
    sim.vel = direction / np.linalg.norm(direction, axis=1, keepdims=True) * p.max_speed / 2
    show(sim)


def step(sim, dt):
    p = sim.params
    # offset[i, j] points from boid i to boid j, the short way round the wrapping square.
    offset = sim.pos[None, :, :] - sim.pos[:, None, :]
    offset = (offset + SIZE / 2) % SIZE - SIZE / 2
    dist = np.sqrt((offset**2).sum(axis=-1))
    near = (dist > 0) & (dist < p.radius)
    count = near.sum(axis=1, keepdims=True)
    alone = count == 0
    count = np.maximum(count, 1)

    centre = (offset * near[..., None]).sum(axis=1) / count
    heading = np.where(alone, 0.0, (sim.vel[None, :, :] * near[..., None]).sum(axis=1) / count - sim.vel)
    crowded = near & (dist < p.radius / 3)
    away = -(offset / np.maximum(dist, 1e-9)[..., None] * crowded[..., None]).sum(axis=1)

    sim.vel = sim.vel + p.cohesion * centre + p.alignment * heading + p.separation * away
    # Boids never stop: keep each speed between half the maximum and the maximum.
    speed = np.maximum(np.linalg.norm(sim.vel, axis=1, keepdims=True), 1e-9)
    sim.vel *= np.clip(speed, p.max_speed / 2, p.max_speed) / speed
    sim.pos = (sim.pos + sim.vel * dt) % SIZE
    show(sim)


def polarisation(vel):
    """1 when every boid heads the same way, near 0 when headings are random."""
    unit = vel / np.maximum(np.linalg.norm(vel, axis=1, keepdims=True), 1e-9)
    return float(np.linalg.norm(unit.mean(axis=0)))


def show(sim):
    heading = np.arctan2(sim.vel[:, 1], sim.vel[:, 0])
    cx.points(
        "flock",
        sim.pos,
        color=heading,
        palette="bearing",
        vmin=-np.pi,
        vmax=np.pi,
        bounds=(0, 0, SIZE, SIZE),
        trail=18,
        ids=np.arange(len(heading)),
        heading=heading,
        sight=sim.params.radius,
        wrap=True,
    )
    cx.metric("polarisation", polarisation(sim.vel))
    cx.metric("mean speed", np.linalg.norm(sim.vel, axis=1).mean(), unit="units/s")


def summary(sim):
    return {"polarisation": polarisation(sim.vel), "mean_speed": float(np.linalg.norm(sim.vel, axis=1).mean())}
