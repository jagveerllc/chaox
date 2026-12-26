# Crashes its worker at step 5: an error thrown from a JavaScript timer, outside any Python call the worker
# makes, so it surfaces as the worker's own uncaught error.
import js
from pyodide.ffi import create_proxy

import chaox as cx

cx.settings(steps=100000, dt=1.0)


def setup(sim):
    cx.log("crash setup")


def boom():
    raise RuntimeError("boom")


def step(sim, dt):
    if sim.step == 5:
        sim.boom = create_proxy(boom)
        js.setTimeout(sim.boom, 0)
    cx.metric("s", sim.step)
