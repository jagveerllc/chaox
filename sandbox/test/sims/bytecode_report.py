"""Reports how the modules loaded so far were loaded (test/load.spec.ts)."""

import importlib.util
import json
import sys

import numpy as np

import chaox as cx

STDLIB = next(path for path in sys.path if path.endswith(".zip")) + "/"


def pyc_flags(module):
    """The PEP 552 flags of the bytecode the module was loaded from (1: hash-based, unchecked)."""
    with open(importlib.util.cache_from_source(module.__file__), "rb") as f:
        return int.from_bytes(f.read(8)[4:8], "little")


def setup(sim):
    import chaox._session

    def from_zip(module):  # frozen modules (os, io, ...) have a __file__ there too, but are built in
        frozen = getattr(getattr(module, "__spec__", None), "origin", None) == "frozen"
        return not frozen and (getattr(module, "__file__", None) or "").startswith(STDLIB)

    from_source = sorted(
        name for name, module in list(sys.modules.items()) if from_zip(module) and module.__file__.endswith(".py")
    )
    cx.log(
        "report "
        + json.dumps(
            {
                "stdlib_from_source": from_source,
                "stdlib_compiled": sum(1 for module in list(sys.modules.values()) if from_zip(module)),
                "numpy": pyc_flags(np),
                "numpy_core": pyc_flags(sys.modules["numpy._core.multiarray"]),
                "chaox": pyc_flags(chaox._session),
                "hash_seed": sys.flags.hash_randomization,
            }
        )
    )


def step(sim, dt):
    cx.metric("x", 1.0)
