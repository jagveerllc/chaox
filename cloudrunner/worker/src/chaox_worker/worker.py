"""The run worker: one task's supervisor, between the cloudrunner and the simulation process.

It holds the task's token, so the user's code never runs in this process: the simulation runs in a child process
(``chaox_worker.child``) started with an environment built from scratch, and this process is non-dumpable on Linux
(from its first instruction, ``_protect``), so the child can't read the token from ``/proc/<pid>/environ`` or memory.
The process executor hands the token on stdin, not in the environment. The worker enforces the hard time limit (a
step that never returns), notices a simulation killed by the kernel (usually out of memory), and uploads only the C4
files of the recording, read without following anything the simulation may have planted (``files``). A run's
``cx.llm()`` calls come to the worker over a socket it hands the child (``llm.Bridge``), and go on to the cloudrunner
with the token; the child gets the answers, never the token. A task's data files (C16) are fetched by the worker before
the child exists, checked against their sizes and sha256, and handed over read-only as the child's ``data_dir``.
"""

from __future__ import annotations

import collections
import json
import os
import re
import signal
import socket
import subprocess
import sys
import tempfile
import threading
import time
from pathlib import Path
from typing import Any
from urllib.parse import urlparse

from . import files
from ._protect import adopt_orphans, make_non_dumpable
from .client import Client, WorkerError
from .llm import Bridge

EXIT_OK, EXIT_FAILED, EXIT_PARAMS, EXIT_INTERNAL = 0, 1, 2, 3
# What the executor stops a task with (see watch_stop_signals).
STOP_SIGNALS = frozenset({signal.SIGTERM, signal.SIGINT})
MAX_RESULT_BYTES = 2 << 20  # the child's result.json (a check's C5 result included)
# C16 data file names (fullmatch: no trailing line feed); never "." or "..", never a path.
DATA_NAME = re.compile(r"[A-Za-z0-9][A-Za-z0-9._-]{0,99}")
SHA256 = re.compile(r"[0-9a-f]{64}")
DATA_DIR = "data"
# A data file is created, never opened: no file of that name, no link followed.
_NEW_FILE = os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_CLOEXEC", 0)


class DataError(Exception):
    """A data file couldn't be fetched, or isn't what the input says it is."""


def time_limit_grace(limit: float) -> float:
    """How long past its time limit a step or summary() may run before it is killed (the cloudrunner uses the same)."""
    return min(max(limit / 10, 5.0), 60.0)


__all__ = ["Worker", "child_env", "main", "make_non_dumpable", "time_limit_grace", "watch_stop_signals"]


