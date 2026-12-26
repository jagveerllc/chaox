"""The simulation process: runs one check or run with chaox and writes the outcome.

Started by the worker as ``python -s -P -m chaox_worker.child MODE SPEC OUT RESULT PROGRESS_FD [LLM_FD]`` with an
environment built from scratch: it never holds the task's token or the cloudrunner's address. The user's code runs
here. A run's ``cx.llm()`` calls go to the worker over the socket LLM_FD (``llm.BridgeProvider``).

The spec's ``dataDir`` (C16), when the task has data files, is the read-only directory the worker filled and checked;
it is passed on as ``data_dir``.

- ``check``: writes the C5 result (``chaox.check``) to RESULT and exits 0. The spec's ``static`` stops it before any of
  the simulation's code runs.
- ``run``: runs ``chaox.run``, writes the C4 recording to OUT and ``{"status"}`` to RESULT. When the parameters are
  refused (nothing ran) or the simulation fails before anything is recorded (``SimulationError``), RESULT holds
  ``{"error"}`` and nothing is recorded. Exit codes follow the chaox CLI: 0 completed or time_limit, 1 failed,
  2 parameters refused, 3 internal error (chaox itself failed, for example while writing the recording).

Progress (completed steps) goes to the file descriptor PROGRESS_FD, one number per line, at most twice a second. A run
or check first writes ``started`` there, just before chaox gets the simulation's code: from then on, whatever ends the
process is the simulation's doing as far as the worker can tell (its code can exit, crash or kill itself), and before
it the image's or the worker's (chaox not importable, say).
"""

from __future__ import annotations

import json
import os
import resource
import signal
import sys
import time
import traceback
from typing import Any

from ._protect import PR_SET_PDEATHSIG, libc

EXIT_OK, EXIT_FAILED, EXIT_PARAMS, EXIT_INTERNAL = 0, 1, 2, 3


class Progress:
    """Writes the step count to the worker's pipe, throttled."""

    def __init__(self, fd: int) -> None:
        self._fd = fd
        self._last = 0.0
        self._steps = -1
        self._latest = 0

    def __call__(self, frame: Any) -> None:
        self._latest = int(getattr(frame, "step", 0) or 0)
        if self._latest != self._steps and time.monotonic() - self._last >= 0.5:
            self.write(self._latest)

    def flush(self) -> None:
        if self._latest != self._steps:
            self.write(self._latest)

    def started(self) -> None:
        """Tells the worker the simulation's code is about to run (see the module's docstring)."""
        self._send(b"started\n")

    def write(self, steps: int) -> None:
        self._steps, self._last = steps, time.monotonic()
        self._send(f"{steps}\n".encode())

    def _send(self, line: bytes) -> None:
        try:
            os.write(self._fd, line)
        except OSError:
            pass  # the worker stopped listening; the run goes on


def error_json(e: BaseException) -> dict[str, Any]:
    """The C1 JSON of a SimulationError, whatever helper the runtime offers."""
    for name in ("to_json", "to_dict", "as_dict", "json"):
        fn = getattr(e, name, None)
        if callable(fn):
            value = fn()
            if isinstance(value, str):
                value = json.loads(value)
            if isinstance(value, dict):
                return value
    out: dict[str, Any] = {"message": str(e)}
    for key in ("phase", "line", "step", "source_line", "traceback"):
        if getattr(e, key, None) is not None:
            out[key] = getattr(e, key)
    return out


def write_json(path: str, value: Any) -> None:
    with open(path, "w", encoding="utf-8") as f:
        json.dump(value, f)


