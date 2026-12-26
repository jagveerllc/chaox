"""cx.check(): read a simulation, load it, run setup and one step, and report what's wrong (C5)."""

from __future__ import annotations

import os
import time
from collections.abc import Mapping
from typing import Any

from ._data import NAME_RULE, DataDir, valid_name
from ._declare import DEFAULT_SETTINGS
from ._inspect import compile_problem, inspect_source
from ._llm import PlaceholderProvider
from ._session import Session, SimulationError, host_state
from ._version import __version__

__all__ = ["check"]

MAX_CHECK_LOGS = 50
# A step slower than this, times the planned steps, earns a warning with the estimate.
SLOW_RUN_SECONDS = 60.0


def _problem(error: SimulationError) -> dict[str, Any]:
    out: dict[str, Any] = {"severity": "error", "message": error.message, "line": error.line, "phase": error.phase}
    if error.source_line:
        out["source_line"] = error.source_line
    if error.traceback:
        out["traceback"] = error.traceback
    if error.data_file is not None:
        out["data_file"] = error.data_file
    return out


def check(
    source: str,
    *,
    params: Mapping[str, Any] | None = None,
    seed: int = 0,
    filename: str = "sim.py",
    data_dir: str | os.PathLike[str] | DataDir | None = None,
    static: bool = False,
) -> dict[str, Any]:
    """Check a simulation: static inspection, then load, setup(), one step() and summary().

    ``static=True`` stops after the inspection, so none of the file's code runs: it finds a file that doesn't compile,
    parameters that can't be read and a missing setup() or step(), and leaves out what only running shows. It looks at
    the file alone, so it says nothing about its data files, ``params`` or ``seed``.

    ``data_dir`` holds the simulation's data files (cx.data), as for cx.run; None means it has none. Each name the
    file reads as a literal (``cx.data("x.csv")``) and ``data_dir`` lacks gets a warning, phase load, with
    ``data_file`` set to the name; so does the error a missing file then causes (its FileNotFoundError), which is
    how a host tells "only a data file is missing" from other errors.

    A check never calls a language model: cx.llm() and cx.llm_batch() return placeholders (empty text, or the
    simplest value the schema allows), and the check's log says so.

    ``ok`` is false when anything is an error; warnings (an import outside the supported packages, a step
    that emits nothing, a run that would take long) don't change it. ``chaox`` is the runtime version that
    checked it.
    """
    data = DataDir.of(data_dir)
    with host_state():
        return _check(source, params, seed, filename, data, static)


def _missing_data(filename: str, names: dict[str, int], data: DataDir) -> list[dict[str, Any]]:
    """A warning for each literal cx.data() name the simulation doesn't have."""
    warnings = []
    for name, line in names.items():
        if name in data.names:
            continue
        shown = name if len(name) <= 200 else name[:199] + "…"
        message = f"{filename} reads data file {shown!r}, which this simulation doesn't have"
        if not valid_name(name):
            message += f" ({NAME_RULE})"
        warnings.append({"severity": "warning", "message": message, "line": line, "phase": "load", "data_file": shown})
    return warnings


def _check(
    source: str, params: Mapping[str, Any] | None, seed: int, filename: str, data: DataDir, static: bool
) -> dict[str, Any]:
    info = inspect_source(source, filename)
    settings = {**DEFAULT_SETTINGS, **info.settings}
    result: dict[str, Any] = {
        "ok": False,
        "chaox": __version__,
        "problems": [p.to_json() for p in info.problems],
        "params": [spec.to_json(name) for name, spec in info.params.items()],
        "settings": settings,
        "seed": seed,
        "channels": {"order": [], "items": {}},
        "setup_seconds": None,
        "step_seconds": None,
        "summary": None,
        "logs": [],
    }
    problems: list[dict[str, Any]] = result["problems"]
    if static:
        if info.ok and (problem := compile_problem(source, filename)):
            problems.append(problem.to_json())
        result["ok"] = not any(p["severity"] == "error" for p in problems)
        return result
    problems += _missing_data(filename, info.data, data)
    if not info.ok:
        return result

    logs: list[dict[str, Any]] = []
    session = None
    try:
        session = Session(source, params=params, seed=seed, filename=filename, llm=PlaceholderProvider(), data_dir=data)
        began = time.perf_counter()
        logs.extend(session.setup().logs)
        result["setup_seconds"] = round(time.perf_counter() - began, 6)
        began = time.perf_counter()
        frame = session.step()
        result["step_seconds"] = step_seconds = round(time.perf_counter() - began, 6)
        logs.extend(frame.logs)
        result["summary"] = session.summary()
        logs.extend(session.drain_logs())
        steps = settings["steps"]
        if step_seconds * steps > SLOW_RUN_SECONDS:
            problems.append(
                {
                    "severity": "warning",
                    "message": f"one step took {step_seconds:.3g} s, so {steps} steps would take about "
                    f"{step_seconds * steps / 60:.0f} minutes; consider vectorising with numpy or fewer steps",
                    "line": None,
                    "phase": "step",
                }
            )
    except SimulationError as exc:
        logs.extend(exc.logs)
        problems.append(_problem(exc))
    if session is not None:
        result["channels"] = session.channels
        for item in result["channels"]["items"].values():
            item.pop("measured", None)  # for the player, which draws no checks
        if session._llm.placeholders:
            logs.insert(
                0,
                {
                    "step": 0,
                    "t": 0.0,
                    "level": "info",
                    "message": f"cx.llm() returned placeholders for {session._llm.placeholders} prompt(s): a check "
                    'doesn\'t call the model ("" for text, the simplest value a schema allows); a run does',
                },
            )
        if not session.failed and not session.channels["order"]:
            problems.append(
                {
                    "severity": "warning",
                    "message": "setup() and step() emitted no channels, so there is nothing to show; "
                    "call cx.metric(), cx.points(), cx.grid(), cx.network() or cx.value() in step()",
                    "line": None,
                    "phase": "step",
                }
            )
    result["logs"] = logs[:MAX_CHECK_LOGS]
    result["ok"] = not any(p["severity"] == "error" for p in problems)
    return result
