"""Child processes for checks and runs, each in its own process group, killed when they run too long: those of
``chaox mcp`` (the server below), ``chaox sweep`` and ``chaox view --watch``.

User code runs only in these children (``python -P -m chaox._child``). A child that hangs, forks or never
returns from a step can't wedge the server:

- A watcher thread waits for it with a wall-clock deadline and then kills its whole process group, also after a
  normal exit, so the processes user code started go with it.
- The server kills every child it has when it exits or gets SIGTERM or SIGHUP (``kill_all``, from ``server``).
- Each child holds the read end of a pipe (its lifeline) whose write end only the server has. When the server
  is gone, even killed with SIGKILL or crashed, the pipe reaches end-of-file and the child kills its own process
  group (``_child``).

A process that leaves the group (``setsid``, a daemon) escapes all three: this keeps the server responsive, it
is no sandbox. Each job has a temporary directory (its request, its answer, its progress), removed when the job
ends or the server stops.
"""

from __future__ import annotations

import atexit
import contextlib
import json
import os
import shutil
import signal
import subprocess
import sys
import tempfile
import threading
import time
from collections.abc import Callable
from pathlib import Path
from typing import IO, Any

from ._results import run_error

__all__ = [
    "GRACE_SECONDS",
    "SWEEP_STOPPED",
    "Job",
    "default_jobs",
    "failure",
    "kill_all",
    "pid_alive",
    "start_run",
    "wait_for",
]

_jobs: set[Job] = set()
# Reentrant: kill_all also runs from a signal handler, which may interrupt the main thread holding it.
_jobs_lock = threading.RLock()
# What a failed child's output tells the server (its last bytes), at most.
OUTPUT_TAIL = 4000
MAX_ANSWER_BYTES = 16 * 1024 * 1024
# How long past its time limit a run is killed, at least (see start_run).
GRACE_SECONDS = 15.0
# A run without a time limit is stopped after this at the latest.
NO_LIMIT_SECONDS = 7 * 24 * 3600.0
# Why the runs of a sweep that is stopped are killed: they end canceled, not with an error.
SWEEP_STOPPED = "its sweep was cancelled"


def default_jobs() -> int:
    """Half the machine's CPUs, at least one: how many runs of sweeps go at once by default."""
    return max(1, (os.cpu_count() or 2) // 2)


def _child_env() -> dict[str, str]:
    env = dict(os.environ)
    # The same hashing everywhere, as Chaox's run pods use (set orders of strings repeat between runs).
    env["PYTHONHASHSEED"] = "0"
    env["PYTHONDONTWRITEBYTECODE"] = "1"
    env.pop("PYTHONSTARTUP", None)
    return env


def _read_answer(path: Path) -> Any:
    """The child's answer (JSON), or None. It comes from the process user code ran in: capped, never trusted."""
    try:
        if path.is_symlink() or path.stat().st_size > MAX_ANSWER_BYTES:
            return None
        return json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError, RecursionError):
        return None


