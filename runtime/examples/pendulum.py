"""Chaotic double pendulum

A pendulum hanging from a pendulum: a textbook chaotic system. Several copies start a hair's breadth
apart (their lower arms differ by a millionth of a degree) and soon swing completely differently. The
equations of motion are integrated with fourth-order Runge-Kutta, vectorised over the copies; the
energy metric shows how well the integrator conserves energy, and the separation metric grows
exponentially until the copies are unrelated.
"""

import numpy as np

import chaox as cx

params = cx.params(
    angle1=cx.number(120.0, min=-180.0, max=180.0, help="Starting angle of the upper arm", unit="°"),
    angle2=cx.number(-20.0, min=-180.0, max=180.0, help="Starting angle of the lower arm", unit="°"),
    copies=cx.integer(3, min=1, max=8, help="Pendulums started almost together"),
    offset=cx.number(1e-6, min=0.0, max=1.0, help="Difference in the lower arm's starting angle", unit="°"),
    mass_ratio=cx.number(1.0, min=0.1, max=10.0, help="Lower mass / upper mass"),
    substeps=cx.integer(4, min=1, max=50, help="Integration steps per frame"),
)
cx.settings(steps=1500, dt=0.02)

G = 9.81
L1 = L2 = 1.0
COLORS = ["#a78bfa", "#f58518", "#54a24b", "#e45756", "#4c78a8", "#eeca3b", "#b279a2", "#72b7b2"]


def derivatives(state, m2):
    """d/dt of (theta1, theta2, omega1, omega2) for each row, with the upper mass 1 and the lower m2."""
    t1, t2, w1, w2 = state.T
    m1 = 1.0
    delta = t1 - t2
    den = 2 * m1 + m2 - m2 * np.cos(2 * delta)
    a1 = (
        -G * (2 * m1 + m2) * np.sin(t1)
        - m2 * G * np.sin(t1 - 2 * t2)
        - 2 * np.sin(delta) * m2 * (w2**2 * L2 + w1**2 * L1 * np.cos(delta))
    ) / (L1 * den)
    a2 = (
        2 * np.sin(delta) * (w1**2 * L1 * (m1 + m2) + G * (m1 + m2) * np.cos(t1) + w2**2 * L2 * m2 * np.cos(delta))
    ) / (L2 * den)
    return np.column_stack([w1, w2, a1, a2])


def rk4(state, h, m2):
    k1 = derivatives(state, m2)
    k2 = derivatives(state + h / 2 * k1, m2)
    k3 = derivatives(state + h / 2 * k2, m2)
    k4 = derivatives(state + h * k3, m2)
    return state + h / 6 * (k1 + 2 * k2 + 2 * k3 + k4)


def positions(state):
    """(copies, 2) positions of the two bobs, with the pivot at the origin and y up."""
    t1, t2 = state[:, 0], state[:, 1]
    bob1 = np.column_stack([L1 * np.sin(t1), -L1 * np.cos(t1)])
    bob2 = bob1 + np.column_stack([L2 * np.sin(t2), -L2 * np.cos(t2)])
    return bob1, bob2


def energy(state, m2):
    t1, t2, w1, w2 = state.T
    kinetic = 0.5 * L1**2 * w1**2 + 0.5 * m2 * (L1**2 * w1**2 + L2**2 * w2**2 + 2 * L1 * L2 * w1 * w2 * np.cos(t1 - t2))
    potential = -(1 + m2) * G * L1 * np.cos(t1) - m2 * G * L2 * np.cos(t2)
    return kinetic + potential


def setup(sim):
    p = sim.params
    k = np.arange(p.copies)
    sim.state = np.column_stack(
        [
            np.full(p.copies, np.radians(p.angle1)),
            np.radians(p.angle2 + k * p.offset),
            np.zeros(p.copies),
            np.zeros(p.copies),
        ]
    )
    sim.energy0 = energy(sim.state, p.mass_ratio)
    show(sim)


def step(sim, dt):
    p = sim.params
    h = dt / p.substeps
    for _ in range(p.substeps):
        sim.state = rk4(sim.state, h, p.mass_ratio)
    show(sim)


def show(sim):
    p = sim.params
    n = p.copies
    bob1, bob2 = positions(sim.state)
    colors = COLORS[:n]
    # The arms as a network: node 0 is the pivot, then each copy's two bobs; edges pivot-bob1 and bob1-bob2.
    pos = np.vstack([[[0.0, 0.0]], np.column_stack([bob1, bob2]).reshape(2 * n, 2)])
    edges = [(0, 1 + 2 * i) for i in range(n)] + [(1 + 2 * i, 2 + 2 * i) for i in range(n)]
    cx.network(
        "arms",
        edges=edges,
        nodes=2 * n + 1,
        pos=pos,
        color=["#888888"] + [c for c in colors for _ in (0, 1)],
        size=[3] + [6, 4] * n,
        bounds=(-2.2, -2.2, 2.2, 2.2),
    )
    cx.points("tips", bob2, color=colors, size=4, trail=150, layer_on="arms", bounds=(-2.2, -2.2, 2.2, 2.2))
    drift = np.abs(energy(sim.state, p.mass_ratio) - sim.energy0).max()
    cx.metric("energy error", drift, unit="J/kg")
    if n > 1:
        # On a log scale, exponential growth is a straight line: its slope is the Lyapunov exponent.
        cx.metric("log10 separation", np.log10(np.linalg.norm(bob2[1] - bob2[0]) + 1e-300))


def summary(sim):
    _, bob2 = positions(sim.state)
    out = {"energy_error": float(np.abs(energy(sim.state, sim.params.mass_ratio) - sim.energy0).max())}
    if sim.params.copies > 1:
        out["separation"] = float(np.linalg.norm(bob2[1] - bob2[0]))
    return out
