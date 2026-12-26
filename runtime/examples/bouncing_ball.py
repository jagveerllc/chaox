"""Bouncing ball

A ball falls under gravity, bounces off the floor and the walls, and loses a fraction of its speed at
every bounce until it rolls along the floor. Hand-written physics for one body, with a trail behind the
ball, an energy metric and done() to stop once the ball is at rest.
"""

import chaox as cx

params = cx.params(
    gravity=cx.number(9.81, min=1.0, max=30.0, unit="m/s²"),
    restitution=cx.number(0.8, min=0.1, max=1.0, help="Fraction of speed kept at each bounce"),
    height=cx.number(80.0, min=1.0, max=100.0, help="Starting height", unit="m"),
    vx=cx.number(6.0, min=-20.0, max=20.0, help="Horizontal speed", unit="m/s"),
)
cx.settings(steps=3000, dt=0.02)

WIDTH, HEIGHT = 100.0, 100.0
REST_SPEED = 0.5  # a bounce slower than this (m/s) leaves the ball on the floor
ROLLING = 1.0  # deceleration (m/s²) of a ball rolling on the floor


def setup(sim):
    sim.x, sim.y = 10.0, sim.params.height
    sim.vx, sim.vy = sim.params.vx, 0.0
    sim.bounces = 0
    sim.resting = False


def step(sim, dt):
    p = sim.params
    if sim.resting:  # rolling: friction slows it down until it stops
        sim.vx -= min(abs(sim.vx), ROLLING * dt) * (1 if sim.vx > 0 else -1)
    else:
        sim.vy -= p.gravity * dt
    sim.x += sim.vx * dt
    sim.y += sim.vy * dt

    if sim.y < 0:  # the floor: reflect, and lose speed
        sim.y = 0.0
        sim.vy = -sim.vy * p.restitution
        sim.bounces += 1
        if sim.vy < REST_SPEED:
            sim.vy, sim.resting = 0.0, True
            cx.log(f"at rest after {sim.bounces} bounces, t = {sim.t + dt:.2f} s")
    if not 0 <= sim.x <= WIDTH:  # the walls
        sim.x = min(max(sim.x, 0.0), WIDTH)
        sim.vx = -sim.vx * p.restitution

    energy = 0.5 * (sim.vx**2 + sim.vy**2) + p.gravity * sim.y  # per kilogram
    cx.points("ball", [sim.x, sim.y], color="tomato", size=8, trail=60, bounds=(0, 0, WIDTH, HEIGHT))
    cx.metric("height", sim.y, unit="m")
    cx.metric("energy", energy, unit="J/kg")
    cx.metric("bounces", sim.bounces)


def done(sim):
    return sim.resting and sim.vx == 0


def summary(sim):
    return {"bounces": sim.bounces, "resting": sim.resting, "x": sim.x}
