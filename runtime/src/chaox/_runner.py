"""cx.Recorder and cx.run(): record what a Session emits, and run a simulation start to finish."""

from __future__ import annotations

import hashlib
import math
import os
import time
from array import array
from collections.abc import Callable, Iterator, Mapping, Sequence
from pathlib import Path
from typing import Any

import numpy as np

from ._channels import ChannelError, Limits, to_json_value
from ._data import DataDir
from ._declare import DEFAULT_SETTINGS
from ._inspect import inspect_source
from ._llm import CODES, ReplayProvider, read_replay
from ._recording import (
    CHUNK_BYTES,
    CHUNK_FRAMES,
    FORMAT,
    MAX_FRAME_BYTES,
    ChunkWriter,
    decode_chunk,
    frame_bytes,
    plan_chunks,
    runtime_versions,
    write_files,
)
from ._session import Frame, Session, SimulationError, _check_dt, _check_steps, host_state, resolve_seed
from ._values import now

# A recorder with a directory adds this many metric rows to metrics.csv at a time (well under a tenth of a second).
METRIC_BLOCK = 20_000

__all__ = ["Recorder", "RunResult", "check_run_arguments", "run"]

_NAN = float("nan")


def _positive_int(value: Any, what: str) -> int:
    if isinstance(value, bool) or not isinstance(value, (int, np.integer)) or value < 1:
        raise ValueError(f"{what} must be a whole number of at least 1, got {value!r}")
    return int(value)


