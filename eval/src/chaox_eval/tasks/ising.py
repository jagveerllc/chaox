import numpy as np

from ..checks import Check
from . import Task

SWITCH = 300
# The reference averages -1.957 to -1.944 over 30 seeds; flips with open edges (whatever energy is reported)
# give -1.929 to -1.912, and open edges throughout -1.88 to -1.86.
COLD_E = (-1.97, -1.937)
HOT_E = (-0.62, -0.50)  # the reference: -0.570 to -0.546

PROMPT = """\
The 2D Ising model on a 32 × 32 lattice with periodic boundaries, coupling J = 1 and no external field, with \
Metropolis dynamics: one step is a sweep of 1,024 attempted single-spin flips at randomly chosen sites, each \
accepted with probability min(1, exp(−ΔE/T)). Start with all spins up. The temperature is T = 1.5 for the \
first 300 steps and T = 4.0 after that.

Emit these metrics for the starting state (before the first step) and after every step:
- `magnetization`: the mean spin, from −1 to 1
- `energy`: the energy per spin, E/N with E = −J Σ sᵢsⱼ over nearest-neighbour pairs
- `temperature`: the current temperature

It will run for 600 steps (dt = 1)."""


def check(c: Check) -> None:
    m, e, temp = c.metric("magnetization"), c.metric("energy"), c.metric("temperature")
    c.at_least(m, -1.0, tol=1e-9)
    c.at_most(m, 1.0, tol=1e-9)
    c.at_least(e, -2.0, tol=1e-9)
    c.at_most(e, 2.0, tol=1e-9)
    # All spins up on a periodic lattice: every one of the 2N bonds is satisfied, so E/N is exactly −2 (open
    # edges would give −1.9375).
    if c.expect(m.step_of(0) == 0 and e.step_of(0) == 0, "the starting state (step 0) wasn't emitted"):
        c.expect(m.first == 1.0, f"all spins start up, so {m.label} starts at 1, not {m.first:.6g}")
        c.expect(
            abs(e.first + 2.0) < 1e-9,
            f"with periodic boundaries the all-up lattice has E/N = −2 exactly, but {e.label} starts at {e.first:.6g}",
        )
    before, after = temp.window(0.0, 0.49), temp.window(0.51, 1.0)
    c.expect(
        bool(np.allclose(before, 1.5) and np.allclose(after, 4.0)),
        "the temperature should be 1.5 for 300 steps, then 4.0",
    )
    # Below the critical temperature (about 2.27) the lattice stays magnetized; above it, it disorders.
    # Ranges calibrated over 20 seeds of the reference.
    cold_m = np.abs(m.window(50 / 600, SWITCH / 600)).mean()
    cold_e = e.window(50 / 600, SWITCH / 600).mean()
    hot_m = np.abs(m.window(400 / 600, 1.0)).mean()
    hot_e = e.window(400 / 600, 1.0).mean()
    c.expect(cold_m >= 0.97, f"at T = 1.5 the lattice stays magnetized (|m| about 0.99), not {cold_m:.3g}")
    c.expect(
        COLD_E[0] <= cold_e <= COLD_E[1],
        f"at T = 1.5 the energy per spin averages about −1.95 ({COLD_E[0]} to {COLD_E[1]}), not {cold_e:.4g}",
    )
    c.expect(hot_m <= 0.2, f"at T = 4 the spins disorder (|m| near 0), but |m| averages {hot_m:.3g}")
    c.expect(
        HOT_E[0] <= hot_e <= HOT_E[1],
        f"at T = 4 the energy per spin averages about −0.57 ({HOT_E[0]} to {HOT_E[1]}), not {hot_e:.4g}",
    )


TASK = Task(
    id="ising",
    title="Ising model (Metropolis)",
    difficulty="hard",
    prompt=PROMPT,
    steps=600,
    dt=1.0,
    metrics=("magnetization", "energy", "temperature"),
    check=check,
    test_seeds=10,  # the energy window separates open-edge flips by less than 0.01: test more seeds
)
