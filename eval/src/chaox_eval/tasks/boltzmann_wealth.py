from ..checks import Check
from . import Task

AGENTS = 500

PROMPT = """\
Boltzmann wealth model: 500 agents each start with 1 coin. Every step, each agent that has at least one coin \
gives one coin to another, randomly chosen agent.

Emit these metrics every step:
- `total_wealth`: the number of coins all agents hold together
- `gini`: the Gini coefficient of the agents' wealth (0 is perfect equality)
- `min_wealth`: the smallest wealth of any agent

It will run for 300 steps (dt = 1)."""


def check(c: Check) -> None:
    total, gini, low = c.metric("total_wealth"), c.metric("gini"), c.metric("min_wealth")
    c.conserved(total, abs_tol=1e-6, label=f"{total.label} (coins only change hands)")
    c.expect(abs(total.first - AGENTS) < 1e-6, f"500 agents with 1 coin hold 500 coins, not {total.first:g}")
    c.at_least(low, 0.0)
    c.whole_numbers(low)
    c.at_least(gini, 0.0)
    c.at_most(gini, 1.0)
    # The exchange settles into a skewed (roughly exponential) distribution: a Gini near 0.5.
    late = gini.window(0.5, 1.0)
    c.expect(
        0.4 <= late.mean() <= 0.7,
        f"the wealth distribution should settle near a Gini of 0.5, but "
        f"{gini.label} averages {late.mean():.3g} over the second half",
    )


TASK = Task(
    id="boltzmann_wealth",
    title="Boltzmann wealth model",
    difficulty="easy",
    prompt=PROMPT,
    steps=300,
    dt=1.0,
    metrics=("total_wealth", "gini", "min_wealth"),
    check=check,
)