def run(spec: dict[str, Any], out_dir: str, result_path: str, progress: Progress, llm_fd: int | None = None) -> int:
    import chaox as cx

    options: dict[str, Any] = {}
    if llm_fd is not None:
        from .llm import BridgeProvider

        options["llm"] = BridgeProvider(llm_fd)
    if spec.get("dataDir"):
        # The data files the worker fetched and checked (C16), read-only: cx.data(name) reads them.
        options["data_dir"] = spec["dataDir"]
    limits = None
    if spec.get("maxOutputBytes"):
        # Stop recording before the upload limit: chaox fails the run with a limit error and keeps what it has.
        limits = {"max_recording_bytes": min(int(spec["maxOutputBytes"]), cx.Limits().max_recording_bytes)}
    progress.started()
    try:
        result = cx.run(
            spec["source"],
            params=spec.get("params"),
            changes=spec.get("changes"),
            seed=spec.get("seed"),
            steps=spec.get("steps"),
            dt=spec.get("dt"),
            record_every=spec.get("recordEvery"),
            max_frames=spec.get("maxFrames") or 2000,
            time_limit=spec.get("timeLimitSeconds"),
            limits=limits,
            filename=spec.get("filename") or "sim.py",
            on_frame=progress,
            # Streamed: chunks go to disk as they fill, so memory holds about one chunk.
            directory=out_dir,
            **options,
        )
    except cx.SimulationError as e:
        err = error_json(e)
        write_json(result_path, {"error": err})
        return EXIT_PARAMS if err.get("phase") == "params" else EXIT_FAILED
    error = getattr(result, "error", None)
    if getattr(result, "status", None) == "failed" and error is not None and getattr(error, "phase", None) == "params":
        # The parameters were refused: nothing ran, so nothing is recorded (as the CLI's exit 2).
        write_json(result_path, {"error": error_json(error)})
        return EXIT_PARAMS
    progress.flush()
    if not os.path.exists(os.path.join(out_dir, "run.json")):
        result.write(out_dir)  # a runtime without streaming
    status = getattr(result, "status", None)
    write_json(result_path, {"status": status})
    return EXIT_OK if status in ("completed", "time_limit") else EXIT_FAILED


def check(spec: dict[str, Any], result_path: str, progress: Progress) -> int:
    import chaox as cx

    seed = spec.get("seed")
    options: dict[str, Any] = {"data_dir": spec["dataDir"]} if spec.get("dataDir") else {}
    if spec.get("static"):
        options["static"] = True  # none of the simulation's code runs
    progress.started()
    result = cx.check(
        spec["source"],
        params=spec.get("params"),
        seed=0 if seed is None else seed,
        filename=spec.get("filename") or "sim.py",
        **options,
    )
    if isinstance(result, dict):
        # The runtime version that checked it, unless chaox reports it itself.
        result.setdefault("chaox", getattr(cx, "__version__", None))
    write_json(result_path, result)
    return EXIT_OK


def limit_child(spec: dict[str, Any]) -> None:
    """Apply limits after exec, before importing the simulation runtime, with no preexec hook on the worker."""
    if hasattr(signal, "sigwaitinfo"):
        signal.pthread_sigmask(signal.SIG_UNBLOCK, {signal.SIGTERM, signal.SIGINT})
    resource.setrlimit(resource.RLIMIT_CORE, (0, 0))
    if spec.get("limitMemory") and spec.get("memoryMb"):
        limit = int(spec["memoryMb"]) << 20
        try:
            resource.setrlimit(resource.RLIMIT_AS, (limit, limit))
        except (ValueError, OSError):
            if sys.platform.startswith("linux"):
                raise
    parent = os.environ.pop("CHAOX_WORKER_PID", None)
    if libc is not None:
        libc.prctl(PR_SET_PDEATHSIG, signal.SIGKILL, 0, 0, 0)
        if parent and os.getppid() != int(parent):
            raise SystemExit(EXIT_INTERNAL)


def main(argv: list[str]) -> int:
    if len(argv) not in (5, 6) or argv[0] not in ("check", "run"):
        print("usage: python -m chaox_worker.child check|run SPEC OUT RESULT PROGRESS_FD [LLM_FD]", file=sys.stderr)
        return EXIT_INTERNAL
    mode, spec_path, out_dir, result_path, fd = argv[:5]
    llm_fd = int(argv[5]) if len(argv) == 6 else None
    with open(spec_path, encoding="utf-8") as f:
        spec = json.load(f)
    limit_child(spec)
    progress = Progress(int(fd))
    try:
        if mode == "check":
            return check(spec, result_path, progress)
        return run(spec, out_dir, result_path, progress, llm_fd)
    except Exception:  # a bug in the runtime or the worker, not a simulation error
        traceback.print_exc()
        return EXIT_INTERNAL


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
