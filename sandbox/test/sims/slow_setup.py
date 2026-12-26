# setup() takes two seconds; it says when it starts (a log entry posted straight to the page).
import time

import js
from pyodide.ffi import to_js

import chaox as cx


def setup(sim):
    js.postMessage(to_js({"type": "log", "step": 0, "t": 0, "level": "info", "message": "slow setup started"},
                         dict_converter=js.Object.fromEntries))
    started = time.time()
    while time.time() - started < 2:
        pass
    cx.log("slow setup done")


def step(sim, dt):
    pass
