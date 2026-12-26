import chaox as cx

params = cx.params(stuck=cx.boolean(True))
cx.settings(steps=1000, dt=1.0)


def setup(sim):
    cx.log(f"setup stuck={sim.params.stuck}")


def step(sim, dt):
    while sim.params.stuck:
        pass
    cx.metric("step", sim.step)