class RunResult:
    """The outcome of a run: status, summary, error, metrics, logs, language-model calls, recorded frames and run
    metadata.

    ``frames`` holds the recorded frames, unless the run streamed them to ``directory`` (then it's empty and
    the recording is already complete there). ``write(directory)`` writes the C4 recording.
    """

    def __init__(self, source: str, filename: str):
        self.source = source
        self.filename = filename
        self.status = "failed"
        self.error: SimulationError | None = None
        self.summary: dict[str, Any] | None = None
        self.params: dict[str, Any] = {}
        self.changes: list[dict[str, Any]] = []  # changes of live parameters: {"step", "params"}
        self.seed = 0
        self.steps = int(DEFAULT_SETTINGS["steps"])
        self.dt = float(DEFAULT_SETTINGS["dt"])
        self.record_every = 1
        self.steps_completed = 0
        self.t = 0.0
        self.code_sha256 = ""
        self.started_at = ""
        self.duration_seconds = 0.0
        self.timings: dict[str, float] = {}
        self.channels: dict[str, Any] = {"order": [], "items": {}}
        self.frames: list[Frame] = []
        self.logs: list[dict[str, Any]] = []
        self.logs_truncated = False
        self.versions: dict[str, Any] = {}
        self.metric_names: list[str] = []
        self.directory: Path | None = None  # where the recording was streamed to, if it was
        self.chunks: list[dict[str, Any]] = []  # run.json's chunk entries for a streamed recording
        self.frame_count = 0
        self.run_json: dict[str, Any] | None = None  # run.json as last written
        self.snapshot = False  # taken by Recorder.snapshot() while the run went on
        self.llm_calls: list[dict[str, Any]] = []  # cx.llm() calls, as llm.jsonl entries (C18)
        self.data_files: list[dict[str, Any]] = []  # the run's data files: {"name", "size", "sha256"} (C16)
        self._metric_index: dict[str, int] = {}
        self._m_step = array("q")
        self._m_t = array("d")
        self._m_name = array("H")
        self._m_value = array("d")

    def _add_metrics(self, frame: Frame) -> None:
        index = self._metric_index
        for name, value in frame.metrics:
            i = index.get(name)
            if i is None:
                i = index[name] = len(self.metric_names)
                self.metric_names.append(name)
            self._m_step.append(frame.step)
            self._m_t.append(frame.t)
            self._m_name.append(i)
            self._m_value.append(_NAN if value is None else value)

    @property
    def metric_rows(self) -> int:
        return len(self._m_step)

    def iter_metrics(self, start: int = 0) -> Iterator[tuple[int, float, str, float | None]]:
        """Every metric value as (step, t, name, value), in the order they were recorded, from row ``start`` on."""
        names = self.metric_names
        columns = (self._m_step, self._m_t, self._m_name, self._m_value)
        for step, t, i, value in zip(*(c[start:] if start else c for c in columns), strict=True):
            yield step, t, names[i], None if math.isnan(value) else value

    @property
    def metrics(self) -> list[tuple[int, float, str, float | None]]:
        return list(self.iter_metrics())

    def series(self, name: str) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
        """One metric as numpy arrays (steps, t, values); missing values are NaN."""
        i = self._metric_index.get(name)
        if i is None:
            known = ", ".join(self.metric_names) or "none"
            raise KeyError(f"no metric named {name!r} (metrics: {known})")
        mask = np.frombuffer(self._m_name, dtype=np.uint16) == i if len(self._m_name) else np.zeros(0, bool)
        return (
            np.frombuffer(self._m_step, dtype=np.int64)[mask].copy(),
            np.frombuffer(self._m_t, dtype=np.float64)[mask].copy(),
            np.frombuffer(self._m_value, dtype=np.float64)[mask].copy(),
        )

    def manifest(self) -> dict[str, Any]:
        """run.json (C4) without its frames section, which depends on how the frames are chunked.

        A snapshot's run.json also has ``"snapshot": true`` (and, when the run was still going, ``steps`` is
        the steps completed so far). A run with data files lists them in ``data`` (name, size, sha256).
        """
        manifest = {
            "format": FORMAT,
            **self.versions,
            "filename": self.filename,
            "code_sha256": self.code_sha256,
            "params": self.params,
            "seed": self.seed,
            "steps": self.steps,
            "dt": self.dt,
            "record_every": self.record_every,
            "status": self.status,
            "steps_completed": self.steps_completed,
            "t": self.t,
            "started_at": self.started_at,
            "duration_seconds": self.duration_seconds,
            "summary": self.summary,
            "error": None if self.error is None else self.error.to_json(),
            "channels": self.channels,
            "metrics": {"file": "metrics.csv", "rows": self.metric_rows, "names": list(self.metric_names)},
            "logs": {"file": "logs.jsonl", "entries": len(self.logs), "truncated": self.logs_truncated},
        }
        if self.changes:
            manifest["changes"] = [{"step": c["step"], "params": dict(c["params"])} for c in self.changes]
        if self.data_files:
            manifest["data"] = {"files": [dict(entry) for entry in self.data_files]}
        if self.snapshot:
            manifest["snapshot"] = True
        if self.llm_calls:
            manifest["llm"] = llm_section(self.llm_calls)
        return manifest

    def write(self, directory: str | Path) -> dict[str, Any]:
        """Write the C4 recording into directory (created if needed) and return its run.json.

        A recording streamed to a directory is complete there already; writing it to another directory copies
        its chunks and writes its metrics again.
        """
        root = Path(directory)
        chunks = self.chunks
        if self.directory is None or root.resolve() != self.directory.resolve():
            writer = ChunkWriter(root)
            if self.directory is None:
                for frames in plan_chunks(self.frames):
                    writer.write(frames)
            else:
                writer.copy_from(self.directory, self.chunks)
            writer.write_metrics(self.iter_metrics())
            chunks = writer.chunks
        manifest = write_files(root, self.manifest(), self.source, self.logs, chunks, self.frame_count, self.llm_calls)
        self.run_json = manifest
        return manifest

    def __repr__(self) -> str:
        return f"RunResult(status={self.status!r}, steps_completed={self.steps_completed}, frames={self.frame_count})"


def llm_section(calls: list[dict[str, Any]]) -> dict[str, Any]:
    """run.json's ``llm`` (C18): the file, the number of calls, the tokens, the models that answered and the calls
    that got no answer by error code (``errors``, ``{}`` when every call was answered), so a reader needn't fetch
    llm.jsonl to count them."""
    section: dict[str, Any] = {
        "file": "llm.jsonl",
        "calls": len(calls),
        "input_tokens": sum(int(c.get("input_tokens") or 0) for c in calls),
        "output_tokens": sum(int(c.get("output_tokens") or 0) for c in calls),
    }
    models = sorted({c["model"] for c in calls if isinstance(c.get("model"), str)})
    if models:
        section["models"] = models
    errors: dict[str, int] = {}
    for call in calls:
        error = call.get("error")
        if isinstance(error, dict):
            code = error.get("code")
            code = code if isinstance(code, str) and code in CODES else "provider"
            errors[code] = errors.get(code, 0) + 1
    section["errors"] = dict(sorted(errors.items()))
    return section


