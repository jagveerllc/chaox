"""Particle fountain

A fountain of particles: each leaves the nozzle with a random speed and angle, falls under gravity and
air drag, bounces off the floor, and is reborn at the nozzle when it gets too old. A fixed pool of
particles in numpy arrays, coloured by age.
"""

import numpy as np

import chaox as cx

params = cx.params(
    particles=cx.integer(1500, min=50, max=20000, step=50, help="Size of the particle pool"),
    speed=cx.number(30.0, min=5.0, max=60.0, help="Mean launch speed", unit="m/s"),
    spread=cx.number(12.0, min=0.0, max=45.0, help="Spread of launch angles", unit="°"),
    lifetime=cx.number(5.0, min=0.5, max=20.0, help="How long a particle lives", unit="s"),
    gravity=cx.number(9.81, min=0.0, max=30.0, unit="m/s²"),
    drag=cx.number(0.1, min=0.0, max=1.0, help="Air drag per second", unit="1/s"),
)
cx.settings(steps=600, dt=0.02)

NOZZLE = np.array([50.0, 0.0])
BOUNCE = 0.5  # share of vertical speed kept when bouncing off the floor


def launch(sim, count):
    """Positions and velocities for count new particles at the nozzle."""
    p = sim.params
    angle = np.radians(90 + sim.rng.normal(0, p.spread, count))
    speed = p.speed * sim.rng.uniform(0.8, 1.2, count)
    return np.tile(NOZZLE, (count, 1)), np.column_stack([np.cos(angle), np.sin(angle)]) * speed[:, None]


def setup(sim):
    n = sim.params.particles
    sim.pos, sim.vel = launch(sim, n)
    # Start with ages spread over a lifetime, so particles are reborn a few at a time, not all at once.
    sim.age = sim.rng.uniform(0, sim.params.lifetime, n)
    sim.born = 0


def step(sim, dt):
    p = sim.params
    sim.vel[:, 1] -= p.gravity * dt
    sim.vel *= 1 - p.drag * dt
    sim.pos += sim.vel * dt
    sim.age += dt

    below = sim.pos[:, 1] < 0
    sim.pos[below, 1] *= -1
    sim.vel[below, 1] *= -BOUNCE

    old = sim.age > p.lifetime
    sim.pos[old], sim.vel[old] = launch(sim, int(old.sum()))
    sim.age[old] = 0
    sim.born += int(old.sum())

    cx.points(
        "fountain",
        sim.pos,
        color=sim.age,
        palette="inferno",
        vmin=0,
        vmax=p.lifetime,
        size=2.5,
        bounds=(0, 0, 100, 60),
    )
    cx.metric("mean height", sim.pos[:, 1].mean(), unit="m")
    cx.metric("kinetic energy", 0.5 * (sim.vel**2).sum(axis=1).mean(), unit="J/kg")
    cx.metric("born per second", old.sum() / dt)


def summary(sim):
    return {"born": sim.born, "mean_height": float(sim.pos[:, 1].mean()), "max_height": float(sim.pos[:, 1].max())}
