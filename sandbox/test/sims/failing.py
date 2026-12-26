import chaox as cx

params = cx.params(fail_at=cx.integer(3, min=0, max=100))
cx.settings(steps=50, dt=0.5)


def setup(sim):
    sim.n = 0


def step(sim, dt):
    sim.n += 1
    if sim.step == sim.params.fail_at:
        x = 1 / 0
    cx.metric("n", sim.n)