_Entry = tuple[Frame, int, int]  # a recorded frame, and what it adds to the recording and to its chunk's blob


def _entry(frame: Frame, entries: list[_Entry]) -> _Entry:
    """The entry of a frame that comes after these."""
    return frame, *frame_bytes(frame, entries[-1][0] if entries else None)


def _thin_once(entries: list[_Entry], every: int) -> list[_Entry]:
    """Drop the frames whose step isn't a multiple of every, except the setup frame and the newest. A dropped
    frame's channels move into the next frame kept (whose own values are newer), so no channel is lost."""
    kept: list[_Entry] = []
    carry: dict[str, dict[str, Any]] = {}
    newest = len(entries) - 1
    for i, entry in enumerate(entries):
        frame = entry[0]
        if carry:
            entry = _entry(Frame(frame.step, frame.t, {**carry, **frame.channels}), kept)
            frame, carry = entry[0], {}
        if i == newest or frame.step == 0 or frame.step % every == 0:
            kept.append(entry)
        else:
            carry = frame.channels
    return kept


def _fit(
    entries: list[_Entry],
    size: int,
    every: int,
    written_frames: int,
    written_bytes: int,
    max_frames: int,
    max_bytes: int,
) -> tuple[list[_Entry], int]:
    """Thin the unwritten frames (doubling every) until, with the ones already written, they fit max_frames and
    max_bytes, or only the setup frame and the newest are left. ``size`` is the entries' total size."""
    while (written_frames + len(entries) > max_frames or written_bytes + size > max_bytes) and any(
        entry[0].step != 0 for entry in entries[:-1]
    ):
        every *= 2
        entries = _thin_once(entries, every)
        size = sum(entry[1] for entry in entries)
    return entries, every


