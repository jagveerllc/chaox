"""Session: load a simulation, run it step by step, and collect what each step emits.

A host (the CLI and cx.run, the browser worker, the server's run pods) drives a Session::

    s = cx.Session(source, params={"n": 500}, seed=1)
    frame = s.setup()
    while not s.done and s.steps_completed < s.steps:
        frame = s.step()
    s.summary()
"""

from __future__ import annotations

import ast
import contextlib
import hashlib
import io
import json
import linecache
import math
import operator
import os
import random
import re
import secrets
import sys
import traceback
import types
import warnings
from collections.abc import Callable, Iterator, Mapping, Sequence
from pathlib import Path
from typing import Any

import numpy as np

from . import _context
from ._bars import Bins
from ._changes import MAX_CHANGES, check_change, check_changes
from ._channels import SPATIAL, ChannelError, LimitError, Limits, clean_text, to_json_value
from ._data import DataDir
from ._declare import DEFAULT_SETTINGS, MAX_STEPS, Params
from ._inspect import SUPPORTED_PACKAGES, inspect_tree, packages_hint, too_deep
from ._llm import LLMState
from ._measured import Measured, error_name
from ._params import ParamError, ParamSpec, ParamValues, resolve_values

__all__ = ["MODULE_NAME", "Frame", "Session", "Sim", "SimulationError", "host_state", "resolve_seed"]

# The simulation file runs as a module of this name (so `if __name__ == "__main__":` blocks don't run).
MODULE_NAME = "__sim__"
PHASES = ("load", "params", "setup", "step", "done", "summary", "limit")
MAX_MESSAGE_CHARS = 2_000
# The most a summary may hold, as JSON text: what a run on the server keeps (C2).
MAX_SUMMARY_CHARS = 64 * 1024
MAX_TRACEBACK_CHARS = 10_000

# The interpreter state each simulation starts from: a simulation that changes numpy's error handling or the
# warning filters doesn't pass that on to the next one loaded in the same interpreter. (Names it replaces in
# the chaox module stay in its own copy of the module; see Session._load.)
_NUMPY_ERRORS = np.geterr()
_WARNING_FILTERS = list(warnings.filters)


def reset_interpreter_state() -> None:
    """Put numpy's error handling and the warning filters back to how they were when chaox was imported."""
    np.seterr(**_NUMPY_ERRORS)
    warnings.resetwarnings()
    warnings.filters.extend(_WARNING_FILTERS)


@contextlib.contextmanager
def host_state() -> Iterator[None]:
    """Give the host back what loading and running a simulation changes in the interpreter: the global random
    generators (seeded per run), numpy's error handling, the warning filters and sys.modules["__sim__"]."""
    saved_random, saved_numpy = random.getstate(), np.random.get_state()
    saved_errors, saved_filters = np.geterr(), list(warnings.filters)
    saved_module = sys.modules.get(MODULE_NAME)
    try:
        yield
    finally:
        random.setstate(saved_random)
        np.random.set_state(saved_numpy)
        np.seterr(**saved_errors)
        warnings.resetwarnings()
        warnings.filters.extend(saved_filters)
        if saved_module is None:
            sys.modules.pop(MODULE_NAME, None)
        else:
            sys.modules[MODULE_NAME] = saved_module


def _is_unsupported(module: str | None) -> bool:
    root = (module or "").split(".")[0]
    return bool(root) and root not in SUPPORTED_PACKAGES and root not in sys.stdlib_module_names


class SimulationError(Exception):
    """The simulation failed: its code raised, or it broke a rule or a limit.

    ``to_json()`` gives the error as checks, recordings and the browser report it. ``line``, ``source_line``
    and ``traceback`` refer to the simulation's own file only; ``step`` is the number of completed steps when
    it happened (None outside step() and done()). ``logs`` holds what the failing call logged before it failed.
    ``data_file`` is set (and in the JSON) when the error is cx.data's FileNotFoundError: the name of a data file
    the simulation reads but doesn't have.
    """

    def __init__(
        self,
        phase: str,
        message: str,
        *,
        line: int | None = None,
        step: int | None = None,
        source_line: str | None = None,
        traceback: str | None = None,
        logs: list[dict[str, Any]] | None = None,
        data_file: str | None = None,
    ):
        super().__init__(message)
        self.phase = phase
        self.message = message
        self.line = line
        self.step = step
        self.source_line = source_line
        self.traceback = traceback
        self.logs = logs or []
        self.data_file = data_file

    def to_json(self) -> dict[str, Any]:
        out = {
            "phase": self.phase,
            "message": self.message,
            "line": self.line,
            "step": self.step,
            "source_line": self.source_line,
            "traceback": self.traceback,
        }
        if self.data_file is not None:
            out["data_file"] = self.data_file
        return out

    def describe(self) -> str:
        """A few lines for people: where it failed, the source line and the traceback."""
        where = f" at line {self.line}" if self.line else ""
        when = f" (after {self.step} steps)" if self.step is not None else ""
        out = f"{self.phase} failed{where}{when}: {self.message}"
        if self.traceback:
            out += "\n" + self.traceback.rstrip("\n")
        elif self.source_line:
            out += f"\n    {self.source_line}"
        return out


