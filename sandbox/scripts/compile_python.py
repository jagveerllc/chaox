"""Bytecode for the browser runtime, run at build time inside the vendored Pyodide (scripts/compile-python.mjs).

Pyodide ships the standard library and the wheels as source only, so every worker compiles each module it
imports (over a hundred for Pyodide's own start, then numpy's and chaox's) before running anything. This adds
the bytecode the interpreter would write itself, made by the same interpreter build that runs it:

- wheels: ``<package>/__pycache__/<module>.cpython-314.pyc`` next to every source file outside ``tests/``,
  as a pip install leaves them, and listed in RECORD;
- the standard library zip: ``<module>.pyc`` next to the source of each module the probe below imports
  (zipimport looks for that name); modules nothing imports here stay source only, compiled when imported.

Every .pyc is hash-based and unchecked (PEP 552): it doesn't depend on file times, which unpacking
doesn't keep, and the interpreter uses it without reading the source again. The sources stay, so
tracebacks, ``inspect`` and ``linecache`` behave as before. Output is deterministic (the inputs' order, their
times, ``PYTHONHASHSEED=0``). Archives stay deflated: stored ones (inflated by the browser's gzip instead of
in the worker) measured slower, and would triple the runtime's size on the server.
"""

import importlib
import importlib.util
import io
import os
import py_compile
import sys
import tempfile
import zipfile

SITE_PACKAGES = "/lib/python3.14/site-packages"
STDLIB_ZIP = next(path for path in sys.path if path.endswith(".zip"))

# What the stdlib probe imports: Pyodide's start and package installs come first anyway, then the supported
# packages (C7) with the subpackages simulations use, and the standard library modules simulations import.
PROBE_IMPORTS = (  # noqa: SIM905 (a list of words reads better here)
    "numpy numpy.random numpy.linalg numpy.fft numpy.polynomial "
    "scipy scipy.integrate scipy.spatial scipy.stats scipy.optimize scipy.sparse scipy.sparse.csgraph "
    "scipy.sparse.linalg scipy.signal scipy.linalg scipy.interpolate scipy.ndimage scipy.special scipy.fft "
    "scipy.cluster pandas networkx simpy mesa "
    "abc array ast base64 bisect cmath collections contextlib copy csv dataclasses datetime decimal enum "
    "fractions functools gzip hashlib heapq inspect io itertools json logging math numbers operator pprint "
    "queue random re statistics string struct tempfile textwrap time traceback types typing uuid warnings "
    "weakref zlib"
).split()

# A small simulation that touches what chaox uses in a browser run: params, every channel kind, logs, a
# summary, the recorder and its export (bridge.py).
PROBE_SIMULATION = """
import numpy as np
import chaox as cx

params = cx.params(n=cx.integer(20, min=1, max=100), rate=cx.number(0.5), mode=cx.choice("a", ["a", "b"]))
cx.settings(steps=3, dt=0.1)

def setup(sim):
    sim.pos = sim.rng.uniform(0, 1, (sim.params.n, 2))

def step(sim, dt):
    sim.pos = (sim.pos + sim.rng.normal(0, 0.01, sim.pos.shape)) % 1.0
    cx.points("p", sim.pos, bounds=(0, 0, 1, 1))
    cx.grid("g", np.zeros((4, 4)))
    cx.network("n", edges=np.array([[0, 1]]), nodes=2, pos=sim.pos[:2])
    cx.metric("m", float(sim.pos.mean()))
    cx.value("v", 1.0)
    cx.log("step")

def summary(sim):
    return {"mean": float(sim.pos.mean())}
"""


def _info(name, like):
    info = zipfile.ZipInfo(name, date_time=like.date_time)
    info.external_attr = like.external_attr
    info.compress_type = zipfile.ZIP_DEFLATED
    info.compress_level = 9
    return info


def _bytecode(source, display_name):
    """The unchecked hash-based .pyc of ``source`` as `display_name` (its co_filename), or None if it doesn't
    compile (a Python 2 file or a template shipped as data)."""
    with tempfile.TemporaryDirectory() as tmp:
        path = os.path.join(tmp, "module.py")
        with open(path, "wb") as f:
            f.write(source)
        try:
            py_compile.compile(
                path,
                cfile=path + "c",
                dfile=display_name,
                doraise=True,
                invalidation_mode=py_compile.PycInvalidationMode.UNCHECKED_HASH,
            )
        except (py_compile.PyCompileError, SyntaxError, ValueError):
            return None
        with open(path + "c", "rb") as f:
            return f.read()