class Recorder:
    """Records what a Session emits as a RunResult: every metric value and log entry, and every
    ``record_every``-th frame, each carrying the latest value of every channel emitted since the previous
    recorded frame. The setup frame and the last frame are always recorded.

    Pass it every frame the session returns, starting with ``session.setup()``'s, then call ``finish()``::

        recorder = cx.Recorder(session, directory="runs/a")
        recorder.add(session.setup())
        while not session.done and session.steps_completed < session.steps:
            recorder.add(session.step())
        result = recorder.finish()

    ``snapshot()`` gives a RunResult of the run so far and leaves the recorder open (a live run exported
    while it goes on).

    ``record_every`` given here is used as is (going over ``max_recording_bytes`` then fails the run, phase
    "limit"). Otherwise it's the file's ``cx.settings(record_every=...)`` (default 1), raised to keep the run
    under ``max_frames`` frames and, as the first step frames show their size, under ``max_recording_bytes``.
    When a run still goes over (an open-ended one, or frames that grow), record_every doubles and the frames
    not yet written that no longer fall on it are dropped, except the setup frame and the newest; their
    channels move on to the next recorded frame.

    With ``directory``, chunks and metrics are written there as they fill (memory stays at about one chunk) and
    ``finish()`` completes the recording; without, the frames are kept in ``result.frames``. Frames already
    written can't be thinned, so an open-ended streamed run ends up with dense early frames and sparser
    later ones.
    """

    def __init__(
        self,
        session: Session,
        *,
        steps: int | None = None,
        max_frames: int = 2000,
        record_every: int | None = None,
        directory: str | Path | None = None,
    ):
        if not isinstance(session, Session):
            raise TypeError(f"Recorder needs a chaox.Session, got {type(session).__name__}")
        self.session = session
        self.planned_steps = _check_steps(steps) if steps is not None else session.steps
        self.max_frames = max(_positive_int(max_frames, "max_frames"), 2)  # the setup frame and the last one
        self.max_bytes = session.limits.max_recording_bytes
        if record_every is not None:
            self.record_every = _positive_int(record_every, "record_every")
            self.automatic = False
        else:
            every = session.record_every or 1
            if self.planned_steps:
                every = max(every, math.ceil(self.planned_steps / max(self.max_frames - 2, 1)))
            self.record_every = every
            self.automatic = True
        self.timings: dict[str, float] = {}
        self._t0 = time.perf_counter()
        self._writer = None if directory is None else ChunkWriter(directory)
        self._buffer: list[_Entry] = []  # recorded frames not yet written
        self._buffer_bytes = 0
        self._buffer_blob = 0
        self._pending: dict[str, dict[str, Any]] = {}  # channels emitted since the last recorded frame
        self._last: tuple[int, float] | None = None  # the newest frame, when it wasn't recorded
        self._written_frames = 0
        self._written_bytes = 0
        self._written_rows = 0
        self._finished = False

        result = RunResult(session.source, session.filename)
        result.started_at = now()
        result.seed = session.seed
        result.params = dict(session.params)
        result.changes = session.changes  # grows while the run goes on
        result.dt = session.dt
        result.code_sha256 = session.code_sha256
        result.record_every = self.record_every
        result.data_files = session.data_manifest()
        self.result = result

    def add(self, frame: Frame) -> None:
        """Take one frame (from setup() or step(), in order): its metrics and logs, and its channels."""
        if self._finished:
            raise RuntimeError("this Recorder has finished")
        result = self.result
        result._add_metrics(frame)
        if result.metric_rows - self._written_rows >= METRIC_BLOCK:
            self._write_metrics()
        if frame.logs:
            result.logs.extend(frame.logs)
        if frame.channels:
            self._pending.update(frame.channels)
        if frame.step % self.record_every == 0 or frame.step == self.planned_steps or self.session.done:
            self._record(frame.step, frame.t)
        else:
            self._last = (frame.step, frame.t)

    def _room_to_write(self) -> bool:
        """Whether the unwritten frames can be written and still leave room for one more (the last frame)."""
        if not self.automatic:
            return True
        frames = self._written_frames + len(self._buffer)
        return frames < self.max_frames and self._written_bytes + self._buffer_bytes < self.max_bytes

    def _record(self, step: int, t: float) -> None:
        frame = Frame(step, t, self._pending)
        self._pending, self._last = {}, None
        whole = _entry(frame, [])
        if whole[1] > MAX_FRAME_BYTES:
            raise SimulationError(
                "limit",
                f"a frame holds {whole[1] / 1e6:.0f} MB of channel data; the most is {MAX_FRAME_BYTES // 10**6} MB: "
                "emit fewer or smaller arrays (a coarser grid, fewer points)",
                step=step,
            )
        entry = _entry(frame, self._buffer)
        full = len(self._buffer) >= CHUNK_FRAMES or self._buffer_blob + entry[2] > CHUNK_BYTES
        if self._writer is not None and self._buffer and full and self._room_to_write():
            self._flush()
            entry = whole
        # What the frame before it had too isn't counted: a map comes with the first step and stays.
        typical = bool(self._buffer) and self._buffer[-1][0].step > 0
        self._buffer.append(entry)
        self._buffer_bytes += entry[1]
        self._buffer_blob += entry[2]
        total = self._written_bytes + self._buffer_bytes
        if not self.automatic:
            if total > self.max_bytes:
                raise SimulationError(
                    "limit",
                    f"the recording holds more than {self.max_bytes} bytes of frames; record fewer frames "
                    "(a larger record_every) or emit fewer or smaller arrays",
                    step=step,
                )
            return
        if self.planned_steps and typical:
            # Plan ahead from the second step frame on (channels emitted once at the start don't come back): if frames
            # like this one would overrun the byte budget, record less often from now on.
            remaining = self.planned_steps - step
            while (
                remaining > self.record_every and total + entry[1] * (remaining // self.record_every) > self.max_bytes
            ):
                self.record_every *= 2
        entries, self.record_every = _fit(
            self._buffer,
            self._buffer_bytes,
            self.record_every,
            self._written_frames,
            self._written_bytes,
            self.max_frames,
            self.max_bytes,
        )
        if entries is not self._buffer:
            self._buffer = entries
            self._buffer_bytes = sum(e[1] for e in entries)
            self._buffer_blob = sum(e[2] for e in entries)

    def _flush(self) -> None:
        assert self._writer is not None
        if self._buffer:
            self._writer.write([entry[0] for entry in self._buffer])
            self._written_frames += len(self._buffer)
            self._written_bytes += self._buffer_bytes
        self._buffer, self._buffer_bytes, self._buffer_blob = [], 0, 0

    def _write_metrics(self) -> None:
        """Add the rows that metrics.csv doesn't have yet, so that the end of a long run has few left to write: a
        server stops a run soon after its time limit."""
        if self._writer is not None:
            self._writer.write_metrics(self.result.iter_metrics(self._written_rows))
        self._written_rows = self.result.metric_rows

    def _outcome(self, result: RunResult, status: str | None, error: SimulationError | None) -> None:
        """Status, error, summary and the session's state, into result."""
        session = self.session
        error = error if error is not None else session.failed
        if error is not None:
            status = "failed"
            result.logs.extend(error.logs)
        status = status or "completed"
        if status != "failed":
            began = time.perf_counter()
            try:
                result.summary = session.summary()
                result.logs.extend(session.drain_logs())
            except SimulationError as exc:
                result.logs.extend(exc.logs)
                status, error = "failed", exc
            self.timings["summary_seconds"] = round(time.perf_counter() - began, 6)
        result.status, result.error = status, error
        result.steps = self.planned_steps if self.planned_steps is not None else session.steps_completed
        result.steps_completed = session.steps_completed
        result.t = session.t
        result.channels = session.channels
        result.logs_truncated = session.logs_truncated
        result.llm_calls = list(session.llm_calls)
        result.versions = runtime_versions()  # after the run, once the packages it imported are loaded
        result.duration_seconds = round(time.perf_counter() - self._t0, 6)
        result.timings = {**self.timings, "duration_seconds": result.duration_seconds}

    def finish(self, *, status: str | None = None, error: SimulationError | None = None) -> RunResult:
        """Record the last frame, run summary() unless the run failed, and return the RunResult.

        ``status`` is "completed" (the default) or "time_limit"; it's "failed" when ``error`` is given or the
        session failed (the error's log entries are added). With a directory, the recording is complete there
        when this returns. The recorder is closed afterwards.
        """
        if self._finished:
            raise RuntimeError("finish() has already been called")
        if status not in (None, "completed", "time_limit", "failed"):
            raise ValueError(f"status must be completed, time_limit or failed, got {status!r}")
        self._finished = True
        try:
            if self._last is not None:
                self._record(*self._last)
        except SimulationError as exc:  # a frame past its limit, or the byte limit with an explicit record_every
            status, error = "failed", error or exc
        result = self.result
        self._outcome(result, status, error)
        result.record_every = self.record_every
        result.frame_count = self._written_frames + len(self._buffer)
        if self._writer is None:
            result.frames = [entry[0] for entry in self._buffer]
        else:
            self._flush()
            self._write_metrics()
            result.directory, result.chunks = self._writer.root, list(self._writer.chunks)
            result.write(self._writer.root)
        self._buffer, self._buffer_bytes, self._buffer_blob = [], 0, 0
        return result

    def snapshot(self, directory: str | Path | None = None) -> RunResult:
        """A RunResult of the run so far, as finish() would give it now, leaving the recorder open: add()
        keeps working and later snapshots or finish() see the whole run. It runs summary() (so keep that free
        of side effects). With ``directory`` (not the recorder's own), the snapshot's recording is written
        there; a streaming recorder's snapshot without one reads the chunks written so far back in.

        The result has ``snapshot`` set (run.json: ``"snapshot": true``). While the run is still going (not
        done, not failed, planned steps not reached), its status is "completed" and ``steps`` is
        ``steps_completed``: the recording is a complete run of the steps so far.
        """
        if self._finished:
            raise RuntimeError("this Recorder has finished")
        entries = list(self._buffer)
        if self._last is not None:  # the newest frame, as finish() would record it
            entries.append(_entry(Frame(*self._last, dict(self._pending)), entries))
        every = self.record_every
        if self.automatic:
            size = sum(entry[1] for entry in entries)
            entries, every = _fit(
                entries, size, every, self._written_frames, self._written_bytes, self.max_frames, self.max_bytes
            )
        live = self.result
        result = RunResult(live.source, live.filename)
        for name in ("started_at", "seed", "params", "dt", "code_sha256", "data_files"):
            setattr(result, name, getattr(live, name))
        result.params = dict(live.params)
        result.changes = list(live.changes)
        result.metric_names = list(live.metric_names)
        result._metric_index = dict(live._metric_index)
        result._m_step, result._m_t = array("q", live._m_step), array("d", live._m_t)
        result._m_name, result._m_value = array("H", live._m_name), array("d", live._m_value)
        result.logs = list(live.logs)
        self._outcome(result, None, None)
        session = self.session
        planned = self.planned_steps
        finished = (
            session.done or session.failed is not None or (planned is not None and session.steps_completed >= planned)
        )
        if not finished:  # a run still going: the recording covers the steps so far
            result.steps = session.steps_completed
        result.snapshot = True
        result.record_every = every
        frames = [entry[0] for entry in entries]
        result.frame_count = self._written_frames + len(frames)
        if self._writer is None:
            result.frames = frames
            if directory is not None:
                result.write(directory)
            return result
        if directory is None:
            written = [
                frame
                for chunk in self._writer.chunks
                for frame in decode_chunk((self._writer.root / chunk["file"]).read_bytes())
            ]
            result.frames = written + frames
            return result
        if Path(directory).resolve() == self._writer.root.resolve():
            raise ValueError("a snapshot can't be written into the directory the recorder streams to")
        writer = ChunkWriter(directory)
        writer.copy_from(self._writer.root, self._writer.chunks)
        for chunk in plan_chunks(frames):
            writer.write(chunk)
        writer.write_metrics(result.iter_metrics())
        result.directory, result.chunks = writer.root, list(writer.chunks)
        result.write(directory)
        return result


def _given_params(params: Mapping[str, Any] | None) -> dict[str, Any]:
    """The params a failed run was given, as JSON (repr for anything that isn't)."""
    out: dict[str, Any] = {}
    for name, value in dict(params or {}).items():
        try:
            out[str(name)] = to_json_value(value, "params")
        except ChannelError:
            out[str(name)] = repr(value)
    return out


def _not_loaded(
    source: str,
    filename: str,
    exc: SimulationError,
    seed: int,
    params: Mapping[str, Any] | None,
    steps: int | None,
    dt: float | None,
    record_every: int | None,
    max_frames: int,
    data: DataDir,
) -> RunResult:
    """The result of a run whose file didn't load or whose parameters were refused."""
    result = RunResult(source, filename)
    result.data_files = data.manifest()
    result.seed = seed
    result.code_sha256 = hashlib.sha256(source.encode("utf-8", "surrogatepass")).hexdigest()
    settings = {**DEFAULT_SETTINGS, **inspect_source(source, filename).settings}
    result.steps = steps if steps is not None else int(settings["steps"])
    result.dt = dt if dt is not None else float(settings["dt"])
    every = settings.get("record_every") or 1
    result.record_every = record_every or max(int(every), math.ceil(result.steps / max(max_frames - 2, 1)))
    result.params = _given_params(params)
    result.error = exc
    result.logs.extend(exc.logs)
    result.versions = runtime_versions()
    return result


def check_run_arguments(
    *,
    seed: int | None = None,
    steps: int | None = None,
    dt: float | None = None,
    record_every: int | None = None,
    max_frames: int = 2000,
    time_limit: float | None = None,
    limits: Limits | Mapping[str, Any] | None = None,
) -> tuple[int, int | None, float | None, int | None, int, Limits]:
    """run()'s own arguments checked (ValueError or TypeError when they're wrong) and normalised: the seed
    (chosen when None), steps, dt, record_every, max_frames and limits."""
    seed = resolve_seed(seed)
    max_frames = _positive_int(max_frames, "max_frames")
    if record_every is not None:
        record_every = _positive_int(record_every, "record_every")
    if steps is not None:
        steps = _check_steps(steps)
    if dt is not None:
        dt = _check_dt(dt)
    if time_limit is not None and (isinstance(time_limit, bool) or not time_limit > 0):
        raise ValueError(f"time_limit must be a positive number of seconds, got {time_limit!r}")
    return seed, steps, dt, record_every, max_frames, Limits.of(limits)


def run(
    source: str,
    *,
    params: Mapping[str, Any] | None = None,
    seed: int | None = None,
    steps: int | None = None,
    dt: float | None = None,
    record_every: int | None = None,
    max_frames: int = 2000,
    time_limit: float | None = None,
    limits: Limits | Mapping[str, Any] | None = None,
    filename: str = "sim.py",
    on_frame: Callable[[Frame], Any] | None = None,
    directory: str | Path | None = None,
    llm: Any = None,
    llm_replay: str | Path | None = None,
    data_dir: str | os.PathLike[str] | DataDir | None = None,
    changes: Sequence[Mapping[str, Any]] | None = None,
) -> RunResult:
    """Run a simulation for ``steps`` steps (default: its settings) and return the result with its recording.

    Every metric and log entry is kept; frames are recorded as cx.Recorder describes (at most about
    ``max_frames``). ``time_limit`` (wall seconds) is checked between steps; when hit, the run stops with
    status ``time_limit``. ``on_frame`` is called with every frame as it happens (metrics and logs included).
    With ``directory``, the recording is streamed there as the run goes.

    ``llm`` is the provider cx.llm() calls (default: the environment's, ``CHAOX_LLM_PROVIDER``).
    ``llm_replay`` (a recording's directory, or its llm.jsonl) answers them with that recording's calls instead,
    in order; a call that differs from the recorded one raises cx.LLMError ``replay`` in the simulation.

    ``data_dir`` is the directory of the simulation's data files (cx.data); None means it has none. run.json lists
    each file with its size and sha256 (``data``); the files aren't copied into the recording.

    ``changes`` changes live parameters on the way: ``[{"step": 120, "params": {"density": 0.6}}]``. run.json lists what
    changed (``changes``), so a run that somebody steered can be run again.

    Problems with the simulation never raise: a file that doesn't load, parameter values it refuses and errors
    while running all give a "failed" result with the error (phase "load", "params", ...). With
    ``directory``, a failed run's recording is written too, except for phase "params" (nothing ran). Invalid
    arguments from the host (steps=0, a negative seed, ...) raise ValueError or TypeError.
    """
    started = time.perf_counter()
    started_at = now()
    if not isinstance(source, str):
        raise TypeError(f"source must be text (str), got {type(source).__name__}")
    if llm_replay is not None:
        if llm is not None:
            raise ValueError("give llm or llm_replay, not both")
        llm = ReplayProvider(read_replay(llm_replay), f"the recording in {llm_replay}")
    seed, steps, dt, record_every, max_frames, limits = check_run_arguments(
        seed=seed,
        steps=steps,
        dt=dt,
        record_every=record_every,
        max_frames=max_frames,
        time_limit=time_limit,
        limits=limits,
    )
    data = DataDir.of(data_dir)

    with host_state():
        try:
            session = Session(
                source,
                params=params,
                seed=seed,
                steps=steps,
                dt=dt,
                filename=filename,
                limits=limits,
                llm=llm,
                data_dir=data,
                changes=changes,
            )
        except SimulationError as exc:
            result = _not_loaded(source, filename, exc, seed, params, steps, dt, record_every, max_frames, data)
            result.started_at = started_at
            result.duration_seconds = round(time.perf_counter() - started, 6)
            result.timings = {"load_seconds": result.duration_seconds, "duration_seconds": result.duration_seconds}
            if directory is not None and exc.phase != "params":
                result.write(directory)
            return result

        loaded = time.perf_counter()
        recorder = Recorder(session, steps=steps, max_frames=max_frames, record_every=record_every, directory=directory)
        recorder._t0 = started
        recorder.result.started_at = started_at
        status: str | None = None
        error: SimulationError | None = None
        setup_seconds = 0.0
        try:
            frame = session.setup()
            recorder.add(frame)
            if on_frame is not None:
                on_frame(frame)
            setup_seconds = time.perf_counter() - loaded
            total = recorder.planned_steps or 0
            for _ in range(total):
                if time_limit is not None and time.perf_counter() - started > time_limit:
                    status = "time_limit"
                    break
                frame = session.step()
                recorder.add(frame)
                if on_frame is not None:
                    on_frame(frame)
                if session.done:
                    break
        except SimulationError as exc:
            error = exc
        steps_seconds = time.perf_counter() - loaded - setup_seconds
        recorder.timings = {
            "load_seconds": round(loaded - started, 6),
            "setup_seconds": round(setup_seconds, 6),
            "steps_seconds": round(steps_seconds, 6),
            "step_seconds_mean": round(steps_seconds / max(session.steps_completed, 1), 9),
        }
        return recorder.finish(status=status, error=error)
