"""Chaox: simulations in plain Python.

A simulation is one file: declare parameters and settings at the top, define ``setup(sim)`` and
``step(sim, dt)``, and show what happens through channels::

    import chaox as cx

    params = cx.params(n=cx.integer(300, min=10, max=5000))
    cx.settings(steps=600, dt=0.1)

    def setup(sim):
        sim.pos = sim.rng.uniform(0, 100, (sim.params.n, 2))

    def step(sim, dt):
        sim.pos = (sim.pos + sim.rng.normal(0, 1, sim.pos.shape) * dt) % 100
        cx.points("walkers", sim.pos, bounds=(0, 0, 100, 100))
        cx.metric("mean x", sim.pos[:, 0].mean())

Run it with ``chaox run sim.py`` or ``cx.run(source)``; ``chaox guide`` prints the full guide. A simulation reads
its data files with ``cx.data(name)``. Agents driven by a language model call ``cx.llm()`` or ``cx.llm_batch()``
(server runs, or a model configured on this machine).
"""

from ._bars import bars, histogram
from ._channels import PALETTES, ChannelError, LimitError, Limits, grid, log, metric, network, points, value
from ._check import check
from ._data import data, data_files
from ._declare import Params, params, settings
from ._inspect import SUPPORTED_PACKAGES, Problem, SourceInfo, inspect_source
from ._llm import LLMError, LLMRequest, llm, llm_batch
from ._measured import measured
from ._params import ParamError, ParamSpec, ParamValues, boolean, choice, integer, number
from ._recording import Recording, decode_chunk, encode_chunk, read_run
from ._runner import Recorder, RunResult, run
from ._session import Frame, Session, Sim, SimulationError
from ._shapes import shapes
from ._version import __version__

# Tracebacks show these as chaox.ChannelError rather than chaox._channels.ChannelError.
for _cls in (ChannelError, LLMError, LimitError, ParamError, SimulationError):
    _cls.__module__ = __name__
del _cls

__all__ = [
    "PALETTES",
    "SUPPORTED_PACKAGES",
    "ChannelError",
    "Frame",
    "LLMError",
    "LLMRequest",
    "LimitError",
    "Limits",
    "ParamError",
    "ParamSpec",
    "ParamValues",
    "Params",
    "Problem",
    "Recorder",
    "Recording",
    "RunResult",
    "Session",
    "Sim",
    "SimulationError",
    "SourceInfo",
    "__version__",
    "bars",
    "boolean",
    "check",
    "choice",
    "data",
    "data_files",
    "decode_chunk",
    "encode_chunk",
    "grid",
    "guide",
    "histogram",
    "inspect_source",
    "integer",
    "llm",
    "llm_batch",
    "log",
    "measured",
    "metric",
    "network",
    "number",
    "params",
    "points",
    "read_run",
    "run",
    "settings",
    "shapes",
    "value",
]


def guide() -> str:
    """The API guide (the same text as ``chaox guide``): one page on writing Chaox simulations."""
    from importlib.resources import files

    return files(__name__).joinpath("guide.md").read_text(encoding="utf-8")
