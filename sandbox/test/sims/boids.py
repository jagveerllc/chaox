import numpy as np

import chaox as cx

params = cx.params(
    n=cx.integer(300, min=10, max=5000, help="Number of boids"),
    radius=cx.number(8.0, min=1.0, max=30.0),
    max_speed=2.0,
)
cx.settings(steps=600, dt=0.1)


def setup(sim):
    p = sim.params
    sim.pos = sim.rng.uniform(0, 100, (p.n, 2))
    sim.vel = sim.rng.normal(0, 1, (p.n, 2))
    cx.log(f"boids n={p.n}")


def step(sim, dt):
    p = sim.params
    d = sim.pos[None, :, :] - sim.pos[:, None, :]
    d = (d + 50) % 100 - 50
    dist2 = (d**2).sum(-1)
    nb = (dist2 < p.radius * p.radius) & (dist2 > 0)
    cnt = np.maximum(nb.sum(1, keepdims=True), 1)
    coh = (d * nb[..., None]).sum(1) / cnt
    ali = (sim.vel[None, :, :] * nb[..., None]).sum(1) / cnt - sim.vel
    close = (dist2 < 4) & (dist2 > 0)
    sep = -(d * close[..., None]).sum(1)
    sim.vel = sim.vel + 0.01 * coh + 0.05 * ali + 0.1 * sep
    speed = np.linalg.norm(sim.vel, axis=1, keepdims=True)
    sim.vel = np.where(speed > p.max_speed, sim.vel / np.maximum(speed, 1e-9) * p.max_speed, sim.vel)
    sim.pos = (sim.pos + sim.vel * dt) % 100
    speed = np.linalg.norm(sim.vel, axis=1)
    cx.points("flock", sim.pos, color=speed, bounds=(0, 0, 100, 100))
    cx.metric("mean speed", speed.mean())