def _reserved(slot: str, name: str, doc: str) -> property:
    def refuse(self: Sim, value: Any) -> None:
        raise AttributeError(
            f"sim.{name} is set by Chaox and is read-only; keep your own values under another name, e.g. sim.my_{name}"
        )

    return property(operator.attrgetter(slot), refuse, None, doc)


class Sim:
    """The simulation's state: set anything in setup() (``sim.pos = ...``) and use it in step().

    Chaox maintains a few read-only attributes: ``params``, ``rng``, ``seed``, ``t``, ``dt``, ``step`` and
    ``steps``.
    """

    __slots__ = ("__dict__", "_cx_dt", "_cx_params", "_cx_rng", "_cx_seed", "_cx_step", "_cx_steps", "_cx_t")

    params = _reserved("_cx_params", "params", "This run's parameter values: sim.params.n or sim.params['n'].")
    rng = _reserved("_cx_rng", "rng", "numpy.random.Generator(PCG64(seed)): use it for all randomness.")
    seed = _reserved("_cx_seed", "seed", "The run's seed.")
    t = _reserved("_cx_t", "t", "Time at the start of the current step (0.0 in setup).")
    dt = _reserved("_cx_dt", "dt", "The current step's dt.")
    step = _reserved("_cx_step", "step", "Completed steps so far (0 in setup and in the first step).")
    steps = _reserved("_cx_steps", "steps", "Planned steps, or None in an open-ended run.")

    def __getattr__(self, name: str) -> Any:
        if name.startswith("__"):
            raise AttributeError(name)
        raise AttributeError(f"sim has no attribute {name!r}; set it first, e.g. in setup(): sim.{name} = ...")

    def __repr__(self) -> str:
        own = ", ".join(sorted(self.__dict__)) or "nothing yet"
        return f"<sim t={self._cx_t} step={self._cx_step}: {own}>"


def _same(payload: dict[str, Any], old: dict[str, Any]) -> bool:
    """Whether two payloads of a channel are equal, their equal arrays being the same objects."""
    return payload.keys() == old.keys() and all(
        item is old[key]
        or (not isinstance(item, np.ndarray) and not isinstance(old[key], np.ndarray) and item == old[key])
        for key, item in payload.items()
    )


class Frame:
    """What one step emitted: channel payloads (numpy arrays inside), metric values and log entries.

    ``step`` and ``t`` are the state after the step: the setup frame is step 0 at t 0, and the frame of the
    first step is step 1 at t dt. ``channels`` holds only the channels emitted in this step (or, in a
    recording, since the previous recorded frame). ``changed`` has the new values of the live parameters that changed
    right before this step (not in a recording, whose run.json lists the changes).
    """

    __slots__ = ("changed", "channels", "logs", "metrics", "step", "t")

    def __init__(
        self,
        step: int,
        t: float,
        channels: dict[str, dict[str, Any]],
        metrics: list[tuple[str, float | None]] | None = None,
        logs: list[dict[str, Any]] | None = None,
        changed: dict[str, Any] | None = None,
    ):
        self.step = step
        self.t = t
        self.channels = channels
        self.metrics = metrics if metrics is not None else []
        self.logs = logs if logs is not None else []
        self.changed = changed if changed is not None else {}

    def encode(self, *, metrics_and_logs: bool = True) -> tuple[dict[str, Any], list[bytes]]:
        """The frame as C3 JSON with its arrays pulled out into little-endian buffers."""
        buffers: list[bytes] = []
        return self._encode_into(buffers, {}, metrics_and_logs), buffers

    def _encode_into(self, buffers: list[bytes], stored: dict[int, int], metrics_and_logs: bool) -> dict[str, Any]:
        """``stored`` has the buffer of each array encoded before, by its id: frames share those that didn't change."""
        channels: dict[str, Any] = {}
        for name, payload in self.channels.items():
            out: dict[str, Any] = {}
            for key, item in payload.items():
                if isinstance(item, np.ndarray):
                    dtype = "i32" if item.dtype.kind in "iu" else "f32"
                    data = item.astype("<i4" if dtype == "i32" else "<f4", copy=False)
                    if id(item) not in stored:
                        stored[id(item)] = len(buffers)
                        buffers.append(data.tobytes())
                    out[key] = {"$buf": stored[id(item)], "dtype": dtype, "shape": list(item.shape)}
                else:
                    out[key] = item
            channels[name] = out
        header: dict[str, Any] = {"step": self.step, "t": self.t, "channels": channels}
        if metrics_and_logs:
            header["metrics"] = [[name, v] for name, v in self.metrics]
            header["logs"] = list(self.logs)
            if self.changed:
                header["changed"] = dict(self.changed)
        return header

    @classmethod
    def decode(cls, header: Mapping[str, Any], buffers: list[Any]) -> Frame:
        """A Frame from C3 JSON and its buffers (bytes or memoryviews), with numpy arrays for ``$buf`` items."""
        channels: dict[str, dict[str, Any]] = {}
        for name, payload in header.get("channels", {}).items():
            out: dict[str, Any] = {}
            for key, item in payload.items():
                if (
                    isinstance(item, dict)
                    and "$buf" in item
                    and not (payload.get("kind") == "value" and key == "value")
                ):
                    dtype = {"f32": "<f4", "i32": "<i4"}[item["dtype"]]
                    out[key] = np.frombuffer(buffers[item["$buf"]], dtype=dtype).reshape(item["shape"])
                else:
                    out[key] = item
            channels[name] = out
        metrics = [(m[0], m[1]) for m in header.get("metrics", [])]
        logs = list(header.get("logs", []))
        return cls(header["step"], header["t"], channels, metrics, logs, dict(header.get("changed", {})))

    def __repr__(self) -> str:
        return f"Frame(step={self.step}, t={self.t}, channels={list(self.channels)}, metrics={len(self.metrics)})"


