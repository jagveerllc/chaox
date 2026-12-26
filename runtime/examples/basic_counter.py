"""Counter and clock

The smallest useful simulation: a counter and a clock, shown as metrics, with a log line now and then.
Start here to see the shape of every Chaox file: parameters and settings at the top, setup() once,
step() every step, and summary() for the numbers to report at the end.
"""

import chaox as cx

params = cx.params(
    increment=cx.integer(1, min=1, max=10, help="How much the counter grows each step"),
)
cx.settings(steps=100, dt=0.1)


def setup(sim):
    sim.counter = 0
    cx.log("counter started")


def step(sim, dt):
    sim.counter += sim.params.increment
    # sim.t is the time at the start of this step, so the clock reads sim.t + dt once it's done (rounded:
    # in floating point 0.1 + 0.2 is 0.30000000000000004).
    cx.metric("counter", sim.counter)
    cx.metric("time", round(sim.t + dt, 9), unit="s")
    if sim.counter % 50 == 0:
        cx.log(f"the counter reached {sim.counter}")


def summary(sim):
    return {"counter": sim.counter, "time": sim.t}
