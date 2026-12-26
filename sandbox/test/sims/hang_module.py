# The file's top level never returns; it says so first (a log entry posted straight to the page).
import js
from pyodide.ffi import to_js

js.postMessage(to_js({"type": "log", "step": 0, "t": 0, "level": "info", "message": "hanging at the top level"},
                     dict_converter=js.Object.fromEntries))
while True:
    pass


def setup(sim):
    pass


def step(sim, dt):
    pass