def child_env(spec: dict[str, Any], workspace: Path) -> dict[str, str]:
    """The simulation's whole environment: no token, no cloudrunner address, nothing inherited but PATH and TMPDIR."""
    threads = str(max(1, int(spec.get("cpuMillicores") or 1000) // 1000))
    home = workspace / "home"
    home.mkdir(exist_ok=True)
    env = {
        "PATH": os.environ.get("PATH", "/usr/local/bin:/usr/bin:/bin"),
        "HOME": str(home),
        "TMPDIR": os.environ.get("TMPDIR", tempfile.gettempdir()),
        "LANG": "C.UTF-8",
        # Same source, parameters and seed give the same run: no per-process hash randomisation.
        "PYTHONHASHSEED": "0",
        "PYTHONDONTWRITEBYTECODE": "1",
        "PYTHONUNBUFFERED": "1",
    }
    # BLAS and OpenMP pools sized to the task's CPU, not the node's.
    for name in ("OPENBLAS_NUM_THREADS", "OMP_NUM_THREADS", "MKL_NUM_THREADS", "NUMEXPR_NUM_THREADS"):
        env[name] = threads
    return env


def stop_group(proc: subprocess.Popen[bytes]) -> None:
    """Stop the whole child process group, even if its leader has already exited."""
    try:
        os.killpg(proc.pid, signal.SIGKILL)
    except ProcessLookupError:
        pass


def stop_descendants(patience: float = 5.0) -> None:
    """Stops whatever the simulation started and left behind, also in a session of its own, which ``stop_group`` doesn't
    reach, and waits until it is gone: from then on nothing changes the recording or uses the task's CPU.

    Only for a process whose every child is the simulation's (``main``): it stops and collects all of them."""
    deadline = time.monotonic() + patience
    while True:
        try:
            if os.getpid() == 1:
                # The container's own PID namespace: everything in it at once, so a process can't fork its way out.
                os.kill(-1, signal.SIGKILL)
            else:
                for pid in _children():
                    os.kill(pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
        try:
            while os.waitpid(-1, os.WNOHANG)[0]:
                pass
        except ChildProcessError:
            return  # none left
        if time.monotonic() > deadline:
            print("chaox-worker: processes of the simulation are still running", file=sys.stderr)
            return
        time.sleep(0.01)


def _children() -> list[int]:
    """This process's children, those it adopted included (``_protect.adopt_orphans``)."""
    found = []
    for stat in Path("/proc").glob("[0-9]*/stat"):
        try:
            # pid (name) state ppid ...: a name can hold anything, a closing parenthesis too.
            parent = int(stat.read_bytes().rpartition(b")")[2].split()[1])
        except (OSError, IndexError, ValueError):
            continue  # gone
        if parent == os.getpid():
            found.append(int(stat.parent.name))
    return found


class Tail:
    """Keeps the last bytes of the simulation's output, for error messages; the rest is dropped."""

    def __init__(self, limit: int = 16 << 10) -> None:
        self._chunks: collections.deque[bytes] = collections.deque()
        self._size = 0
        self._limit = limit

    def feed(self, stream: Any) -> None:
        for chunk in iter(lambda: stream.read1(8192), b""):
            self._chunks.append(chunk)
            self._size += len(chunk)
            while self._size > self._limit and len(self._chunks) > 1:
                self._size -= len(self._chunks.popleft())

    def text(self, max_chars: int = 2000) -> str:
        return b"".join(self._chunks).decode("utf-8", "replace")[-max_chars:].strip()


class Worker:
    def __init__(
        self, client: Client, workspace: Path, *, result_file: str | None = None, owns_children: bool = False
    ) -> None:
        self.client = client
        self.owns_children = owns_children  # this process has no children but the simulation's
        self.workspace = workspace
        # Taken before the simulation exists: what it later renames or replaces doesn't move this.
        self.ws_fd = files.open_dir(str(workspace))
        self.result_file = result_file
        self.stopping = False
        self.proc: subprocess.Popen[bytes] | None = None
        self.bridge: Bridge | None = None
        self.steps = 0
        # The child said the simulation's code is about to run (child.Progress.started): an end after that without a
        # usable recording is the simulation's doing, charged like any run ("exited", "killed"), and one before it the
        # image's or the worker's ("internal").
        self.started = False
        self._stop = threading.Event()
        self.now = time.monotonic

    # --- Supervision -------------------------------------------------------------------------------------------

    def on_signal(self, signum: int, _frame: Any) -> None:
        """SIGTERM (the Job was deleted, or the run cancelled): stop the simulation and leave."""
        self.stopping = True
        self._stop.set()
        if self.proc and self.proc.poll() is None:
            stop_group(self.proc)

    def stopped(self, code: int | None) -> bool:
        """Whether the executor stopped the task. The process executor signals the task's whole process group, so the
        simulation may die of the stop signal just before the worker hears of it: then wait a moment for it."""
        if code is not None and -code in STOP_SIGNALS:
            self._stop.wait(0.5)
        return self.stopping

    def spawn(self, mode: str, spec: dict[str, Any]) -> tuple[subprocess.Popen[bytes], int, Tail]:
        spec_path = self.workspace / "input.json"
        out_dir = self.workspace / "out"
        result_path = self.workspace / "result.json"
        os.mkdir("out", 0o700, dir_fd=self.ws_fd)
        fd = os.open("input.json", os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600, dir_fd=self.ws_fd)
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            json.dump(spec, f)
        read_fd, write_fd = os.pipe()
        cmd = [
            sys.executable,
            "-s",
            "-P",
            "-m",
            "chaox_worker.child",
            mode,
            str(spec_path),
            str(out_dir),
            str(result_path),
            str(write_fd),
        ]
        inherited = [write_fd]
        # A run's cx.llm() calls: the child's end of a socket pair. (A check never calls a model.)
        ours = theirs = None
        if mode == "run":
            ours, theirs = socket.socketpair()
            cmd.append(str(theirs.fileno()))
            inherited.append(theirs.fileno())
        try:
            proc = subprocess.Popen(  # noqa: S603
                cmd,
                cwd=self.workspace,
                env={**child_env(spec, self.workspace), "CHAOX_WORKER_PID": str(os.getpid())},
                stdin=subprocess.DEVNULL,
                stdout=subprocess.PIPE,
                stderr=subprocess.STDOUT,
                pass_fds=tuple(inherited),
                start_new_session=True,
            )
        finally:
            os.close(write_fd)
            if theirs is not None:
                theirs.close()
        if ours is not None:
            self.bridge = Bridge(ours, self.client.llm).start()
        self.proc = proc
        tail = Tail()
        threading.Thread(target=tail.feed, args=(proc.stdout,), daemon=True).start()
        return proc, read_fd, tail

    def supervise(self, proc: subprocess.Popen[bytes], read_fd: int, hard_limit: float, report: bool) -> str | None:
        """Wait for the simulation; forward progress; kill it past hard_limit. Returns "time_limit" when killed."""
        latest = [0]

        def read_progress() -> None:
            try:
                consume_progress()
            finally:
                os.close(read_fd)

        def consume_progress() -> None:
            buf = b""
            while chunk := os.read(read_fd, 4096):
                buf = (buf + chunk)[-4096:]
                *lines, buf = buf.split(b"\n")
                if b"started" in lines:
                    self.started = True
                for line in reversed(lines):
                    if line.strip().isdigit():
                        latest[0] = max(latest[0], int(line))
                        break

        reader = threading.Thread(target=read_progress, daemon=True)
        reader.start()
        deadline = self.now() + hard_limit
        sent, sent_at = 0, 0.0
        killed = None
        while True:
            try:
                proc.wait(timeout=0.25)
                break
            except subprocess.TimeoutExpired:
                pass
            if self.stopping:
                stop_group(proc)
            elif self.now() > deadline:
                killed = "time_limit"
                stop_group(proc)
            elif report and latest[0] != sent and self.now() - sent_at >= 1.0:
                sent, sent_at = latest[0], self.now()
                try:
                    self.client.progress(sent)
                except WorkerError as e:
                    print(f"chaox-worker: progress: {e}", file=sys.stderr)
        # Descendants can outlive the leader and keep writing to out/ or holding the pipes open.
        stop_group(proc)
        if self.owns_children:
            stop_descendants()
        self.proc = None
        reader.join(timeout=2)
        if self.bridge is not None:
            self.bridge.close()
        self.steps = latest[0]
        if report and self.steps != sent and killed is None and not self.stopping:
            try:
                self.client.progress(self.steps)
            except WorkerError:
                pass
        return killed

    # --- Tasks -------------------------------------------------------------------------------------------------

    def read_result(self) -> bytes | None:
        """The child's result.json, if it is a regular file of at most MAX_RESULT_BYTES."""
        try:
            f = files.open_regular("result.json", self.ws_fd, MAX_RESULT_BYTES)
        except OSError:
            return None
        try:
            return f.read_all()
        finally:
            f.close()

    def run_check(self, spec: dict[str, Any]) -> int:
        proc, read_fd, tail = self.spawn("check", spec)
        # A check's whole limit covers import, setup and one step.
        killed = self.supervise(proc, read_fd, float(spec["timeLimitSeconds"]), report=False)
        if self.stopped(proc.returncode):
            return 143
        code = proc.returncode
        data = self.read_result() if killed is None and code == EXIT_OK else None
        if data is not None:
            try:
                json.dumps(json.loads(data), allow_nan=False)
            except (ValueError, RecursionError):
                return self.finish(EXIT_INTERNAL, reason=self.ended(), message="the check result is not JSON")
            self.client.check_result(data)
            return self.finish(EXIT_OK)
        return self.finish_abnormal(code, killed, tail)

    def run_run(self, spec: dict[str, Any]) -> int:
        proc, read_fd, tail = self.spawn("run", spec)
        limit = float(spec["timeLimitSeconds"])
        killed = self.supervise(proc, read_fd, limit + time_limit_grace(limit), report=True)
        if self.stopped(proc.returncode):
            return 143
        code = proc.returncode
        if killed is not None or code is None or code < 0 or code == EXIT_INTERNAL:
            return self.finish_abnormal(code, killed, tail)
        result = parse_result(self.read_result())
        error = result.get("error") if isinstance(result.get("error"), dict) else None
        if code == EXIT_PARAMS:
            # Refused parameters: nothing ran, nothing is uploaded. Without the error, it wasn't chaox that exited 2.
            if error is not None:
                return self.finish(EXIT_PARAMS, error=error)
            return self.finish(
                EXIT_INTERNAL,
                reason=self.ended(),
                message=f"the simulation exited with code {code} without a recording" + tail_note(tail),
            )
        if not self.has_recording():
            if error is not None:  # failed before it recorded anything
                return self.finish(code, error=error)
            # Its code exited mid-run, or removed its own recording.
            return self.finish(
                EXIT_INTERNAL,
                reason=self.ended(),
                message=f"the simulation exited with code {code} without a recording" + tail_note(tail),
            )
        out_fd = files.open_dir("out", self.ws_fd)
        try:
            return self.upload_recording(out_fd, code, spec)
        finally:
            os.close(out_fd)

    def has_recording(self) -> bool:
        """out/run.json exists (whatever it is; upload_recording checks it is a regular file)."""
        try:
            out_fd = files.open_dir("out", self.ws_fd)
        except OSError:
            return False
        try:
            return files.RUN_JSON in os.listdir(out_fd)
        finally:
            os.close(out_fd)

    def upload_recording(self, out_fd: int, code: int, spec: dict[str, Any]) -> int:
        try:
            recording = files.recording_files(out_fd)
        except FileNotFoundError:
            return self.finish(EXIT_INTERNAL, reason=self.ended(), message="the simulation exited without a recording")
        except OSError as e:
            # A recording file is a link, FIFO or device: the simulation tampered with it.
            return self.finish(EXIT_INTERNAL, reason=self.ended(), message=f"the recording is not usable: {e}")
        try:
            total = sum(f.size for f in recording)
            max_bytes = int(spec.get("maxOutputBytes") or 0)
            if max_bytes and total > max_bytes:
                return self.finish(
                    EXIT_INTERNAL,
                    reason="output_limit",
                    message=f"the recording is {total >> 20} MB; the limit is {max_bytes >> 20} MB",
                )
            # Checked here as well: the cloudrunner refuses a file before it reads it, and a large one's upload may
            # then end in a broken connection instead of its answer.
            for f in recording:
                limit = files.file_limit(f.name)
                if limit is not None and f.size > limit:
                    return self.finish(
                        EXIT_INTERNAL,
                        reason="output_limit",
                        message=f"{f.name} is {f.size / (1 << 20):.1f} MB; it may be at most {limit >> 20} MB",
                    )
            for f in recording:
                try:
                    self.client.upload(f.name, f.reader(), f.size)
                except WorkerError as e:
                    # Refused for what it is, not lost: the cloudrunner still listens, and says why.
                    if e.status == 413:
                        return self.finish(EXIT_INTERNAL, reason="output_limit", message=e.detail)
                    if e.status in (400, 422):
                        return self.finish(
                            EXIT_INTERNAL, reason=self.ended(), message=f"the recording was refused: {e.detail}"
                        )
                    raise
        finally:
            for f in recording:
                f.close()
        return self.finish(code)

    def ended(self) -> str:
        """The reason for an end without a usable recording: "exited" (the simulation's doing, charged) once its code
        had started, "internal" (the image's or the worker's) before."""
        return "exited" if self.started else "internal"

    def finish_abnormal(self, code: int | None, killed: str | None, tail: Tail) -> int:
        if killed == "time_limit":
            message = "a step or summary() ran past the time limit"
            return self.finish(EXIT_INTERNAL, reason="time_limit", message=message)
        if code is not None and code < 0:
            # Any signal once its code runs (it can kill itself; a crash in a library it called is a SIGSEGV), and
            # SIGKILL always: out of memory, at the run's own memory limit.
            if self.started or -code == signal.SIGKILL:
                return self.finish(EXIT_INTERNAL, reason="killed", signal=-code, message=f"killed by signal {-code}")
            return self.finish(
                EXIT_INTERNAL,
                reason="internal",
                message=f"the runtime was killed by signal {-code} before the simulation started"
                + last_line_note(tail),
            )
        if code == EXIT_INTERNAL:
            # chaox itself failed (a traceback's last line says what). Once the simulation's code had started, its
            # code may be why (a summary() that returns NaN, or os._exit(3)), so it counts as the simulation's.
            return self.finish(EXIT_INTERNAL, reason=self.ended(), message="the runtime failed" + last_line_note(tail))
        return self.finish(
            EXIT_INTERNAL,
            reason=self.ended(),
            message=f"the simulation process exited with code {code}" + tail_note(tail),
        )

    def write_note(self, note: str) -> None:
        if not self.result_file:
            return
        path = Path(self.result_file)
        try:
            if path.parent == self.workspace:
                # Never reopen a simulation-supplied file, including hard links or a renamed workspace.
                fd = os.open(path.name, _NEW_FILE, 0o600, dir_fd=self.ws_fd)
            else:
                # Kubernetes mounts /dev/termination-log as a pre-existing file outside the workspace.
                fd = os.open(path, os.O_WRONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CREAT | os.O_TRUNC, 0o600)
            with os.fdopen(fd, "w", encoding="utf-8") as out:
                out.write(note[:2000] + "\n")
        except OSError:
            pass  # The termination note is best-effort.

    def finish(self, code: int, **fields: Any) -> int:
        payload = {"exitCode": code, **{k: v for k, v in fields.items() if v is not None}}
        if code != EXIT_OK and self.result_file:
            note = fields.get("message") or (fields.get("error") or {}).get("message") or f"exit code {code}"
            self.write_note(str(note))
        try:
            self.client.finish(payload)
        except (WorkerError, RecursionError) as e:
            # The simulation runs in the process that wrote its error, so it can be anything: not JSON (a NaN), too
            # large, nested too deeply. The cloudrunner must still hear how the run ended, or it isn't charged.
            if "error" not in payload or (isinstance(e, WorkerError) and e.status not in (400, 413)):
                raise
            return self.finish(EXIT_INTERNAL, reason=self.ended(), message="the simulation's error is not readable")
        return code

    # --- Data files (C16) ---------------------------------------------------------------------------------------

    def fetch_data(self, listed: list[Any]) -> str:
        """Fetches the task's data files into a fresh workspace/data/, before the simulation exists: each opened
        O_EXCL|O_NOFOLLOW under the directory's descriptor, checked against its size and sha256, and made read-only,
        then the directory too. Returns its path, the simulation's data_dir."""
        os.mkdir(DATA_DIR, 0o700, dir_fd=self.ws_fd)
        data_fd = files.open_dir(DATA_DIR, self.ws_fd)
        try:
            seen: set[str] = set()
            for item in listed:
                name, size, sha = _data_entry(item)
                if name in seen:
                    raise DataError(f"data file {name!r} is listed twice")
                seen.add(name)
                fd = os.open(name, _NEW_FILE, 0o600, dir_fd=data_fd)
                with os.fdopen(fd, "wb") as out:
                    try:
                        digest = self.client.data(name, out, size)
                    except (WorkerError, OSError) as e:
                        why = self.client.redact(str(e))
                        raise DataError(f"data file {name!r} could not be fetched: {why}") from None
                    if digest != sha:
                        raise DataError(f"data file {name!r} doesn't match its sha256 (it changed in storage)")
                    out.flush()
                    os.fchmod(out.fileno(), 0o444)
            os.fchmod(data_fd, 0o555)
        finally:
            os.close(data_fd)
        return str(self.workspace / DATA_DIR)

    def run(self) -> int:
        spec = self.client.input()
        listed = spec.pop("data", None) or []
        if listed:
            try:
                spec["dataDir"] = self.fetch_data(listed)
            except DataError as e:
                return self.finish(EXIT_INTERNAL, reason="internal", message=str(e))
        if spec.get("kind") == "check":
            return self.run_check(spec)
        return self.run_run(spec)


def _data_entry(item: Any) -> tuple[str, int, str]:
    """A data file of the input: a valid name (never a path), a size and a lowercase hex sha256."""
    if not isinstance(item, dict):
        raise DataError("a data file in the input is not an object")
    name, size, sha = item.get("name"), item.get("size"), item.get("sha256")
    if not isinstance(name, str) or not DATA_NAME.fullmatch(name) or name.endswith("."):
        raise DataError(f"{name!r} is not a valid data file name")
    if isinstance(size, bool) or not isinstance(size, int) or size < 0:
        raise DataError(f"data file {name!r} has no valid size")
    if not isinstance(sha, str) or not SHA256.fullmatch(sha):
        raise DataError(f"data file {name!r} has no valid sha256")
    return name, size, sha


def parse_result(data: bytes | None) -> dict[str, Any]:
    try:
        value = json.loads(data or b"{}")
    except (ValueError, RecursionError):
        return {}
    return value if isinstance(value, dict) else {}


def last_line_note(tail: Tail) -> str:
    lines = [line for line in tail.text(4000).splitlines() if line.strip()]
    return f": {lines[-1].strip()[:500]}" if lines else ""


def tail_note(tail: Tail) -> str:
    text = tail.text(500)
    return f": {text}" if text else ""


def read_token() -> str:
    """The task's token: CHAOX_TOKEN (Kubernetes, where the pod is the task's own), or the first line of stdin (the
    process executor writes it there once this process is non-dumpable, so it is never in any environment; see
    ``_protect.make_non_dumpable`` for what that doesn't cover)."""
    token = os.environ.pop("CHAOX_TOKEN", "")
    if token:
        return token
    try:
        line = sys.stdin.buffer.readline(256)
    except (OSError, ValueError):
        return ""
    finally:
        try:
            sys.stdin.close()
        except OSError:
            pass
    return line.decode("ascii", "replace").strip()


def main() -> int:
    make_non_dumpable()  # again, for callers that skip __main__
    url = os.environ.pop("CHAOX_RUNNER_URL", "")
    task = os.environ.pop("CHAOX_TASK", "")
    token = read_token()
    result_file = os.environ.get("RESULT_FILE")
    if not (url and task and token) or urlparse(url).scheme not in ("http", "https"):
        print(
            "chaox-worker: CHAOX_RUNNER_URL (http or https), CHAOX_TASK and CHAOX_TOKEN are required", file=sys.stderr
        )
        return EXIT_INTERNAL
    if os.getpid() != 1:  # PID 1 of a container gets them anyway
        adopt_orphans()
    workspace = Path(os.environ.get("WORKSPACE") or tempfile.mkdtemp(prefix="chaox-worker-"))
    worker = Worker(Client(url, task, token), workspace, result_file=result_file, owns_children=True)
    watch_stop_signals(worker)
    try:
        return worker.run()
    except WorkerError as e:
        # The cloudrunner can't be reached or refused the token: nothing to report to.
        print(f"chaox-worker: {e}", file=sys.stderr)
        worker.write_note(f"lost contact with the cloudrunner: {e}")
        return EXIT_INTERNAL


def watch_stop_signals(worker: Worker) -> None:
    """Stops the worker (``Worker.on_signal``) on SIGTERM or SIGINT from the executor: the Job was deleted, the run
    cancelled, the cloudrunner stopped.

    The simulation runs as the same user, and in Kubernetes the worker is PID 1 of its container, so the simulation
    could send them too, and end its run as if the platform had stopped it (which isn't charged). On Linux the sender
    is known (``sigwaitinfo``): a stop signal from outside the task's processes (pid 0: the kubelet, through the
    container runtime) or from the worker's parent (the process executor) stops it, and one from anyone else (the
    simulation, or a process it started) is ignored. Elsewhere every one counts. Called before any thread starts, so
    every thread has the signals blocked (the simulation unblocks them, ``child.limit_child``)."""
    if not hasattr(signal, "sigwaitinfo"):
        for signum in STOP_SIGNALS:
            signal.signal(signum, worker.on_signal)
        return
    signal.pthread_sigmask(signal.SIG_BLOCK, STOP_SIGNALS)
    parent = os.getppid()

    def wait() -> None:
        while True:
            info = signal.sigwaitinfo(STOP_SIGNALS)
            if info.si_pid in (0, parent):
                worker.on_signal(info.si_signo, None)
            else:
                print(f"chaox-worker: ignored signal {info.si_signo} from process {info.si_pid}", file=sys.stderr)

    threading.Thread(target=wait, name="stop-signals", daemon=True).start()
