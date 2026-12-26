from ..checks import Check
from . import Task

PROMPT = """\
Schelling's segregation model on a 30 × 30 grid that wraps around at the edges. 90% of the cells hold an \
agent, half of type A and half of type B, placed at random; the rest are empty. An agent is unhappy when fewer \
than 40% of the agents among its 8 neighbouring cells are of its own type (an agent with no neighbours is \
happy). Each step, every agent that is unhappy moves to a random empty cell, one agent at a time in random \
order.

Emit these metrics every step:
- `agents`: the number of agents
- `unhappy`: the number of unhappy agents
- `segregation`: the average, over agents with at least one neighbour, of the fraction of their neighbours \
that are of their own type

Show the grid as a heatmap. It will run for 100 steps (dt = 1)."""


def check(c: Check) -> None:
    agents, unhappy, seg = c.metric("agents"), c.metric("unhappy"), c.metric("segregation")
    c.conserved(agents, label=f"{agents.label} (agents move, they don't appear or vanish)")
    c.expect(abs(agents.first - 810) <= 1, f"90% of 900 cells is 810 agents, not {agents.first:g}")
    c.whole_numbers(unhappy)
    c.at_least(unhappy, 0.0)
    c.at_most(unhappy, agents.first)
    c.at_least(seg, 0.0)
    c.at_most(seg, 1.0)
    c.expect(
        seg.first <= 0.65,
        f"randomly placed agents start near 50% like neighbours, but {seg.label} starts at {seg.first:.3g}",
    )
    c.expect(
        seg.last >= 0.7 and seg.last - seg.first >= 0.1,
        f"moving unhappy agents should segregate the grid "
        f"(above 0.7), but {seg.label} goes from "
        f"{seg.first:.3g} to {seg.last:.3g}",
    )
    c.expect(
        unhappy.last <= 0.25 * unhappy.max,
        f"agents should settle, but {unhappy.label} only falls from {unhappy.max:g} to {unhappy.last:g}",
    )
    c.shows("grid", "the town", shape=(30, 30))


TASK = Task(
    id="schelling",
    title="Schelling segregation",
    difficulty="medium",
    prompt=PROMPT,
    steps=100,
    dt=1.0,
    metrics=("agents", "unhappy", "segregation"),
    check=check,
)
