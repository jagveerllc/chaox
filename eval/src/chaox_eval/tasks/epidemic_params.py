from ..checks import Check, align
from . import RunSpec, Task

N = 10_000

PROMPT = """\
An SIR epidemic in a well-mixed population of 10,000 people, as a deterministic compartment model: \
dS/dt = −β·S·I/N, dI/dt = β·S·I/N − γ·I and dR/dt = γ·I. Start with 10 infected people and everyone else \
susceptible.

Expose the infection rate β and the recovery rate γ as parameters named `beta` (default 0.3 per day) and \
`gamma` (default 0.1 per day), so an agent can run it with other values.

Emit metrics named `susceptible`, `infected` and `recovered` every step. It will run for 800 steps of \
dt = 0.5 days."""

RUNS = (
    RunSpec("default"),
    RunSpec("slower", {"beta": 0.15}),
    RunSpec("contained", {"beta": 0.08}),
)


def check(c: Check) -> None:
    final = {}
    peak = {}
    for run in ("default", "slower", "contained"):
        s = c.metric("susceptible", run=run)
        i = c.metric("infected", run=run)
        r = c.metric("recovered", run=run)
        _, (sv, iv, rv) = align(s, i, r)
        total = sv + iv + rv
        c.expect(
            bool((abs(total - N) <= 1e-3 * N).all()),
            f"S + I + R should stay 10,000 in run {run!r}, but ranges from {total.min():.6g} to {total.max():.6g}",
        )
        for x in (s, i, r):
            c.at_least(x, 0.0, tol=1e-6)
        c.nonincreasing(s, tol=1e-6)
        c.nondecreasing(r, tol=1e-6)
        c.expect(
            5 <= i.first <= 20,
            f"the epidemic starts with 10 infected, but {i.label} starts at {i.first:.4g} in run {run!r}",
        )
        final[run] = r.last / N
        peak[run] = i.max / N
    # Final epidemic size z solves z = 1 − exp(−R0·z): 94% at R0 = 3, 58% at R0 = 1.5, none below R0 = 1.
    c.expect(
        final["default"] > 0.85, f"with β = 0.3, γ = 0.1 (R0 = 3) about 94% get infected, not {final['default']:.0%}"
    )
    c.expect(
        0.4 <= final["slower"] <= 0.7,
        f"with beta = 0.15 (R0 = 1.5) about 58% get infected, not {final['slower']:.0%}: is `beta` used?",
    )
    c.expect(
        final["contained"] < 0.02,
        f"with beta = 0.08 (R0 = 0.8) the outbreak dies out, but "
        f"{final['contained']:.1%} get infected: is `beta` used?",
    )
    c.expect(
        peak["default"] > peak["slower"] > peak["contained"], f"a lower `beta` should lower the epidemic peak ({peak})"
    )


TASK = Task(
    id="epidemic_params",
    title="SIR epidemic with parameters for an agent",
    difficulty="medium",
    prompt=PROMPT,
    steps=800,
    dt=0.5,
    metrics=("susceptible", "infected", "recovered"),
    params=("beta", "gamma"),
    runs=RUNS,
    check=check,
    stochastic=False,
)
