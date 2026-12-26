# Breaks the worker's own glue at step 3, outside user code: MODE "recorder" removes the recorder (an error
# inside the bridge), "step" replaces the bridge's step method (an error in the worker's JavaScript), "export"
# makes the bridge's export return junk (an error in the worker's JavaScript while it exports).
import gc

import chaox as cx

MODE = "{mode}"
cx.settings(steps=1000, dt=1.0)


def setup(sim):
    pass


def step(sim, dt):
    if sim.step == 3:
        for obj in gc.get_objects():
            if type(obj).__name__ != "Live":
                continue
            if MODE == "export":
                obj.export = lambda directory: ["junk"]
            else:
                setattr(obj, "recorder" if MODE == "recorder" else "step", None)
    cx.metric("s", sim.step)
