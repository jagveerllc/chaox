from functools import cache

import numpy as np
from scipy.integrate import solve_ivp

from ..checks import Check, align
from . import Task

ALPHA, BETA, DELTA, GAMMA = 1.1, 0.4, 0.1, 0.4
DT = 0.01

PROMPT = """\
Model the Lotka–Volterra predator–prey equations, dx/dt = αx − βxy for the prey x and dy/dt = δxy − γy for \
the predators y, with α = 1.1, β = 0.4, δ = 0.1 and γ = 0.4, starting from x = 10 and y = 10. Integrate them \
with the classic fourth-order Runge–Kutta method.

Emit metrics named `prey` and `predators` every step. It will run for 3,000 steps of dt = 0.01."""


def _rates(_t: float, s: np.ndarray) -> list[float]:
    x, y = s
    return [ALPHA * x - BETA * x * y, DELTA * x * y - GAMMA * y]


@cache
def _exact(n: int) -> np.ndarray:
    """The exact solution (to 1e-11) at steps 0 .. n - 1."""
    t = np.arange(n) * DT
    return solve_ivp(_rates, (0.0, float(t[-1])), [10.0, 10.0], t_eval=t, method="DOP853", rtol=1e-11, atol=1e-11).y


def _peaks(values: np.ndarray) -> int:
    inner = values[1:-1]
    return int(np.sum((inner > values[:-2]) & (inner >= values[2:])))


def check(c: Check) -> None:
    prey, predators = c.metric("prey"), c.metric("predators")
    c.at_least(prey, 0.0)
    c.at_least(predators, 0.0)
    steps, (x, y) = align(prey, predators)
    if not c.expect(bool(np.all(x > 0) & np.all(y > 0)), "a population reached zero, which these equations never do"):
        return
    c.expect(
        abs(x[0] - 10) < 0.5 and abs(y[0] - 10) < 0.5,
        f"the run should start at 10 prey and 10 predators, not {x[0]:.3g} and {y[0]:.3g}",
    )
    # The model's conserved quantity: V = δx − γ ln x + βy − α ln y.
    v = DELTA * x - GAMMA * np.log(x) + BETA * y - ALPHA * np.log(y)
    drift = np.abs(v - v[0]).max() / abs(v[0])
    c.expect(
        drift < 0.005,
        f"the Lotka–Volterra invariant drifts by {drift:.2%} (RK4 at dt = 0.01 keeps it within "
        "0.5%): wrong equations or integrator",
    )
    # Fourth-order Runge–Kutta at dt = 0.01 follows the exact trajectory to about 1e-7 of its range; lower-order
    # methods at this dt (Euler, midpoint) drift visibly away from it. (A metric emitted before the update is a
    # step behind, so a one-step offset is allowed.)
    exact = _exact(int(steps.max()) + 2)
    errors = []
    for offset in (-1, 0, 1):
        k = steps + offset
        ok = (k >= 0) & (k < exact.shape[1])
        errors.append(
            max(
                float(np.abs(x[ok] - exact[0, k[ok]]).max() / exact[0].max()),
                float(np.abs(y[ok] - exact[1, k[ok]]).max() / exact[1].max()),
            )
        )
    error = min(errors)
    c.expect(
        error < 1e-4,
        f"the populations stray from the exact solution by {error:.3%} of their range; "
        "fourth-order Runge–Kutta at dt = 0.01 stays within 0.01%",
    )
    c.expect(
        _peaks(x) >= 2 and _peaks(y) >= 2,
        f"30 time units hold at least two cycles, but prey peak {_peaks(x)} and predators {_peaks(y)} time(s)",
    )


TASK = Task(
    id="lotka_volterra",
    title="Lotka–Volterra equations (RK4)",
    difficulty="easy",
    prompt=PROMPT,
    steps=3000,
    dt=DT,
    metrics=("prey", "predators"),
    check=check,
    stochastic=False,
)
