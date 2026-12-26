"""Broken: one sign in the upper rod's equation is flipped (+ m2 g sin(θ1 − 2θ2)), so energy isn't conserved."""

import numpy as np

import chaox as cx

params = cx.params(
    theta1=cx.number(120.0, min=-180.0, max=180.0, unit="°", help="Upper rod's starting angle"),
    theta2=cx.number(-20.0, min=-180.0, max=180.0, unit="°", help="Lower rod's starting angle"),
)
cx.settings(steps=2000, dt=0.005)

G, M1, M2, L1, L2 = 9.81, 1.0, 1.0, 1.0, 1.0


def derivatives(s):
    t1, t2, w1, w2 = s
    d = t1 - t2
    den = 2 * M1 + M2 - M2 * np.cos(2 * t1 - 2 * t2)
    a1 = (
        -G * (2 * M1 + M2) * np.sin(t1)
        + M2 * G * np.sin(t1 - 2 * t2)
        - 2 * np.sin(d) * M2 * (w2**2 * L2 + w1**2 * L1 * np.cos(d))
    ) / (L1 * den)
    a2 = (2 * np.sin(d) * (w1**2 * L1 * (M1 + M2) + G * (M1 + M2) * np.cos(t1) + w2**2 * L2 * M2 * np.cos(d))) / (
        L2 * den
    )
    return np.array([w1, w2, a1, a2])


def energy(s):
    t1, t2, w1, w2 = s
    kinetic = 0.5 * M1 * (L1 * w1) ** 2 + 0.5 * M2 * (
        (L1 * w1) ** 2 + (L2 * w2) ** 2 + 2 * L1 * L2 * w1 * w2 * np.cos(t1 - t2)
    )
    potential = -(M1 + M2) * G * L1 * np.cos(t1) - M2 * G * L2 * np.cos(t2)
    return kinetic + potential


def setup(sim):
    sim.s = np.array([np.radians(sim.params.theta1), np.radians(sim.params.theta2), 0.0, 0.0])
    show(sim)


def step(sim, dt):
    s = sim.s
    k1 = derivatives(s)
    k2 = derivatives(s + dt / 2 * k1)
    k3 = derivatives(s + dt / 2 * k2)
    k4 = derivatives(s + dt * k3)
    sim.s = s + dt / 6 * (k1 + 2 * k2 + 2 * k3 + k4)
    show(sim)


def show(sim):
    t1, t2, w1, w2 = sim.s
    cx.metric("theta1", t1, group="angle", unit="rad")
    cx.metric("theta2", t2, group="angle", unit="rad")
    cx.metric("omega1", w1, group="angular velocity", unit="rad/s")
    cx.metric("omega2", w2, group="angular velocity", unit="rad/s")
    cx.metric("energy", energy(sim.s), unit="J")
    x1, y1 = L1 * np.sin(t1), -L1 * np.cos(t1)
    x2, y2 = x1 + L2 * np.sin(t2), y1 - L2 * np.cos(t2)
    cx.points("bobs", [[0.0, 0.0], [x1, y1], [x2, y2]], size=[3, 8, 8], bounds=(-2.2, -2.2, 2.2, 2.2))
    cx.points("tip", [[x2, y2]], trail=300, size=2, bounds=(-2.2, -2.2, 2.2, 2.2))