class _Capture(io.TextIOBase):
    """A text stream that turns what's written to it into log entries, one per line."""

    encoding = "utf-8"
    errors = "replace"

    def __init__(self, session: Session, level: str):
        self._session = session
        self._level = level
        self._buffer = ""

    def write(self, text: str) -> int:
        if not isinstance(text, str):
            raise TypeError(f"write() argument must be str, not {type(text).__name__}")
        self._buffer += text
        if "\n" in self._buffer:
            *lines, self._buffer = self._buffer.split("\n")
            for line in lines:
                self._session._log(self._level, line)
        elif len(self._buffer) > 100_000:
            self.flush()
        return len(text)

    def flush(self) -> None:
        if self._buffer:
            text, self._buffer = self._buffer, ""
            self._session._log(self._level, text)

    def writable(self) -> bool:
        return True


def resolve_seed(seed: Any) -> int:
    """The run's seed: the given one (0..2**32-1), or a random one when None."""
    if seed is None:
        return secrets.randbits(32)
    if isinstance(seed, bool) or not isinstance(seed, (int, np.integer)) or not 0 <= seed < 2**32:
        raise ValueError(f"seed must be a whole number from 0 to {2**32 - 1}, got {seed!r}")
    return int(seed)


def _check_steps(steps: Any, what: str = "steps") -> int:
    if isinstance(steps, bool) or not isinstance(steps, (int, np.integer)) or not 1 <= steps <= MAX_STEPS:
        raise ValueError(f"{what} must be a whole number from 1 to {MAX_STEPS}, got {steps!r}")
    return int(steps)


def _check_dt(dt: Any) -> float:
    if isinstance(dt, bool) or not isinstance(dt, (int, float, np.integer, np.floating)):
        raise ValueError(f"dt must be a positive number, got {dt!r}")
    dt = float(dt)
    if not (math.isfinite(dt) and dt > 0):
        raise ValueError(f"dt must be a positive number, got {dt!r}")
    return dt


def _advance(t: float, dt: float) -> float:
    """t + dt, rounded to 15 significant digits so that 0.1 + 0.2 is 0.3: tidy times in charts and CSVs."""
    return float(f"{t + dt:.15g}")


def _positional_arity(func: Any) -> tuple[int, int] | None:
    """(required, maximum) positional arguments of a plain function; None when it can't tell."""
    code = getattr(func, "__code__", None)
    if code is None or not isinstance(func, types.FunctionType):
        return None
    if code.co_flags & 0x04:  # *args
        return (code.co_argcount - len(func.__defaults__ or ()), 1_000)
    return (code.co_argcount - len(func.__defaults__ or ()), code.co_argcount)


