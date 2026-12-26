import numpy as np

from ..checks import Check, align
from . import Task

PROMPT = """\
Opinion dynamics with bounded confidence (the Deffuant model) on a social network: a Watts–Strogatz \
small-world graph of 500 people, each linked to their 6 nearest neighbours, with rewiring probability 0.1. \
Everyone starts with an opinion drawn uniformly between 0 and 1. Each step, pick 200 random links one after \
another; when the two people's opinions differ by less than 0.3, each moves 30% of the way towards the \
other's opinion (both moves use the opinions from before that interaction).

Emit these metrics every step:
- `mean_opinion`: the average opinion
- `opinion_spread`: the standard deviation of the opinions
- `min_opinion` and `max_opinion`
- `link_disagreement`: the average, over the network's links, of the absolute difference between the opinions \
of the two people it links

Show the network with people coloured by opinion. It will run for 300 steps (dt = 1)."""


def check(c: Check) -> None:
    mean, spread = c.metric("mean_opinion"), c.metric("opinion_spread")
    low, high = c.metric("min_opinion"), c.metric("max_opinion")
    # Each interaction moves two opinions towards each other by the same amount: the mean can't change, and
    # the spread, the highest and the lowest opinion can only shrink.
    c.conserved(mean, abs_tol=1e-6, label=f"{mean.label} (symmetric interactions keep the mean)")
    c.nonincreasing(spread, tol=1e-9)
    c.nondecreasing(low, tol=1e-9)
    c.nonincreasing(high, tol=1e-9)
    c.at_least(low, 0.0)
    c.at_most(high, 1.0)
    c.expect(
        0.25 <= spread.first <= 0.33,
        f"uniform opinions have a spread of about 0.29, but {spread.label} starts at {spread.first:.3g}",
    )
    c.expect(
        spread.last < 0.5 * spread.first,
        f"with a confidence bound of 0.3 opinions should converge, but "
        f"{spread.label} only falls from {spread.first:.3g} to {spread.last:.3g}",
    )
    # People only meet along links, so linked people soon agree more than random pairs do. Over steps 10-20 the
    # link disagreement is 0.94-1.05 times the spread for the reference (20 seeds), and 1.11-1.18 when people
    # meet at random whatever the network.
    links = c.metric("link_disagreement")
    steps, (ld, sp) = align(links, spread)
    early = (steps >= 10) & (steps <= 20) & (sp > 0)
    if c.expect(bool(early.any()), f"{links.label} and {spread.label} have no samples at steps 10-20"):
        ratio = float(np.mean(ld[early] / sp[early]))
        c.expect(
            ratio < 1.08,
            f"over steps 10-20 {links.label} is {ratio:.3g} times the spread, as if people met at "
            "random: opinions should only spread along the network's links (expected below 1.08)",
        )
    c.shows("network", "the network", items=500)


TASK = Task(
    id="opinion_dynamics",
    title="Opinion dynamics on a network (Deffuant)",
    difficulty="medium",
    prompt=PROMPT,
    steps=300,
    dt=1.0,
    metrics=("mean_opinion", "opinion_spread", "min_opinion", "max_opinion", "link_disagreement"),
    check=check,
)
