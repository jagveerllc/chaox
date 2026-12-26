"""Broken: the bounce keeps all of the speed (the restitution is forgotten), so no energy is lost."""

import chaox as cx

params = cx.params(
    drop_height=cx.number(10.0, min=0.1, max=100.0, unit="m", help="Starting height"),
    restitution=cx.number(0.8, min=0.0, max=1.0, help="Share of the speed kept at each bounce"),
    gravity=cx.number(9.81, min=0.1, max=30.0, unit="m/s²"),
)
cx.settings(steps=500, dt=0.01)


def setup(sim):
    sim.y = sim.params.drop_height
    sim.v = 0.0
    sim.bounces = 0
    show(sim)


def step(sim, dt):
    p = sim.params
    # Semi-implicit Euler: velocity first, then position with the new velocity.
    sim.v -= p.gravity * dt
    sim.y += sim.v * dt
    if sim.y <= 0.0 and sim.v < 0.0:
        sim.y = 0.0
        sim.v = -sim.v
        sim.bounces += 1
    show(sim)


def show(sim):
    g = sim.params.gravity
    cx.metric("height", sim.y, unit="m")
    cx.metric("velocity", sim.v, unit="m/s")
    cx.metric("energy", g * sim.y + sim.v**2 / 2, unit="J/kg")
    cx.metric("bounces", sim.bounces)
    cx.points("ball", [[0.0, sim.y]], size=8, bounds=(-5, -0.5, 5, 11))


def summary(sim):
    return {"bounces": sim.bounces, "height": sim.y}