class Session:
    """One simulation run, driven step by step by a host.

    Loading runs the file's top level (raising SimulationError on errors); ``setup()`` and ``step()`` return
    Frames. ``steps``, ``dt`` and ``limits`` default to the file's cx.settings() and the standard Limits.
    Set ``session.steps = None`` for an open-ended run (``sim.steps`` is then None). ``data_dir`` is the
    directory of the simulation's data files (cx.data), or None for none; it must exist. ``llm`` is the provider
    cx.llm() calls (a server's bridge, a replay); by default the environment's (``CHAOX_LLM_PROVIDER``),
    found on the first call. ``llm_calls`` holds the calls so far (llm.jsonl entries).

    ``changes`` plans changes of live parameters, ``[{"step": 120, "params": {"density": 0.6}}]``: from step 120 on
    ``sim.params.density`` is 0.6. ``change()`` makes one while the run goes on. ``session.changes`` lists what changed
    so far, in the same form: the same seed and changes give the same run.
    """

    def __init__(
        self,
        source: str,
        *,
        params: Mapping[str, Any] | None = None,
        seed: int | None = None,
        steps: int | None = None,
        dt: float | None = None,
        filename: str = "sim.py",
        limits: Limits | Mapping[str, Any] | None = None,
        llm: Any = None,
        data_dir: str | os.PathLike[str] | DataDir | None = None,
        changes: Sequence[Mapping[str, Any]] | None = None,
    ):
        if not isinstance(source, str):
            raise TypeError(f"source must be text (str), got {type(source).__name__}")
        if not isinstance(filename, str) or not filename:
            raise TypeError("filename must be non-empty text")
        self.source = source
        self.filename = filename
        self.code_sha256 = hashlib.sha256(source.encode("utf-8", "surrogatepass")).hexdigest()
        self.limits = Limits.of(limits)
        self.seed = resolve_seed(seed)
        if steps is not None:
            steps = _check_steps(steps)
        if dt is not None:
            dt = _check_dt(dt)
        self._data = DataDir.of(data_dir)
        # Only what Python itself ends a line at: str.splitlines() also splits at form feeds, U+2028 and others.
        self._lines = re.split(r"\r\n|\r|\n", source)

        # Channels: kind per name, the index (order + items), and what the current step has emitted so far.
        self._kinds: dict[str, str] = {}
        # The bounds of each picture, for the channels layered on it.
        self._worlds: dict[str, list[float] | None] = {}
        # The GeoJSON that each cx.shapes() channel drew last, and its outlines.
        self._outlines: dict[str, tuple[Any, Any]] = {}
        self._order: list[str] = []
        self._items: dict[str, dict[str, Any]] = {}
        self._frame_channels: dict[str, dict[str, Any]] = {}
        # Each channel's newest payload, to see which of its arrays haven't changed.
        self._newest: dict[str, dict[str, Any]] = {}
        self._frame_metrics: dict[str, float | None] = {}
        self._frame_logs: list[dict[str, Any]] = []
        self._last_metrics: dict[str, float | None] = {}
        self._measured: dict[str, Measured] = {}
        self._bins: dict[str, Bins] = {}  # of the histograms without range=
        self._metric_rows = 0
        self._log_count = 0
        self.logs_truncated = False
        self._log_step: int = 0
        self._log_t: float = 0.0
        self._declared_params: dict[str, ParamSpec] | None = None
        self._declared_settings: dict[str, Any] | None = None
        self._setup_called = False
        self._in_summary = False
        self._failed: SimulationError | None = None
        self._done = False
        self._stdout = _Capture(self, "info")
        self._stderr = _Capture(self, "warn")
        self._chaox_view: types.ModuleType | None = None
        self._llm = LLMState(llm)

        self.params: ParamValues = ParamValues({})
        self.param_specs: dict[str, ParamSpec] = {}
        self.changes: list[dict[str, Any]] = []
        # By step: the changes given at the start, and those that change() made for the next step.
        self._planned: dict[int, dict[str, Any]] = {}
        self.settings: dict[str, Any] = dict(DEFAULT_SETTINGS)
        self._static_settings: dict[str, Any] = {}
        self._steps: int | None = steps if steps is not None else self.settings["steps"]
        self.dt: float = dt if dt is not None else self.settings["dt"]
        self.record_every: int | None = None
        self.sim = Sim()
        try:
            self._load(params, steps, dt, changes)
        except SimulationError as exc:
            exc.logs = self._frame_logs
            self._frame_logs = []
            self._failed = exc
            raise

    # -- loading -----------------------------------------------------------------------------------------------

    def _load(
        self,
        given: Mapping[str, Any] | None,
        steps: int | None,
        dt: float | None,
        changes: Sequence[Mapping[str, Any]] | None,
    ) -> None:
        try:
            tree = ast.parse(self.source, self.filename)
        except (SyntaxError, ValueError) as exc:
            raise self._error("load", exc) from None
        except (MemoryError, RecursionError) as exc:
            raise SimulationError("load", too_deep(exc)) from None
        info = inspect_tree(tree)
        errors = [p for p in info.problems if p.severity == "error"]
        if errors:
            first = errors[0]
            more = f" (and {len(errors) - 1} more problem(s))" if len(errors) > 1 else ""
            raise SimulationError(
                "load", first.message + more, line=first.line, source_line=self._source_line(first.line)
            )
        self.param_specs = info.params
        try:
            self.params = ParamValues(resolve_values(info.params, given))
            self._planned = check_changes(info.params, changes)
        except ParamError as exc:
            raise SimulationError("params", str(exc)) from None
        self._static_settings = info.settings
        self.settings = {**DEFAULT_SETTINGS, **info.settings}
        self.steps = steps if steps is not None else self.settings["steps"]
        self.dt = dt if dt is not None else self.settings["dt"]
        self.record_every = self.settings.get("record_every")

        sim = self.sim
        sim._cx_params = self.params
        sim._cx_rng = np.random.Generator(np.random.PCG64(self.seed))
        sim._cx_seed = self.seed
        sim._cx_t = 0.0
        sim._cx_dt = self.dt
        sim._cx_step = 0
        sim._cx_steps = self.steps

        try:  # some errors only show up here, e.g. `return` outside a function
            code = compile(tree, self.filename, "exec", dont_inherit=True)
        except (SyntaxError, ValueError) as exc:
            raise self._error("load", exc) from None
        except (MemoryError, RecursionError) as exc:
            raise SimulationError("load", too_deep(exc)) from None
        module = types.ModuleType(MODULE_NAME)
        module.__file__ = self.filename
        self.namespace = module.__dict__
        self._register_source()
        reset_interpreter_state()
        # Code that uses the global generators gets the same numbers on every run with this seed.
        random.seed(self.seed)
        np.random.seed(self.seed)
        sys.modules[MODULE_NAME] = module
        # The simulation gets its own copy of the chaox module, whether it imports chaox at the top of the file
        # or inside a function (_call installs it around every call), so `cx.metric = ...` in one simulation
        # changes neither the next one nor the host; the copy does see the host's own changes, such as a spy.
        package = sys.modules.get("chaox")
        if package is not None:
            self._chaox_view = types.ModuleType(package.__name__, package.__doc__)
            self._chaox_view.__dict__.update(package.__dict__)
        self._call("load", exec, code, self.namespace)

        functions = {}
        for name in ("setup", "step", "done", "summary"):
            func = self.namespace.get(name)
            if func is None:
                continue
            if not callable(func):
                raise SimulationError("load", f"{name} must be a function, got {type(func).__name__}")
            functions[name] = func
        for required in ("setup", "step"):
            if required not in functions:
                raise SimulationError("load", f"define {required}() at the top level of the file")
        self._setup_fn = self._checked(functions["setup"], "setup", "def setup(sim):")
        step_fn = functions["step"]
        arity = _positional_arity(step_fn)
        if arity is not None and arity[0] <= 1 <= arity[1] and arity[1] < 2:
            self._step_takes_dt = False  # def step(sim): read sim.dt instead
        else:
            self._checked(step_fn, "step", "def step(sim, dt):", 2)
            self._step_takes_dt = True
        self._step_fn = step_fn
        self._done_fn = self._checked(functions["done"], "done", "def done(sim):") if "done" in functions else None
        self._summary_fn = (
            self._checked(functions["summary"], "summary", "def summary(sim):") if "summary" in functions else None
        )

    def _checked(self, func: Callable[..., Any], name: str, example: str, count: int = 1) -> Callable[..., Any]:
        arity = _positional_arity(func)
        if arity is not None and not arity[0] <= count <= arity[1]:
            code = func.__code__
            line = code.co_firstlineno if code.co_filename == self.filename else None
            raise SimulationError(
                "load",
                f"{name}() must take {count} argument{'s' if count > 1 else ''}: {example}",
                line=line,
                source_line=self._source_line(line),
            )
        return func

    def _declare_params(self, specs: dict[str, ParamSpec]) -> Params:
        """cx.params(...) while the file loads: the values come from the static read (they must match it)."""
        if self._declared_params is not None or specs != self.param_specs:
            raise ParamError(
                "call cx.params(...) once, at the top level of the file, with literal values "
                "(e.g. params = cx.params(n=cx.integer(100, min=1)))"
            )
        self._declared_params = specs
        return Params(specs, self.params)

    def _declare_settings(self, values: dict[str, Any]) -> None:
        if self._declared_settings is not None or values != self._static_settings:
            raise ParamError("call cx.settings(...) once, at the top level of the file, with literal values")
        self._declared_settings = values

    # -- running -----------------------------------------------------------------------------------------------

    def _call(self, phase: str, func: Callable[..., Any], *args: Any) -> Any:
        """Run user code: this session is current, print() and warnings go to the log, errors become
        SimulationErrors."""
        loading = phase == "load"
        previous = _context._loading if loading else _context._running
        out, err, show = sys.stdout, sys.stderr, warnings.showwarning
        if loading:
            _context._loading = self
        else:
            _context._running = self
        sys.stdout, sys.stderr, warnings.showwarning = self._stdout, self._stderr, self._show_warning
        modules, view = sys.modules, self._chaox_view
        package = modules.get("chaox")
        if view is not None:
            modules["chaox"] = view
        try:
            return func(*args)
        except (Exception, SystemExit) as exc:
            raise self._error(phase, exc) from exc
        finally:
            if view is not None:
                modules["chaox"] = package
            sys.stdout, sys.stderr, warnings.showwarning = out, err, show
            if loading:
                _context._loading = previous
            else:
                _context._running = previous
            self._stdout.flush()
            self._stderr.flush()

    def _show_warning(self, message: Any, category: type, filename: str, lineno: int, *args: Any) -> None:
        where = f" (line {lineno})" if filename == self.filename else ""
        self._log("warn", f"{category.__name__}: {message}{where}")

    def _ensure_usable(self) -> None:
        if self._failed is not None:
            raise self._failed

    def setup(self) -> Frame:
        """Run setup(sim) and return the first frame (step 0, t 0)."""
        self._ensure_usable()
        if self._setup_called:
            raise RuntimeError("setup() has already run for this session")
        self._setup_called = True
        self._log_step, self._log_t = 0, 0.0
        try:
            self._call("setup", self._setup_fn, self.sim)
        except SimulationError as exc:
            self._fail(exc)
        return self._take_frame(0, 0.0)

    def change(self, values: Mapping[str, Any]) -> None:
        """Change live parameters from the next step on. Raises ParamError for a value that the parameter doesn't take,
        a parameter that isn't live, and past ``MAX_CHANGES`` steps with changes; nothing changes then."""
        checked = check_change(self.param_specs, values)
        step = self.sim._cx_step + 1
        if step not in self._planned and len(self.changes) >= MAX_CHANGES:
            raise ParamError(f"this run has changed at {MAX_CHANGES} steps, which is the most it can keep")
        self._planned[step] = {**self._planned.get(step, {}), **checked}

    def _apply_changes(self, step: int) -> dict[str, Any]:
        """Make the changes for this step, and return those that gave a parameter another value."""
        planned = self._planned.pop(step, {})
        changed = {name: value for name, value in planned.items() if value != self.params[name]}
        if changed:
            self.params._change(changed)
            self.changes.append({"step": step, "params": changed})
        return changed

    def step(self, dt: float | None = None) -> Frame:
        """Run one step(sim, dt) (and done(sim)) and return its frame."""
        if self._failed is not None:
            raise self._failed
        if not self._setup_called:
            raise RuntimeError("call setup() before step()")
        sim = self.sim
        dt = self.dt if dt is None else _check_dt(dt)
        sim._cx_dt = dt
        step = sim._cx_step + 1
        t = _advance(sim._cx_t, dt)
        if not math.isfinite(t):
            self._fail(
                SimulationError(
                    "step",
                    f"the time t + dt is too large to represent (t = {sim._cx_t:g}, dt = {dt:g}); use a smaller dt",
                    step=sim._cx_step,
                )
            )
        self._log_step, self._log_t = step, t
        changed = self._apply_changes(step)
        try:
            if self._step_takes_dt:
                self._call("step", self._step_fn, sim, dt)
            else:
                self._call("step", self._step_fn, sim)
            sim._cx_step, sim._cx_t = step, t
            if self._done_fn is not None:
                self._done = self._truth(self._call("done", self._done_fn, sim))
        except SimulationError as exc:
            self._fail(exc)
        return self._take_frame(step, t, changed)

    def _truth(self, value: Any) -> bool:
        try:
            return bool(value)
        except Exception as exc:  # e.g. a numpy array of several values
            line = getattr(getattr(self._done_fn, "__code__", None), "co_firstlineno", None)
            raise SimulationError(
                "done",
                f"done() must return True or False, got {type(value).__name__} ({type(exc).__name__}: {exc})",
                line=line,
                step=self.sim._cx_step,
                source_line=self._source_line(line),
            ) from None

    def _fail(self, exc: SimulationError) -> None:
        exc.logs = self._frame_logs
        self._frame_logs, self._frame_channels, self._frame_metrics = [], {}, {}
        self._failed = exc
        raise exc

    def _take_frame(self, step: int, t: float, changed: dict[str, Any] | None = None) -> Frame:
        for name, measured in self._measured.items():
            value = self._frame_metrics.get(name)
            if value is not None:
                measured.observe(t, value)
        frame = Frame(step, t, self._frame_channels, list(self._frame_metrics.items()), self._frame_logs, changed)
        self._frame_channels, self._frame_metrics, self._frame_logs = {}, {}, []
        return frame

    @property
    def done(self) -> bool:
        """True once done(sim) returned something truthy."""
        return self._done

    @property
    def failed(self) -> SimulationError | None:
        """The error that stopped this session, if any."""
        return self._failed

    @property
    def t(self) -> float:
        return self.sim._cx_t

    @property
    def steps_completed(self) -> int:
        return self.sim._cx_step

    @property
    def steps(self) -> int | None:
        return self._steps

    @steps.setter
    def steps(self, value: int | None) -> None:
        self._steps = None if value is None else _check_steps(value)
        self.sim._cx_steps = self._steps

    @property
    def data_dir(self) -> Path | None:
        """The data files' directory (absolute), or None when the run has none."""
        return self._data.root

    def data_manifest(self) -> list[dict[str, Any]]:
        """``[{"name", "size", "sha256"}]`` of the data files, as run.json's ``data`` lists them (hashed once)."""
        return self._data.manifest()

    @property
    def llm_calls(self) -> list[dict[str, Any]]:
        """The cx.llm() calls so far, as llm.jsonl entries (C18)."""
        return self._llm.entries

    def drain_logs(self) -> list[dict[str, Any]]:
        """Log entries not yet in a frame, such as what summary() printed; they're returned once."""
        logs, self._frame_logs = self._frame_logs, []
        return logs

    def summary(self) -> dict[str, Any]:
        """summary(sim) as JSON-able values, or {metric name: last value} when the file doesn't define it, and
        ``"<metric> error"`` for each metric with measured values.

        A summary past MAX_SUMMARY_CHARS is left out, with a warning in the log: the run itself is fine. What
        summary() logs is kept for drain_logs() (and on the SimulationError if it fails).
        """
        if self._failed is not None:
            raise self._failed
        if not self._setup_called:
            raise RuntimeError("call setup() before summary()")
        self._in_summary = True
        try:
            result = dict(self._last_metrics) if self._summary_fn is None else self._summary()
            chars = len(json.dumps(result, separators=(",", ":")))
            if chars > MAX_SUMMARY_CHARS:
                self._log(
                    "warn",
                    f"the summary is too large to keep ({chars:,} characters of JSON; the most is "
                    f"{MAX_SUMMARY_CHARS:,}): return totals and averages, and record series with cx.metric",
                )
                result = {}
            return {**result, **self._errors(result)}
        except SimulationError as exc:
            exc.logs = self.drain_logs()
            raise
        finally:
            self._in_summary = False

    def _summary(self) -> dict[str, Any]:
        assert self._summary_fn is not None
        result = self._call("summary", self._summary_fn, self.sim)
        line = self._summary_fn.__code__.co_firstlineno if hasattr(self._summary_fn, "__code__") else None
        if not isinstance(result, Mapping):
            raise SimulationError(
                "summary",
                f"summary() must return a dict such as {{'mean_speed': 1.9}}, got {type(result).__name__}",
                line=line,
                source_line=self._source_line(line),
            )
        try:
            return to_json_value(result, "summary()")
        except ValueError as exc:
            raise SimulationError("summary", str(exc), line=line, source_line=self._source_line(line)) from None

    def _errors(self, summary: Mapping[str, Any]) -> dict[str, float | None]:
        """How far each metric is from its measured values. A run that done() ended keeps its last values until its
        planned end."""
        over = self._done or (self.steps is not None and self.steps_completed >= self.steps)
        early = self._done and self.steps is not None and self.steps_completed < self.steps
        errors: dict[str, float | None] = {}
        for metric, measured in self._measured.items():
            name = error_name(metric)
            if name in summary:
                raise SimulationError(
                    "summary",
                    f"summary() returns {name!r}, which is the number cx.measured({metric!r}, ...) adds; "
                    "give yours another name",
                )
            errors[name], compared = measured.error(self.steps * self.dt if early else None)
            if self._kinds.get(metric) != "metric":
                self._log("warn", f"cx.measured({metric!r}, ...) compares nothing: the run has no metric {metric!r}")
            elif over and compared < len(measured.t):
                self._log(
                    "warn",
                    f"{name!r} compares {compared} of {len(measured.t)} measured values: the others are before the "
                    "metric's first value or after the run's end",
                )
        return errors

    @property
    def channels(self) -> dict[str, Any]:
        """The channel index: ``{"order": [names], "items": {name: {"kind": ...}}}`` (metrics add group, unit and
        their measured values)."""
        items = {name: dict(self._items[name]) for name in self._order}
        for name, measured in self._measured.items():
            if items.get(name, {}).get("kind") == "metric":
                items[name]["measured"] = measured.to_json()
        return {"order": list(self._order), "items": items}

    def info(self) -> dict[str, Any]:
        """Params (ParamJSON), effective settings, the seed and the channel index so far."""
        settings: dict[str, Any] = {"steps": self.steps, "dt": self.dt}
        if self.record_every is not None:
            settings["record_every"] = self.record_every
        return {
            "params": [spec.to_json(name) for name, spec in self.param_specs.items()],
            "settings": settings,
            "seed": self.seed,
            "channels": self.channels,
        }

    # -- what channels call ------------------------------------------------------------------------------------

    def _new_channel(self, name: str, kind: str, group: str | None = None, unit: str | None = None) -> None:
        existing = self._kinds.get(name)
        if existing is not None:
            raise ChannelError(
                f"channel {name!r} is a {existing} channel; a channel name keeps its kind for the whole run"
            )
        if len(self._kinds) >= self.limits.max_channels:
            raise LimitError(f"a run can have at most {self.limits.max_channels} channels; {name!r} would be one more")
        for metric in self._measured:
            if name == error_name(metric):
                raise ChannelError(
                    f"cx.measured({metric!r}, ...) adds {name!r} to the result; name this channel differently"
                )
        self._kinds[name] = kind
        self._order.append(name)
        self._items[name] = {"kind": "metric", "group": group, "unit": unit} if kind == "metric" else {"kind": kind}

    def _no_frame(self, call: str) -> None:
        raise ChannelError(
            f"{call}() can't be called from summary(): no frame follows it to show the result in; "
            "return the numbers from summary() instead (cx.log() and print() work)"
        )

    def _metric(self, name: str, value: float | None, group: str | None, unit: str | None) -> None:
        if self._in_summary:
            self._no_frame("cx.metric")
        if self._kinds.get(name) != "metric":
            self._new_channel(name, "metric", group, unit)
        elif group is not None or unit is not None:
            item = self._items[name]
            for key, given in (("group", group), ("unit", unit)):
                if given is not None and item[key] != given:
                    if item[key] is not None:
                        raise ChannelError(f"metric {name!r} already has {key} {item[key]!r}, not {given!r}")
                    item[key] = given
        frame_metrics = self._frame_metrics
        if name not in frame_metrics:
            self._metric_rows += 1
            if self._metric_rows > self.limits.max_metric_rows:
                raise LimitError(f"a run can record at most {self.limits.max_metric_rows} metric values")
        frame_metrics[name] = value
        self._last_metrics[name] = value

    def _measure(self, name: str, measured: Measured) -> None:
        if self._in_summary or self._log_step > 0:
            raise ChannelError("call cx.measured() in setup(), before the first step")
        if name in self._measured:
            raise ChannelError(f"cx.measured({name!r}, ...) was called twice; give all the values in one call")
        if self._kinds.get(name, "metric") != "metric":
            raise ChannelError(f"cx.measured() compares metrics, and channel {name!r} is a {self._kinds[name]} channel")
        if error_name(name) in self._kinds:
            raise ChannelError(
                f"cx.measured({name!r}, ...) adds {error_name(name)!r} to the result; name that channel differently"
            )
        total = len(measured.t) + sum(len(m.t) for m in self._measured.values())
        if total > self.limits.max_measured:
            raise LimitError(
                f"a run can have at most {self.limits.max_measured} measured values and this makes {total}; "
                "give fewer, such as one per day"
            )
        self._measured[name] = measured

    def _emit(self, name: str, kind: str, payload: dict[str, Any], call: str | None = None) -> None:
        if self._in_summary:
            self._no_frame(call.split("(")[0] if call else f"cx.{kind}")
        if self._kinds.get(name) != kind:
            self._new_channel(name, kind)
        if kind in SPATIAL:
            bounds = None if kind == "network" and "pos" not in payload else payload.get("bounds")
            if self._worlds.get(name) != bounds and any(item.get("layer_on") == name for item in self._items.values()):
                raise ChannelError(f"channel {name!r} must keep its explicit bounds and positions while layered")
            self._worlds[name] = bounds
        old, self._newest[name] = self._newest.get(name), payload
        if old is not None:
            # An array that hasn't changed stays the same object, and a recording stores it once for many frames.
            for key, item in payload.items():
                if isinstance(item, np.ndarray) and item is not old.get(key) and np.array_equal(item, old.get(key)):
                    payload[key] = old[key]
            if kind == "shapes" and _same(payload, old):
                # Often a map or walls that a simulation draws in every step: they are on screen already.
                self._newest[name] = old
                return
        self._frame_channels[name] = payload

    def _log(self, level: str, message: str) -> None:
        limits = self.limits
        if self._log_count >= limits.max_log_entries:
            if not self.logs_truncated:
                self.logs_truncated = True
                self._frame_logs.append(
                    {
                        "step": self._log_step,
                        "t": self._log_t,
                        "level": "warn",
                        "message": f"log limit reached ({limits.max_log_entries} entries); later entries are dropped",
                    }
                )
            return
        if len(message) > limits.max_log_chars:
            message = message[: max(limits.max_log_chars - 1, 0)] + "…"
        message = clean_text(message)
        self._frame_logs.append({"step": self._log_step, "t": self._log_t, "level": level, "message": message})
        self._log_count += 1

    # -- errors ------------------------------------------------------------------------------------------------

    def _register_source(self) -> None:
        # Tracebacks and warnings find the source lines through linecache.
        linecache.cache[self.filename] = (len(self.source), None, [line + "\n" for line in self._lines], self.filename)

    def _source_line(self, line: int | None) -> str | None:
        if line is None or not 1 <= line <= len(self._lines):
            return None
        return self._lines[line - 1].strip() or None

    def _error(self, phase: str, exc: BaseException) -> SimulationError:
        if isinstance(exc, SimulationError):
            return exc
        step = self.sim._cx_step if phase in ("step", "done") else None
        if isinstance(exc, LimitError):
            phase = "limit"
        self._register_source()
        frames = [f for f in traceback.extract_tb(exc.__traceback__) if f.filename == self.filename]
        line = frames[-1].lineno if frames else None
        detail = traceback.format_exception_only(type(exc), exc)
        if isinstance(exc, SyntaxError) and exc.filename == self.filename:
            line = exc.lineno  # the file itself doesn't parse (not code in it parsing something else)
        if isinstance(exc, SyntaxError):
            message = f"{type(exc).__name__}: {exc.msg}"  # SyntaxError, IndentationError or TabError
        elif isinstance(exc, ModuleNotFoundError) and _is_unsupported(exc.name):
            # Not Python's own text: in the browser it goes on about installing packages, which nobody can do there.
            message = f"ModuleNotFoundError: No module named '{exc.name}'. {packages_hint(exc.name.split('.')[0])}"
        elif isinstance(exc, ModuleNotFoundError) and exc.name in SUPPORTED_PACKAGES:
            # Only where chaox was installed alone: the browser and the server have them all.
            missing = f"ModuleNotFoundError: No module named '{exc.name}'."
            message = f"{missing} Install it with pip install 'chaox[packages]'."
        else:
            try:
                text = str(exc)
            except Exception:  # a user exception whose __str__ fails
                text = "(the error's message couldn't be shown)"
            message = f"{type(exc).__name__}: {text}" if text else type(exc).__name__
        if len(message) > MAX_MESSAGE_CHARS:
            message = message[: MAX_MESSAGE_CHARS - 1] + "…"
        if frames:
            tb = "Traceback (most recent call last):\n" + "".join(traceback.StackSummary.from_list(frames).format())
        else:
            tb = ""
        tb += "".join(detail)
        if len(tb) > MAX_TRACEBACK_CHARS:
            tb = "…" + tb[-(MAX_TRACEBACK_CHARS - 1) :]
        source_line = self._source_line(line)
        data_file = getattr(exc, "chaox_data_file", None) if isinstance(exc, FileNotFoundError) else None
        return SimulationError(
            phase,
            clean_text(message),
            line=line,
            step=step,
            source_line=None if source_line is None else clean_text(source_line),
            traceback=clean_text(tb),
            data_file=clean_text(data_file) if isinstance(data_file, str) else None,
        )
