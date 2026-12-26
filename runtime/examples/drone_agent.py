"""Drone through waypoints

A drone flies through a list of waypoints, steering with a PD controller (pull towards the waypoint,
damp the velocity) against gravity and gusty wind, and burns fuel in proportion to its thrust. An agent
with a policy: events go to the log, cx.value shows its status, and done() ends the flight.
"""

import numpy as np

import chaox as cx

params = cx.params(
    kp=cx.number(2.0, min=0.1, max=5.0, help="Pull towards the waypoint (proportional gain)"),
    kd=cx.number(2.2, min=0.0, max=5.0, help="Damping (derivative gain)"),
    max_thrust=cx.number(25.0, min=12.0, max=50.0, unit="m/s²"),
    gusts=cx.number(3.0, min=0.0, max=15.0, help="Wind strength", unit="m/s²"),
    fuel=cx.number(100.0, min=10.0, max=500.0, help="Starting fuel"),
)
cx.settings(steps=2000, dt=0.02)

GRAVITY = np.array([0.0, -9.81])
WAYPOINTS = np.array([[20.0, 60.0], [80.0, 85.0], [85.0, 35.0], [30.0, 30.0], [50.0, 55.0]])
REACHED = 3.0  # metres from a waypoint counts as reaching it
CRASH_SPEED = 6.0  # hitting the ground faster than this (m/s) is a crash


def setup(sim):
    sim.pos = np.array([10.0, 0.0])
    sim.vel = np.zeros(2)
    sim.wind = np.zeros(2)
    sim.fuel = sim.params.fuel
    sim.target = 0  # index of the next waypoint
    sim.status = "flying"
    show(sim)


def controller(sim):
    """The policy: accelerate towards the waypoint (damped), on top of the thrust it takes to hover."""
    if sim.fuel <= 0:
        return np.zeros(2)
    p = sim.params
    accel = p.kp * (WAYPOINTS[sim.target] - sim.pos) - p.kd * sim.vel
    # Hovering comes first; steering gets the thrust that's left.
    spare = p.max_thrust - np.linalg.norm(GRAVITY)
    size = np.linalg.norm(accel)
    if size > spare:
        accel *= spare / size
    return accel - GRAVITY


def step(sim, dt):
    p = sim.params
    thrust = controller(sim)
    # Gusts: the wind drifts as a slow random walk pulled back towards calm (an Ornstein-Uhlenbeck process).
    sim.wind += -0.5 * sim.wind * dt + p.gusts * np.sqrt(dt) * sim.rng.normal(size=2)
    sim.vel += (thrust + GRAVITY + sim.wind) * dt
    sim.pos += sim.vel * dt
    sim.fuel = max(0.0, sim.fuel - 0.1 * np.linalg.norm(thrust) * dt)

    if sim.pos[1] <= 0:  # the ground
        if sim.vel[1] < -CRASH_SPEED:
            sim.status = "crashed"
            cx.log(f"crashed at {sim.vel[1]:.1f} m/s, t = {sim.t + dt:.1f} s", level="error")
        sim.pos[1], sim.vel[1] = 0.0, max(sim.vel[1], 0.0)
        if sim.fuel == 0 and sim.status == "flying":
            sim.status = "out of fuel"
            cx.log("landed with an empty tank", level="warn")

    if np.linalg.norm(WAYPOINTS[sim.target] - sim.pos) < REACHED:
        cx.log(f"reached waypoint {sim.target + 1} at t = {sim.t + dt:.1f} s with {sim.fuel:.0f} fuel left")
        sim.target += 1
        if sim.target == len(WAYPOINTS):
            sim.status, sim.target = "done", len(WAYPOINTS) - 1
    show(sim)


def show(sim):
    visited = np.arange(len(WAYPOINTS)) < sim.target + (sim.status == "done")
    cx.points(
        "waypoints",
        WAYPOINTS,
        color=np.where(visited, "#54a24b", "#9d9d9d"),
        size=6,
        label=[str(i + 1) for i in range(len(WAYPOINTS))],
        bounds=(0, 0, 100, 100),
    )
    cx.points("drone", sim.pos, color="#a78bfa", size=7, trail=80, layer_on="waypoints", bounds=(0, 0, 100, 100))
    cx.metric("distance to waypoint", np.linalg.norm(WAYPOINTS[sim.target] - sim.pos), unit="m")
    cx.metric("speed", np.linalg.norm(sim.vel), unit="m/s")
    cx.metric("fuel", sim.fuel)
    cx.value("status", {"status": sim.status, "waypoint": int(sim.target) + 1, "fuel": round(sim.fuel, 1)})


def done(sim):
    return sim.status != "flying"


def summary(sim):
    reached = len(WAYPOINTS) if sim.status == "done" else int(sim.target)
    return {"status": sim.status, "waypoints_reached": reached, "fuel_left": sim.fuel, "time": sim.t}
