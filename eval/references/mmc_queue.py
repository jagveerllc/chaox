"""A bank as an M/M/c queue with balking, in SimPy: fine below capacity, a full line and balking above it."""

import simpy

import chaox as cx

params = cx.params(
    tellers=cx.integer(3, min=1, max=50),
    service_minutes=cx.number(1.0, min=0.01, max=60.0, help="Mean service time"),
    max_line=cx.integer(10, min=0, max=1000, help="Arrivals balk at a line this long"),
    rate_before=cx.number(2.0, min=0.0, max=100.0, help="Arrivals per minute before the rush"),
    rate_after=cx.number(5.0, min=0.0, max=100.0, help="Arrivals per minute in the rush"),
    rush_minute=cx.number(300.0, min=0.0, max=10_000.0),
)
cx.settings(steps=600, dt=1.0)


def arrivals(sim):
    p = sim.params
    while True:
        rate = p.rate_before if sim.env.now < p.rush_minute else p.rate_after
        yield sim.env.timeout(sim.rng.exponential(1 / rate))
        sim.arrived += 1
        if len(sim.tellers.queue) >= p.max_line:
            sim.balked += 1
        else:
            sim.env.process(customer(sim))


def customer(sim):
    with sim.tellers.request() as turn:
        yield turn
        yield sim.env.timeout(sim.rng.exponential(sim.params.service_minutes))
    sim.served += 1


def setup(sim):
    sim.env = simpy.Environment()
    sim.tellers = simpy.Resource(sim.env, capacity=sim.params.tellers)
    sim.arrived = sim.served = sim.balked = 0
    sim.env.process(arrivals(sim))
    show(sim)


def step(sim, dt):
    sim.env.run(until=sim.t + dt)
    show(sim)


def show(sim):
    cx.metric("queue_length", len(sim.tellers.queue), group="now")
    cx.metric("busy_tellers", sim.tellers.count, group="now")
    cx.metric("arrived", sim.arrived, group="totals")
    cx.metric("served", sim.served, group="totals")
    cx.metric("balked", sim.balked, group="totals")


def summary(sim):
    return {"arrived": sim.arrived, "served": sim.served, "balked": sim.balked,
            "balked_share": sim.balked / max(sim.arrived, 1)}
