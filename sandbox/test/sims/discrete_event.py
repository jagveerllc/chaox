import mesa
import simpy

import chaox as cx

cx.settings(steps=10, dt=1.0)


def setup(sim):
    sim.env = simpy.Environment()
    sim.served = 0

    def customer(env):
        yield env.timeout(0.5)
        sim.served += 1

    for _ in range(20):
        sim.env.process(customer(sim.env))
    cx.log(f"simpy {simpy.__version__} mesa {mesa.__version__}")


def step(sim, dt):
    sim.env.run(until=sim.t + dt)
    cx.metric("served", sim.served)
