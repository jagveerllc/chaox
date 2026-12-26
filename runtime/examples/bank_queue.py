"""Bank queue (M/M/c, SimPy)

Customers arrive at random (a Poisson process) and wait in one line for the first free teller; service
times are exponential. SimPy runs the discrete-event model and each Chaox step advances it by dt
minutes. The summary compares the measured mean wait with queueing theory (the Erlang C formula).
"""

import math

import numpy as np
import simpy

import chaox as cx

params = cx.params(
    tellers=cx.integer(3, min=1, max=12, help="Tellers serving the line"),
    arrival_rate=cx.number(2.5, min=0.1, max=20.0, help="Customers arriving per minute", unit="1/min"),
    service_time=cx.number(1.0, min=0.1, max=10.0, help="Mean time to serve a customer", unit="min"),
)
cx.settings(steps=480, dt=1.0)  # an eight-hour day, a minute at a time


def customer(env, sim):
    arrived = env.now
    with sim.desks.request() as turn:
        yield turn
        sim.waits.append(env.now - arrived)
        sim.total_wait += env.now - arrived
        yield env.timeout(sim.rng.exponential(sim.params.service_time))
    sim.served += 1


def arrivals(env, sim):
    while True:
        yield env.timeout(sim.rng.exponential(1 / sim.params.arrival_rate))
        env.process(customer(env, sim))


def setup(sim):
    sim.env = simpy.Environment()
    sim.desks = simpy.Resource(sim.env, capacity=sim.params.tellers)
    sim.waits = []  # every customer's wait, for percentiles at the end
    sim.total_wait = 0.0  # a running total, so the mean costs nothing per step
    sim.served = 0
    sim.env.process(arrivals(sim.env, sim))
    show(sim)


def step(sim, dt):
    sim.env.run(until=sim.t + dt)  # SimPy's clock and Chaox's agree: both are in minutes
    show(sim)


def show(sim):
    busy, waiting = sim.desks.count, len(sim.desks.queue)
    cx.metric("waiting", waiting, group="customers")
    cx.metric("being served", busy, group="customers")
    cx.metric("mean wait", sim.total_wait / max(len(sim.waits), 1), unit="min")
    # Each marker shows occupancy of a service slot or position in the queue.
    count = sim.params.tellers
    bounds = (0, 0, 100, 66)
    desks = np.column_stack([(np.arange(count) + 0.5) * 100 / count, np.full(count, 57)])
    cx.points(
        "bank",
        desks,
        glyph="station",
        color=["#42cded"] * busy + ["#96db83"] * (count - busy),
        label=["Busy"] * busy + ["Free"] * (count - busy),
        size=min(22, 94 / count),
        bounds=bounds,
    )
    cx.points(
        "at a desk",
        desks[:busy] - [0, 10],
        glyph="person",
        color="#42cded",
        size=min(16, 130 / count),
        layer_on="bank",
        bounds=bounds,
    )
    # A serpentine line. Increase the number of columns as the queue grows to keep everyone in the scene.
    cols = max(8, math.ceil(math.sqrt(waiting * 2.5)))
    rows = max(3, math.ceil(waiting / cols))
    row, col = np.divmod(np.arange(waiting), cols)
    x = (np.where(row % 2, cols - col - 1, col) + 0.5) * 100 / cols
    y = 40 - (row + 0.5) * 40 / rows
    cx.points(
        "waiting line",
        np.column_stack([x, y]),
        glyph="person",
        color="#bc9bfd",
        size=min(17, 132 / cols),
        layer_on="bank",
        bounds=bounds,
    )


def erlang_c_wait(arrival_rate, service_time, tellers):
    """The mean wait in an M/M/c queue, or None when the queue grows without limit."""
    load = arrival_rate * service_time  # offered load, in tellers' worth of work
    if load >= tellers:
        return None
    top = load**tellers / math.factorial(tellers) * tellers / (tellers - load)
    p_wait = top / (sum(load**k / math.factorial(k) for k in range(tellers)) + top)
    return p_wait * service_time / (tellers - load)


def summary(sim):
    p = sim.params
    return {
        "served": sim.served,
        "mean_wait": float(np.mean(sim.waits)) if sim.waits else 0.0,
        "p90_wait": float(np.percentile(sim.waits, 90)) if sim.waits else 0.0,
        "theory_mean_wait": erlang_c_wait(p.arrival_rate, p.service_time, p.tellers),
        "utilisation": p.arrival_rate * p.service_time / p.tellers,
    }
