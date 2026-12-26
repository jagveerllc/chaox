"""Glue between the sandbox worker (JavaScript) and chaox.Session, run inside Pyodide.

Calls that run user code return ("ok", value) or ("error", json) so the worker never parses a traceback; the
error json is {"error": C1 error, "logs": what the failing call logged first}.

A live run also feeds a cx.Recorder, so the page can export it (C9 `export`) with Recorder.snapshot(): exactly
what `chaox run` would write for the steps so far, while the run goes on. A run with data files (C16) gets the
directory the worker wrote them to as data_dir, so cx.data reads them and run.json lists them.
"""

import math
import os
import shutil
import sys
from json import dumps as _dumps
from json import loads as _loads

import chaox as cx


def _error(exc, phase):
    if isinstance(exc, cx.SimulationError):
        return exc.to_json()
    return {"phase": phase, "message": f"{type(exc).__name__}: {exc}", "line": None, "step": None,
            "source_line": None, "traceback": ""}


def _failure(exc, phase):
    return "error", _dumps({"error": _error(exc, phase), "logs": list(getattr(exc, "logs", None) or [])})


def _finite(value):
    if isinstance(value, float) and not math.isfinite(value):
        return None
    if isinstance(value, dict):
        return {k: _finite(v) for k, v in value.items()}
    if isinstance(value, (list, tuple)):
        return [_finite(v) for v in value]
    return value


def _encode(frame):
    header, buffers = frame.encode()
    text = _dumps(header, separators=(",", ":"))
    if "NaN" in text or "Infinity" in text:  # defensive: JSON has no NaN, and JSON.parse would refuse the frame
        text = _dumps(_finite(header), separators=(",", ":"))
    return text, buffers


class Live:
    """One live run: a chaox.Session the worker steps, and the cx.Recorder that records it."""

    def __init__(self, session):
        self.session = session
        self.recorder = cx.Recorder(session)
        self.values = dict(session.params)

    def info(self):
        info = self.session.info()
        info["values"] = dict(self.values)  # what this run started with
        return _dumps(info)

    def channels(self):
        return _dumps(self.session.channels)

    def setup(self):
        return self._advance("setup", self.session.setup)

    def step(self):
        return self._advance("step", self.session.step)

    def change(self, values):
        """New values of live parameters from the next step on. Returns why they were refused, or nothing."""
        try:
            self.session.change(_loads(values))
            return ""
        except cx.ParamError as exc:
            return str(exc)

    def _advance(self, phase, call):
        # Everything in the try: an error in the recorder or the encoding fails the run like one in user code.
        try:
            frame = call()
            self.recorder.add(frame)
            return "ok", _encode(frame)
        except BaseException as exc:  # SimulationError, or anything the runtime itself raised
            return _failure(exc, phase)

    def done(self):
        return bool(self.session.done)

    def finished(self):
        s = self.session
        return s.done or (s.steps is not None and s.steps_completed >= s.steps)

    def export(self, directory):
        """Writes the run so far as a C4 recording and returns its files as [path, bytes] pairs."""
        shutil.rmtree(directory, ignore_errors=True)
        try:
            self.recorder.snapshot(directory)
            return _read(directory)
        finally:
            shutil.rmtree(directory, ignore_errors=True)


def _write(result, directory):
    shutil.rmtree(directory, ignore_errors=True)
    try:
        result.write(directory)
        return _read(directory)
    finally:
        shutil.rmtree(directory, ignore_errors=True)


def _read(directory):
    files = []
    for root, _dirs, names in os.walk(directory):
        for name in sorted(names):
            path = os.path.join(root, name)
            with open(path, "rb") as f:
                files.append([os.path.relpath(path, directory).replace(os.sep, "/"), f.read()])
    return files


def _kept(source, values):
    """The values of an earlier run that this source's parameters still take."""
    kept = {}
    for name, spec in cx.inspect_source(source).params.items():
        if name in values:
            try:
                kept[name] = spec.coerce(values[name], name)
            except cx.ParamError:
                pass
    return kept


def open_session(source, params_json, keep_json, seed, steps, open_ended, dt, filename, data_dir=None):
    params = _loads(params_json) if params_json else {}
    try:
        if keep_json:
            params = {**_kept(source, _loads(keep_json)), **params}
        session = cx.Session(
            source, params=params, seed=seed, steps=steps, dt=dt, filename=filename, data_dir=data_dir
        )
        if open_ended:
            session.steps = None
        return "ok", Live(session)
    except BaseException as exc:
        return _failure(exc, "load")


def export_failed_load(source, params_json, seed, filename, directory, data_dir=None):
    """The recording of a run whose file didn't load: cx.run fails the same way and records that."""
    params = _loads(params_json) if params_json else None
    try:
        # steps=1 in case it loads after all: nothing long runs here.
        result = cx.run(source, params=params, seed=seed, steps=1, filename=filename, data_dir=data_dir)
        return "ok", _write(result, directory)
    except BaseException as exc:
        return _failure(exc, "load")


def call(method, *args):
    """Runs a Live method that may raise outside user code (export), as ("ok", value) | ("error", json)."""
    try:
        return "ok", method(*args)
    except BaseException as exc:
        return _failure(exc, "summary")


def versions():
    return _dumps({"chaox": cx.__version__, "python": sys.version.split()[0]})