class Job:
    """One child process, given ``request`` (a JSON object). ``done`` is set once it has exited (or been killed),
    its group is gone and ``answer`` holds what it wrote (or None)."""

    def __init__(
        self,
        request: dict[str, Any],
        *,
        timeout: float,
        cwd: Path | None = None,
        on_exit: Callable[[Job], None] | None = None,
    ):
        self.timeout = timeout
        self._on_exit = on_exit
        self.started = time.monotonic()
        self.killed: str | None = None  # why the server killed it, if it did
        self.returncode: int | None = None
        self.answer: Any = None
        self.done = threading.Event()
        self.temp = Path(tempfile.mkdtemp(prefix="chaox-mcp-"))
        self.progress = self.temp / "progress.json"
        request = {**request, "result": str(self.temp / "result.json"), "progress": str(self.progress)}
        (self.temp / "request.json").write_text(json.dumps(request, ensure_ascii=False), encoding="utf-8")
        # The child's stdout and stderr (closed with the job); only its tail is read, for errors.
        self._output: IO[bytes] = tempfile.TemporaryFile()  # noqa: SIM115
        argv = [sys.executable, "-P", "-m", "chaox._child", str(self.temp / "request.json")]
        options: dict[str, Any] = {}
        self._lifeline: int | None = None
        if os.name == "posix":
            options["start_new_session"] = True  # its own session and process group, to kill as one
            lifeline, self._lifeline = os.pipe()
            options["pass_fds"] = (lifeline,)
            argv += ["--lifeline", str(lifeline)]
        else:  # pragma: no cover - Windows
            options["creationflags"] = subprocess.CREATE_NEW_PROCESS_GROUP
        try:
            self._process = subprocess.Popen(
                argv,
                cwd=cwd or self.temp,
                env=_child_env(),
                stdin=subprocess.DEVNULL,
                stdout=self._output,
                stderr=subprocess.STDOUT,
                **options,
            )
        except BaseException:
            self._close()
            raise
        finally:
            if os.name == "posix":
                os.close(lifeline)  # only the child holds the read end
        with _jobs_lock:
            _jobs.add(self)
        threading.Thread(target=self._watch, name=f"chaox-job-{self._process.pid}", daemon=True).start()

    @property
    def pid(self) -> int:
        return self._process.pid

    @property
    def running(self) -> bool:
        return not self.done.is_set()

    def _watch(self) -> None:
        try:
            remaining = self.timeout - (time.monotonic() - self.started)
            if not _wait_unreaped(self._process, max(remaining, 0.0)):
                self.kill(f"it ran longer than {self.timeout:g} s")
            # The group may outlive the child (user code can start processes): kill what's left, then reap.
            _kill_group(self._process)
            self.returncode = self._process.wait()
            self.answer = _read_answer(self.temp / "result.json")
        finally:
            with _jobs_lock:
                _jobs.discard(self)
            try:
                if self._on_exit is not None:
                    self._on_exit(self)
            finally:
                self._close()
                self.done.set()

    def _close(self) -> None:
        if self._lifeline is not None:
            with contextlib.suppress(OSError):
                os.close(self._lifeline)
            self._lifeline = None
        shutil.rmtree(self.temp, ignore_errors=True)

    def kill(self, reason: str) -> None:
        if self.killed is None:
            self.killed = reason
        _kill_group(self._process)

    async def wait(self, seconds: float) -> bool:
        """Waits up to ``seconds`` for the job to end; True if it has."""
        return await wait_for(self.done, seconds)

    def output_tail(self) -> str:
        """The end of what the child printed (for errors in chaox itself; user output is in its logs)."""
        try:
            self._output.seek(0, os.SEEK_END)
            size = self._output.tell()
            self._output.seek(max(0, size - OUTPUT_TAIL))
            return self._output.read().decode("utf-8", "replace").strip()
        except (OSError, ValueError):
            return ""


async def wait_for(event: threading.Event, seconds: float) -> bool:
    """Waits up to ``seconds`` for a thread to set ``event``; True if it has."""
    import anyio

    deadline = time.monotonic() + seconds
    while not event.is_set():
        left = deadline - time.monotonic()
        if left <= 0:
            return False
        await anyio.sleep(min(0.05, left))
    return True


def start_run(
    directory: Path,
    code: str,
    *,
    params: dict[str, Any] | None,
    seed: int,
    steps: int | None,
    dt: float | None,
    time_limit: float | None,
    on_exit: Callable[[Job], None],
    filename: str = "sim.py",
    data_dir: Path | None = None,
    grace_seconds: float = GRACE_SECONDS,
    changes: list[dict[str, Any]] | None = None,
) -> Job:
    """Starts a run in a child process that writes its recording to ``directory``. Its time limit is checked between
    steps, so a step that never returns is stopped a little later: ``grace_seconds`` and 5% of the limit."""
    request = {
        "op": "run",
        "code": code,
        "params": params or None,
        "changes": changes or None,
        "seed": seed,
        "steps": steps,
        "dt": dt,
        "time_limit": time_limit,
        "directory": str(directory.resolve()),
        "filename": filename,
        "data_dir": str(data_dir.resolve()) if data_dir is not None else None,
    }
    timeout = time_limit * 1.05 + grace_seconds if time_limit else NO_LIMIT_SECONDS
    return Job(request, cwd=directory, timeout=timeout, on_exit=on_exit)


