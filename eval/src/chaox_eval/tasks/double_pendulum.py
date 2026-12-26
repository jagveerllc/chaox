import numpy as np

from ..checks import Check, align
from . import Task

G, M, L = 9.81, 1.0, 1.0
SCALE = 3 * M * G * L  # energy scale used for tolerances


def energy(t1: np.ndarray, t2: np.ndarray, w1: np.ndarray, w2: np.ndarray) -> np.ndarray:
    kinetic = 0.5 * M * L**2 * w1**2 + 0.5 * M * L**2 * (w1**2 + w2**2 + 2 * w1 * w2 * np.cos(t1 - t2))
    potential = -2 * M * G * L * np.cos(t1) - M * G * L * np.cos(t2)
    return kinetic + potential


PROMPT = """\
A double pendulum: two point masses of 1 kg on massless rods 1 m long, with gravity 9.81 m/s². It starts at \
rest with the upper rod at 120° and the lower rod at −20° from the downward vertical. Integrate the equations \
of motion with the classic fourth-order Runge–Kutta method.

Emit these metrics every step:
- `theta1` and `theta2`: the rods' angles from the downward vertical, in radians
- `omega1` and `omega2`: their angular velocities, in rad/s
- `energy`: the total energy in J, with zero potential energy at the pivot

It will run for 2,000 steps of dt = 0.005 s."""


def check(c: Check) -> None:
    t1, t2, w1, w2 = c.metric("theta1"), c.metric("theta2"), c.metric("omega1"), c.metric("omega2")
    emitted = c.metric("energy")
    c.expect(
        abs(t1.first - np.radians(120)) < 0.05 and abs(t2.first - np.radians(-20)) < 0.05,
        f"the rods start at 120° and −20° (2.094 and −0.349 rad), not {t1.first:.4g} and {t2.first:.4g}",
    )
    _, (a1, a2, b1, b2) = align(t1, t2, w1, w2)
    e = energy(a1, a2, b1, b2)
    drift = np.abs(e - e[0]).max()
    c.expect(
        drift < 0.01 * SCALE,
        f"total energy (from the angles and angular velocities) drifts by {drift:.3g} J; "
        f"RK4 at dt = 0.005 keeps it within {0.01 * SCALE:.2g} J",
    )
    c.expect(
        np.ptp(a1) > 1.0,
        f"starting at 120° the upper rod swings widely, but {t1.label} only spans {np.ptp(a1):.3g} rad",
    )
    _, (em2, ta, tb, wa, wb) = align(emitted, t1, t2, w1, w2)
    mismatch = np.abs(em2 - energy(ta, tb, wa, wb)).max()
    c.expect(
        mismatch < 0.02 * SCALE,
        f"{emitted.label} differs from the kinetic plus potential energy by up to {mismatch:.3g} J",
    )
    c.expect(
        abs(w1.first) < 0.2 and abs(w2.first) < 0.2,
        f"the pendulum starts at rest, but {w1.label} and {w2.label} start at {w1.first:.3g} and {w2.first:.3g} rad/s",
    )


TASK = Task(
    id="double_pendulum",
    title="Double pendulum (RK4)",
    difficulty="medium",
    prompt=PROMPT,
    steps=2000,
    dt=0.005,
    metrics=("theta1", "theta2", "omega1", "omega2", "energy"),
    check=check,
    stochastic=False,
)
