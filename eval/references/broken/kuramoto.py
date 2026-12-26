"""Broken: the coupling uses sin(θi − θj), which pushes oscillators apart instead of pulling them together."""

import numpy as np

import chaox as cx

params = cx.params(
    oscillators=cx.integer(100, min=2, max=5000),
    coupling=cx.number(4.0, min=0.0, max=20.0, help="Coupling strength K"),
    spread=cx.number(1.0, min=0.0, max=5.0, help="Standard deviation of the natural frequencies"),
)
cx.settings(steps=1000, dt=0.05)


def velocities(sim):
    theta = sim.theta
    # sin(θj − θi) summed over j, for every i, via the mean field: Im(z e^{-iθi}) with z = Σ e^{iθj}.
    z = np.exp(1j * theta).sum()
    coupling = -(z * np.exp(-1j * theta)).imag
    return sim.omega + sim.params.coupling / theta.size * coupling


def setup(sim):
    p = sim.params
    sim.omega = sim.rng.normal(0.0, p.spread, p.oscillators)
    sim.theta = sim.rng.uniform(0, 2 * np.pi, p.oscillators)
    show(sim)


def step(sim, dt):
    sim.theta = sim.theta + velocities(sim) * dt
    show(sim)


def show(sim):
    z = np.exp(1j * sim.theta).mean()
    cx.metric("order", abs(z))
    cx.metric("mean_frequency", velocities(sim).mean())
    cx.points("phases", np.column_stack([np.cos(sim.theta), np.sin(sim.theta)]), color=sim.omega,
              palette="coolwarm", bounds=(-1.2, -1.2, 1.2, 1.2))