def failure(job: Job) -> tuple[str, dict[str, Any]]:
    """How a run that left no recording ended: its status and its error."""
    answer = job.answer if isinstance(job.answer, dict) else {}
    if (error := run_error(answer.get("error"))) is not None:
        return "failed", error
    if job.killed == SWEEP_STOPPED:
        return "canceled", {"message": "The run was cancelled with its sweep."}
    if job.killed:
        return "error", {"message": f"The run was stopped: {job.killed}."}
    message = f"The run's process ended (exit code {job.returncode}) without writing its recording."
    if tail := job.output_tail():
        message += f" Its output ended with: {tail[-1500:]}"
    return "error", {"message": message}


def _wait_unreaped(process: subprocess.Popen, timeout: float) -> bool:
    """Waits for the child to exit without reaping it, so its pid (the group's id) can't be reused before the
    group is killed and, on Windows, its process tree can still be found. False if it's still running after
    ``timeout``."""
    if os.name != "posix":  # pragma: no cover - Windows: wait on the process handle; Popen reaps it later
        import _winapi

        handle = getattr(process, "_handle", None)
        if handle is None:
            try:
                process.wait(timeout)
                return True
            except subprocess.TimeoutExpired:
                return False
        return _winapi.WaitForSingleObject(handle, int(timeout * 1000)) == _winapi.WAIT_OBJECT_0
    if not hasattr(os, "waitid"):  # macOS before Python 3.13: wait and reap (the group is killed right after)
        try:
            process.wait(timeout)
            return True
        except subprocess.TimeoutExpired:
            return False
    deadline = time.monotonic() + timeout
    while True:
        try:
            info = os.waitid(os.P_PID, process.pid, os.WEXITED | os.WNOHANG | os.WNOWAIT)
        except ChildProcessError:  # already reaped
            return True
        if info is not None:
            return True
        if time.monotonic() >= deadline:
            return False
        time.sleep(0.02)


def _kill_group(process: subprocess.Popen) -> None:
    if os.name == "posix":
        with contextlib.suppress(ProcessLookupError, PermissionError):
            os.killpg(process.pid, signal.SIGKILL)
    else:  # pragma: no cover - Windows: the child and everything it started, while the tree can be found
        subprocess.run(["taskkill", "/F", "/T", "/PID", str(process.pid)], capture_output=True, check=False)


def pid_alive(pid: Any) -> bool:
    """Whether a process with this id exists (without signalling it)."""
    if not isinstance(pid, int) or isinstance(pid, bool) or pid <= 0:
        return False
    if os.name != "posix":  # pragma: no cover - Windows (os.kill would terminate it)
        import ctypes

        kernel32 = ctypes.windll.kernel32
        handle = kernel32.OpenProcess(0x00100000, False, pid)  # SYNCHRONIZE
        if not handle:
            return False
        try:
            return kernel32.WaitForSingleObject(handle, 0) == 0x102  # WAIT_TIMEOUT: still running
        finally:
            kernel32.CloseHandle(handle)
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    return True


def kill_all(reason: str = "the server exited") -> None:
    """Kills every child still running and removes their temporary directories (the server is stopping)."""
    with _jobs_lock:
        jobs = list(_jobs)
    for job in jobs:
        job.kill(reason)
    for job in jobs:
        shutil.rmtree(job.temp, ignore_errors=True)


atexit.register(kill_all)
