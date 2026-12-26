import numpy as np

from ..checks import Check, Series, align
from . import Task

TELLERS, MAX_LINE, SWITCH = 3, 10, 300

PROMPT = """\
A bank with 3 tellers, as an M/M/c queue with balking. Customers arrive as a Poisson process and wait in one \
first-come-first-served line; each teller serves one customer at a time, and service times are exponential \
with a mean of 1 minute. A customer who arrives to find 10 or more people waiting in line leaves without \
joining (balks). Customers arrive at 2 per minute for the first 300 minutes, then at 5 per minute (more than \
the tellers can handle) for the rest of the run.

Emit these metrics every step, with time in minutes:
- `queue_length`: customers waiting in line (not being served)
- `busy_tellers`: tellers serving a customer
- `arrived`, `served` and `balked`: running totals of customers since the start

It will run for 600 steps of dt = 1 minute."""


def _at(s: Series, minute: float) -> float:
    """The latest sample at or before a time."""
    i = int(np.searchsorted(s.steps, minute, side="right")) - 1
    return float(s.values[max(i, 0)])


def check(c: Check) -> None:
    queue, busy = c.metric("queue_length"), c.metric("busy_tellers")
    arrived, served, balked = c.metric("arrived"), c.metric("served"), c.metric("balked")
    for s in (queue, busy, arrived, served, balked):
        c.whole_numbers(s)
        c.at_least(s, 0.0)
    c.at_most(busy, TELLERS)
    c.at_most(queue, MAX_LINE)
    for s in (arrived, served, balked):
        c.nondecreasing(s)
    _, (q, b, a, sv, bk) = align(queue, busy, arrived, served, balked)
    gap = np.abs(a - (sv + bk + q + b))
    c.expect(
        bool((gap < 0.5).all()),
        "every customer who arrived is served, balked, in line or at a teller, but "
        f"arrived differs from their sum by up to {gap.max():g}",
    )
    # Below capacity (2 per minute against 3): a short line and almost no balking.
    first = queue.window(50 / 600, SWITCH / 600).mean()
    c.expect(
        first < 3,
        f"at 2 arrivals per minute three tellers keep up (mean line about 0.9), but the line averages {first:.3g}",
    )
    arrived_first = _at(arrived, SWITCH)
    c.expect(450 <= arrived_first <= 750, f"2 per minute for 300 minutes is about 600 arrivals, not {arrived_first:g}")
    c.expect(
        _at(balked, SWITCH) <= 0.05 * arrived_first,
        f"{_at(balked, SWITCH):g} customers balked while the tellers kept up",
    )
    # Above capacity: the line fills up, the tellers stay busy and about 40% of arrivals balk.
    late_queue = queue.window(400 / 600, 1.0).mean()
    c.expect(
        late_queue >= 7,
        f"at 5 arrivals per minute the line should fill up to the balking limit, but it averages {late_queue:.3g}",
    )
    c.expect(busy.window(400 / 600, 1.0).mean() >= 2.7, "with a full line every teller should be busy")
    arrivals_late = _at(arrived, 600) - arrived_first
    c.expect(
        1200 <= arrivals_late <= 1800, f"5 per minute for 300 minutes is about 1,500 arrivals, not {arrivals_late:g}"
    )
    balked_late = _at(balked, 600) - _at(balked, SWITCH)
    c.expect(
        balked_late >= 0.25 * arrivals_late,
        f"overloaded, about 40% of arrivals should balk, but {balked_late:g} of {arrivals_late:g} did",
    )
    served_rate = (_at(served, 600) - _at(served, 400)) / 200
    c.expect(2.4 <= served_rate <= 3.3, f"three busy tellers serve about 3 customers a minute, not {served_rate:.3g}")


TASK = Task(
    id="mmc_queue",
    title="M/M/c queue with balking",
    difficulty="hard",
    prompt=PROMPT,
    steps=600,
    dt=1.0,
    metrics=("queue_length", "busy_tellers", "arrived", "served", "balked"),
    check=check,
)
