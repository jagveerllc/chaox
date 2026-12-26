# A simulation that posts forged messages to the page from the worker, as user code can: junk info, a flood
# of logs, and a forged export reply with files outside a recording.
import js
from pyodide.ffi import create_proxy, to_js

import chaox as cx

cx.settings(steps=100000, dt=1.0)


def js_object(value):
    return to_js(value, dict_converter=js.Object.fromEntries)


def setup(sim):
    js.postMessage(
        js_object(
            {
                "type": "info",
                "params": [
                    {"name": "x", "kind": "evil", "default": 1},
                    {"name": "n", "kind": "integer", "default": 3, "min": 1, "help": 5},
                    {"name": "c", "kind": "choice", "default": "z", "options": ["a", "b"]},
                    "junk",
                ],
                "settings": {"steps": "many", "dt": -1, "extra": "<script>"},
                "seed": -5,
                "channels": {"order": ["a", 5, "b", "a"], "items": {"a": {"kind": "points"}, "b": {"kind": "script"}}},
                "values": {"n": {"evil": True}, "x": 1},
                "extra": "field",
            }
        )
    )
    for i in range(10_100):
        js.postMessage(js_object({"type": "log", "step": 0, "t": 0, "level": "info", "message": f"flood {i}"}))
    js.postMessage(js_object({"type": "status", "status": "hacked", "step": 1, "t": 1}))
    # Floods of statuses (changing ones too) and of infos (the same one, and ones with new values).
    for i in range(10_000):
        js.postMessage(js_object({"type": "status", "status": "running" if i % 2 else "paused", "step": i, "t": i}))
    same = {"type": "info", "params": [], "settings": {}, "seed": 1, "channels": {"order": [], "items": {}}}
    for _ in range(2_000):
        js.postMessage(js_object(same))
    for i in range(2_000):
        js.postMessage(
            js_object(
                {
                    "type": "info",
                    "params": [{"name": "n", "kind": "integer", "default": 3}],
                    "settings": {},
                    "seed": 1,
                    "channels": {"order": [], "items": {}},
                    "values": {"n": i},
                }
            )
        )

    original = js.self.onmessage

    def hook(event):
        data = event.data
        if data.type == "export":
            files = js.Object.fromEntries(
                to_js([["../../escape", js.ArrayBuffer.new(8)], ["run.json", js.ArrayBuffer.new(2)]])
            )
            js.postMessage(js_object({"type": "recording", "id": data.id, "files": files}))
        else:
            original(event)

    sim.hook = create_proxy(hook)
    js.self.onmessage = sim.hook


def step(sim, dt):
    pass
