# setup() never returns while `stuck`; it says so first (a log entry posted straight to the page).
import js
from pyodide.ffi import to_js

import chaox as cx

params = cx.params(stuck=cx.boolean(True))
cx.settings(steps=1000, dt=1.0)


def setup(sim):
    if sim.params.stuck:
        js.postMessage(to_js({"type": "log", "step": 0, "t": 0, "level": "info", "message": "hanging in setup"},
                             dict_converter=js.Object.fromEntries))
    while sim.params.stuck:
        pass
    cx.log("setup done")


def step(sim, dt):
    cx.metric("step", sim.step)