def _wheel_module(name):
    """Whether a wheel entry is a module the interpreter imports from site-packages (not data, not tests)."""
    if not name.endswith(".py"):
        return False
    first = name.split("/", 1)[0]
    if first.endswith((".data", ".dist-info")):
        return False
    return "tests" not in name.split("/")[:-1]


def compile_wheel(data):
    """The wheel ``data`` (bytes) with bytecode for its modules, RECORD listing what was added."""
    source = zipfile.ZipFile(io.BytesIO(bytes(data)))
    out = io.BytesIO()
    added = []
    record = None
    with zipfile.ZipFile(out, "w") as wheel:
        for info in source.infolist():
            content = source.read(info)
            if info.filename.endswith(".dist-info/RECORD"):
                record = (info, content)
                continue
            wheel.writestr(_info(info.filename, info), content)
            if not _wheel_module(info.filename):
                continue
            pyc = _bytecode(content, f"{SITE_PACKAGES}/{info.filename}")
            if pyc is not None:
                cached = importlib.util.cache_from_source(info.filename)
                wheel.writestr(_info(cached, info), pyc)
                added.append(cached)
        if record is None:
            raise ValueError("the wheel has no RECORD")
        info, content = record
        text = content.decode("utf-8")
        if text and not text.endswith("\n"):
            text += "\n"
        wheel.writestr(_info(info.filename, info), text + "".join(f"{name},,\n" for name in added))
    return out.getvalue()


def stdlib_modules():
    """The standard library modules loaded so far from the stdlib zip, as its entries (``json/__init__.py``).
    Frozen modules (os, io, codecs and others built into the interpreter) have a ``__file__`` there too, but
    never load from it."""
    prefix = STDLIB_ZIP + "/"
    found = set()
    for module in list(sys.modules.values()):
        path = getattr(module, "__file__", None)
        if getattr(getattr(module, "__spec__", None), "origin", None) == "frozen":
            continue
        if isinstance(path, str) and path.startswith(prefix):
            entry = path[len(prefix) :]
            found.add(entry[:-1] if entry.endswith(".pyc") else entry)
    return sorted(found)


def probe_packages():
    """Imports the supported packages and the common standard library modules (PROBE_IMPORTS)."""
    for name in PROBE_IMPORTS:
        importlib.import_module(name)
    return stdlib_modules()


def probe_chaox(workdir):
    """Runs PROBE_SIMULATION through chaox as the worker does: a session, its recorder, an export."""
    import chaox as cx

    session = cx.Session(PROBE_SIMULATION, seed=1, filename="sim.py")
    recorder = cx.Recorder(session)
    recorder.add(session.setup())
    while not session.done and session.steps_completed < session.steps:
        recorder.add(session.step())
    recorder.snapshot(os.path.join(workdir, "snapshot"))
    cx.run(PROBE_SIMULATION, seed=1, steps=2, directory=os.path.join(workdir, "run"))
    return stdlib_modules()


def compile_stdlib(data, modules):
    """The stdlib zip ``data`` (bytes) with ``<module>.pyc`` after each source in ``modules``."""
    wanted = set(modules)
    source = zipfile.ZipFile(io.BytesIO(bytes(data)))
    names = set(source.namelist())
    missing = sorted(wanted - names)
    if missing:
        raise ValueError(f"not in the standard library zip: {', '.join(missing[:10])}")
    out = io.BytesIO()
    with zipfile.ZipFile(out, "w") as stdlib:
        for info in source.infolist():
            content = source.read(info)
            stdlib.writestr(_info(info.filename, info), content)
            if info.filename in wanted:
                pyc = _bytecode(content, f"{STDLIB_ZIP}/{info.filename}")
                if pyc is None:
                    raise ValueError(f"{info.filename} does not compile")
                stdlib.writestr(_info(info.filename + "c", info), pyc)
    return out.getvalue()
