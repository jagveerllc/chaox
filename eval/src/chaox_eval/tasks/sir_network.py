from ..checks import Check, align
from . import Task

PEOPLE, VACCINATED = 1000, 300

PROMPT = """\
An SIR epidemic on a contact network: a Watts–Strogatz small-world graph of 1,000 people, each linked to \
their 6 nearest neighbours, with rewiring probability 0.1. At the start, vaccinate exactly 300 people (30%), \
chosen at random (they are immune and never get infected), then infect 10 of the unvaccinated people at \
random. \
Each step, every infected person infects each susceptible neighbour with probability 0.1, and then recovers \
with probability 0.1 (recovered people are immune).

Emit metrics named `susceptible`, `infected`, `recovered` and `vaccinated` (the number of people in each \
state) every step. Show the contact network with people coloured by state. It will run for 300 steps (dt = 1)."""


def check(c: Check) -> None:
    s, i, r, v = (c.metric(name) for name in ("susceptible", "infected", "recovered", "vaccinated"))
    for x in (s, i, r, v):
        c.whole_numbers(x)
        c.at_least(x, 0.0)
    _, (sv, iv, rv, vv) = align(s, i, r, v)
    total = sv + iv + rv + vv
    c.expect(
        bool((total == PEOPLE).all()),
        f"susceptible + infected + recovered + vaccinated should be 1,000, "
        f"but ranges from {total.min():g} to {total.max():g}",
    )
    c.conserved(v, label=f"{v.label} (vaccinated people never get infected)")
    c.expect(v.first == VACCINATED, f"exactly 300 people are vaccinated, not {v.first:g}")
    c.nonincreasing(s)
    c.nondecreasing(r)
    c.expect(5 <= i.first <= 30, f"the epidemic starts with 10 infected, but {i.label} starts at {i.first:g}")
    # A contact transmits with about 53% chance over an infection (0.1 per step, recovery 0.1 per step), so
    # even with 300 vaccinated the outbreak spreads (185 to 524 infected over 20 seeds of the reference), and
    # after 300 steps it is over.
    c.expect(
        r.last >= 100, f"the outbreak should spread through the unvaccinated, but only {r.last:g} people were infected"
    )
    c.expect(i.last <= 5, f"the outbreak should be over after 300 steps, but {i.label} is still {i.last:g}")
    c.shows("network", "the contact network", items=1000)


TASK = Task(
    id="sir_network",
    title="SIR on a small-world network with vaccination",
    difficulty="hard",
    prompt=PROMPT,
    steps=300,
    dt=1.0,
    metrics=("susceptible", "infected", "recovered", "vaccinated"),
    check=check,
)
