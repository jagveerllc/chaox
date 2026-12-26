"""Runs generated code, and the tools that read it, in subprocesses: never in the harness process.

Commands don't start from the harness. A **sandbox host** does: a separate process the harness starts with
an environment that never had an API key, and that sandboxes are children of. The harness sends it commands
over a pipe. Each command runs:

- in its own working directory, which is also its ``HOME`` and ``TMPDIR``;
- with a minimal environment (no keys);
- under a wall-clock timeout; when it ends, its whole process group is killed, and so is any process that
  left the group (``setsid``) but still carries the command's marker in its environment;
- with CPU-time, file-size and core-dump limits (``chaox_eval._limits``), plus an address-space limit on
  Linux;
- where the OS allows it:
  - macOS (``sandbox-exec``): no network, no writes outside its directory, no reading files under the
    user's home except the directories it needs (the eval, the runtime and their Pythons);
  - Linux (``unshare``): its own network namespace (no network) and its own PID namespace with its own
    ``/proc``, so it can't see the harness's environment or any other process.

What remains (see the README, "Sandbox"): on macOS a process can still read the starting environment of
other processes of the same user (``sysctl KERN_PROCARGS2``, which ``sandbox-exec`` can't deny), so a key
exported in the shell that starts the eval is readable, though there is no network to send it on and
everything the harness stores or feeds back is redacted. ``--key-command`` keeps keys out of every
environment. Without OS isolation (``none``), the harness refuses real providers unless told otherwise.
"""

from __future__ import annotations

import atexit
import contextlib
import json
import math
import os
import shutil
import signal
import subprocess
import sys
import tempfile
import threading
import time
import uuid
from collections.abc import Iterable
from dataclasses import asdict, dataclass
from pathlib import Path
from typing import IO, Any

TAIL_BYTES = 64 * 1024
LINUX_ISOLATION = ["unshare", "--user", "--map-root-user", "--net", "--pid", "--fork", "--mount-proc", "--kill-child"]


@dataclass
class ProcResult:
    returncode: int | None
    stdout: str
    stderr: str
    timed_out: bool
    seconds: float

    @property
    def ok(self) -> bool:
        return self.returncode == 0 and not self.timed_out


def _tail(path: Path) -> str:
    try:
        with path.open("rb") as f:
            f.seek(0, os.SEEK_END)
            size = f.tell()
            f.seek(max(0, size - TAIL_BYTES))
            data = f.read()
    except OSError:
        return ""
    text = data.decode("utf-8", errors="replace")
    return text if size <= TAIL_BYTES else "[...]\n" + text


def _probe(cmd: list[str]) -> bool:
    try:
        return subprocess.run(cmd, capture_output=True, timeout=10).returncode == 0
    except (OSError, subprocess.SubprocessError):
        return False


def detect_isolation() -> str:
    """``sandbox-exec`` (macOS), ``unshare`` (Linux with unprivileged user namespaces) or ``none``."""
    if sys.platform == "darwin" and Path("/usr/bin/sandbox-exec").exists():
        if _probe(["/usr/bin/sandbox-exec", "-p", "(version 1)(allow default)", "/usr/bin/true"]):
            return "sandbox-exec"
    if sys.platform.startswith("linux") and shutil.which("unshare"):
        if _probe([*LINUX_ISOLATION, "true"]):
            return "unshare"
    return "none"


def python_roots(executable: str | Path) -> list[Path]:
    """The directories a Python (or a venv's) executable needs to read: the venv and its base installation."""
    exe = Path(executable)
    roots = [exe.parent.parent]
    cfg = exe.parent.parent / "pyvenv.cfg"
    if cfg.exists():
        for line in cfg.read_text(encoding="utf-8").splitlines():
            key, _, value = line.partition("=")
            if key.strip() == "home" and value.strip():
                home = Path(value.strip())
                roots += [home.parent, home.resolve().parent]
    roots.append(exe.resolve().parent.parent)
    return list(dict.fromkeys(roots))


def _sb_quote(path: Path | str) -> str:
    return '"' + str(path).replace("\\", "\\\\").replace('"', '\\"') + '"'


def macos_profile(cwd: Path, home: Path, readable: Iterable[Path]) -> str:
    allowed = " ".join(f"(subpath {_sb_quote(p)})" for p in [cwd, *readable])
    return (
        "(version 1)(allow default)(deny network*)(deny file-write*)"
        f'(allow file-write* (subpath {_sb_quote(cwd)}) (literal "/dev/null") (literal "/dev/zero")'
        ' (regex #"^/dev/fd/") (regex #"^/dev/tty"))'
        f"(deny file-read-data (subpath {_sb_quote(home)}))(allow file-read-data {allowed})"
    )


def environment(cwd: Path, cmd: list[str], marker: str = "") -> dict[str, str]:
    tool_dir = str(Path(cmd[0]).parent) if os.sep in cmd[0] else ""
    env = {
        # Every process of the command inherits this, so the host can find the ones that leave its group.
        MARKER: marker,
        "PATH": os.pathsep.join(p for p in (tool_dir, "/usr/bin", "/bin") if p),
        "HOME": str(cwd),
        "TMPDIR": str(cwd),
        "LANG": "C.UTF-8",
        "LC_ALL": "C.UTF-8",
        "PYTHONDONTWRITEBYTECODE": "1",
        "PYTHONNOUSERSITE": "1",
        "PYTHONHASHSEED": "0",
        "MPLBACKEND": "Agg",
    }
    # One thread per process: runs are timed, and the runner runs several at once.
    for name in (
        "OMP_NUM_THREADS",
        "OPENBLAS_NUM_THREADS",
        "MKL_NUM_THREADS",
        "VECLIB_MAXIMUM_THREADS",
        "NUMEXPR_NUM_THREADS",
    ):
        env[name] = "1"
    return env


# --- the host process -----------------------------------------------------------------------------------

MARKER = "CHAOX_EVAL_RUN"


def _environ(pid: int) -> list[bytes] | None:
    """A process's environment as it was when it started (``KEY=value`` entries), or None if unreadable."""
    if sys.platform.startswith("linux"):
        try:
            return Path(f"/proc/{pid}/environ").read_bytes().split(b"\0")
        except OSError:
            return None
    if sys.platform != "darwin":
        return None
    import ctypes
    import ctypes.util
    import struct

    libc = ctypes.CDLL(ctypes.util.find_library("c"), use_errno=True)
    mib = (ctypes.c_int * 3)(1, 49, pid)  # CTL_KERN, KERN_PROCARGS2
    size = ctypes.c_size_t(0)
    if libc.sysctl(mib, 3, None, ctypes.byref(size), None, 0) != 0 or size.value < 4:
        return None
    buf = ctypes.create_string_buffer(size.value)
    if libc.sysctl(mib, 3, buf, ctypes.byref(size), None, 0) != 0:
        return None
    data = buf.raw[: size.value]
    argc = struct.unpack("i", data[:4])[0]
    rest = data[4:]
    at = rest.find(b"\0") + 1  # past the executable's path and its padding
    while at < len(rest) and rest[at] == 0:
        at += 1
    return rest[at:].split(b"\0")[argc:]


def _pids() -> list[int]:
    if sys.platform.startswith("linux"):
        return [int(p.name) for p in Path("/proc").iterdir() if p.name.isdigit()]
    try:
        out = subprocess.run(["/bin/ps", "-A", "-o", "pid="], capture_output=True, text=True, timeout=10).stdout
    except (OSError, subprocess.SubprocessError):
        return []
    return [int(p) for p in out.split()]


def kill_marked(marker: str, rounds: int = 5) -> int:
    """Kill every process of this user started with ``MARKER=marker`` in its environment: what a command left
    running outside its process group (``setsid``, ``setpgid``). Returns how many were killed."""
    entry = f"{MARKER}={marker}".encode()
    me = os.getpid()
    killed = 0
    for _ in range(rounds):  # a process may fork while we look
        found = [pid for pid in _pids() if pid != me and entry in (_environ(pid) or [])]
        if not found:
            break
        for pid in found:
            with contextlib.suppress(ProcessLookupError, PermissionError):
                os.kill(pid, signal.SIGKILL)
                killed += 1
    return killed


class _Live:
    """Process groups the host is running, so it can kill them all at once."""

    def __init__(self) -> None:
        self.groups: dict[int, str] = {}  # process group -> the command's marker
        self.lock = threading.Lock()
        self.stopping = False

    def kill_all(self) -> None:
        with self.lock:
            self.stopping = True
            running = list(self.groups.items())
        for pgid, marker in running:
            with contextlib.suppress(ProcessLookupError, PermissionError):
                os.killpg(pgid, signal.SIGKILL)
            kill_marked(marker)


def _exited(proc: subprocess.Popen[bytes]) -> bool:
    """Whether a child has exited, without reaping it (so its process group can still be killed)."""
    waitid = getattr(os, "waitid", None)
    if waitid is None:  # without waitid, reap it; the group is killed by id right after
        return proc.poll() is not None
    return waitid(os.P_PID, proc.pid, os.WEXITED | os.WNOHANG | os.WNOWAIT) is not None


def execute(request: dict[str, Any], live: _Live) -> ProcResult:
    """Run one command as the request says (in the host process)."""
    cmd: list[str] = request["cmd"]
    cwd = Path(request["cwd"])
    io_dir = Path(request["io_dir"])
    label = request["label"]
    timeout = float(request["timeout"])
    out_path, err_path = io_dir / f"{label}.stdout.txt", io_dir / f"{label}.stderr.txt"
    limits = [
        sys.executable,
        "-I",
        "-m",
        "chaox_eval._limits",
        "--cpu",
        str(math.ceil(timeout) + 5),
        "--fsize",
        str(request["max_file_bytes"]),
        "--memory",
        str(request["memory_bytes"]),
        "--",
    ]
    isolation = request["isolation"]
    if isolation == "sandbox-exec":
        prefix = [
            "/usr/bin/sandbox-exec",
            "-p",
            macos_profile(cwd, Path(request["home"]), map(Path, request["readable"])),
        ]
    elif isolation == "unshare":
        prefix = [*LINUX_ISOLATION, "--"]
    else:
        prefix = []
    start = time.monotonic()
    timed_out = False
    marker = uuid.uuid4().hex
    with out_path.open("wb") as out, err_path.open("wb") as err:
        with live.lock:
            if live.stopping:
                return ProcResult(None, "", "stopped", True, 0.0)
            proc = subprocess.Popen(
                prefix + limits + cmd,
                cwd=cwd,
                env=environment(cwd, cmd, marker),
                stdin=subprocess.DEVNULL,
                stdout=out,
                stderr=err,
                start_new_session=True,
            )
            live.groups[proc.pid] = marker
        try:
            # Wait without reaping, so the group still exists when it is killed below.
            deadline = start + timeout
            while not _exited(proc):
                if time.monotonic() >= deadline:
                    timed_out = True
                    break
                time.sleep(0.02)
        finally:
            # Always: whatever the command left running goes with it, in its process group or not.
            with contextlib.suppress(ProcessLookupError, PermissionError):
                os.killpg(proc.pid, signal.SIGKILL)
            proc.wait()
            kill_marked(marker)
            with live.lock:
                live.groups.pop(proc.pid, None)
    returncode = None if timed_out else proc.returncode
    return ProcResult(returncode, _tail(out_path), _tail(err_path), timed_out, round(time.monotonic() - start, 3))


def serve(stdin: IO[bytes], stdout: IO[bytes]) -> None:
    """The host's loop: one JSON request per line in, one JSON result per line out (by request id)."""
    live = _Live()
    write_lock = threading.Lock()

    def reply(message: dict[str, Any]) -> None:
        with write_lock:
            stdout.write((json.dumps(message) + "\n").encode())
            stdout.flush()

    def handle(request: dict[str, Any]) -> None:
        try:
            reply({"id": request["id"], "result": asdict(execute(request, live))})
        except Exception as e:
            reply({"id": request["id"], "error": f"{type(e).__name__}: {e}"})

    def terminate(*_: Any) -> None:
        live.kill_all()
        os._exit(1)

    signal.signal(signal.SIGTERM, terminate)
    for line in stdin:
        request = json.loads(line)
        if request.get("op") == "kill_all":
            live.kill_all()
            continue
        threading.Thread(target=handle, args=(request,), daemon=True).start()
    live.kill_all()  # the harness went away


# --- the harness side -----------------------------------------------------------------------------------


HOST_HOME_PREFIX = "chaox-eval-host-"
HOST_HOME_TAG = ".chaox-eval-host"  # in each host home: the pid of the harness that made it


def _alive(pid: int) -> bool:
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    return True


def clean_stale_homes(root: Path | None = None) -> list[Path]:
    """Remove host homes left by harnesses that are gone: our own ``chaox-eval-host-*`` directories whose tag
    names a dead process, or that are empty (made before the tag existed). Anything else is left alone."""
    root = root or Path(tempfile.gettempdir())
    removed = []
    for path in root.glob(HOST_HOME_PREFIX + "*"):
        try:
            if not path.is_dir() or path.is_symlink() or path.stat().st_uid != os.getuid():
                continue
            tag = path / HOST_HOME_TAG
            entries = list(path.iterdir())
            owner = int(tag.read_text().strip() or 0) if tag.exists() else None
        except (OSError, ValueError):
            continue
        # Made by this tool: only its tag (or, from before the tag, nothing) inside, and its harness gone.
        stale = (not entries) if owner is None else (entries == [tag] and not _alive(owner))
        if stale:
            shutil.rmtree(path, ignore_errors=True)
            removed.append(path)
    return removed


class _HostClient:
    def __init__(self) -> None:
        clean_stale_homes()
        home = tempfile.mkdtemp(prefix=HOST_HOME_PREFIX)
        (Path(home) / HOST_HOME_TAG).write_text(str(os.getpid()))
        self.home = Path(home)
        # The host's environment is built from nothing: no variable of the harness reaches it.
        env = {"PATH": "/usr/bin:/bin", "HOME": home, "TMPDIR": home, "LANG": "C.UTF-8"}
        self.proc = subprocess.Popen(
            [sys.executable, "-I", "-m", "chaox_eval.sandbox", "--serve"],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            env=env,
            cwd=home,
            start_new_session=True,
        )
        self.lock = threading.Lock()
        self.pending: dict[int, list[Any]] = {}
        self.next_id = 0
        self.dead: str | None = None
        threading.Thread(target=self._read, daemon=True).start()

    def _read(self) -> None:
        assert self.proc.stdout is not None
        for line in self.proc.stdout:
            message = json.loads(line)
            with self.lock:
                slot = self.pending.pop(message["id"], None)
            if slot is not None:
                slot[1] = message
                slot[0].set()
        with self.lock:
            self.dead = "the sandbox host exited"
            waiting = list(self.pending.values())
            self.pending.clear()
        for slot in waiting:
            slot[0].set()

    def _send(self, message: dict[str, Any]) -> None:
        assert self.proc.stdin is not None
        self.proc.stdin.write((json.dumps(message) + "\n").encode())
        self.proc.stdin.flush()

    def call(self, request: dict[str, Any]) -> ProcResult:
        slot: list[Any] = [threading.Event(), None]
        with self.lock:
            if self.dead:
                raise RuntimeError(self.dead)
            self.next_id += 1
            request = {**request, "id": self.next_id}
            self.pending[self.next_id] = slot
            self._send(request)
        slot[0].wait()
        message = slot[1]
        if message is None:
            raise RuntimeError(self.dead or "the sandbox host didn't answer")
        if "error" in message:
            raise RuntimeError(f"the sandbox host failed: {message['error']}")
        return ProcResult(**message["result"])

    def kill_all(self) -> None:
        with self.lock, contextlib.suppress(OSError, ValueError):
            self._send({"op": "kill_all"})

    def close(self) -> None:
        with contextlib.suppress(OSError, ValueError):
            if self.proc.stdin is not None:
                self.proc.stdin.close()
        try:
            self.proc.wait(timeout=30)
        except subprocess.TimeoutExpired:
            self.proc.kill()
            self.proc.wait()
        shutil.rmtree(self.home, ignore_errors=True)


class Sandbox:
    def __init__(
        self,
        *,
        isolation: str | None = None,
        memory_bytes: int = 4 * 1024**3,
        max_file_bytes: int = 1024**3,
        readable: Iterable[Path] = (),
        home: Path | None = None,
    ):
        from .paths import EVAL_DIR, REPO_DIR

        self.isolation = detect_isolation() if isolation is None else isolation
        self.home = home or Path.home()  # what sandboxed commands may not read, beyond `readable` (macOS)
        self.memory_bytes = memory_bytes
        self.max_file_bytes = max_file_bytes
        self.readable: list[Path] = [EVAL_DIR, REPO_DIR / "runtime", *python_roots(sys.executable), *readable]
        self._host: _HostClient | None = None
        self._lock = threading.Lock()

    def allow_read(self, *paths: Path) -> None:
        """Directories under the user's home that sandboxed commands may read (macOS)."""
        self.readable.extend(p for p in paths if p not in self.readable)

    def describe(self) -> str:
        return {
            "sandbox-exec": "sandbox host; sandbox-exec: no network, writes only in its directory, no reads "
            "under the home directory beyond what the tools need",
            "unshare": "sandbox host; user, network and PID namespaces: no network, no view of other processes",
            "none": "sandbox host; subprocesses with limits only (no OS isolation available or it was turned off)",
        }[self.isolation]

    def _client(self) -> _HostClient:
        with self._lock:
            if self._host is None or self._host.dead:
                self._host = _HostClient()
                atexit.register(self._host.close)
            return self._host

    def run(
        self, cmd: list[str], *, cwd: Path, timeout: float, io_dir: Path | None = None, label: str = "proc"
    ) -> ProcResult:
        """Run ``cmd`` in ``cwd``; stdout and stderr go to files in ``io_dir`` (default: next to ``cwd``)."""
        cwd = cwd.resolve()
        cwd.mkdir(parents=True, exist_ok=True)
        io_dir = (io_dir or cwd.parent).resolve()
        io_dir.mkdir(parents=True, exist_ok=True)
        return self._client().call(
            {
                "cmd": cmd,
                "cwd": str(cwd),
                "io_dir": str(io_dir),
                "label": label,
                "timeout": timeout,
                "isolation": self.isolation,
                "home": str(self.home),
                "readable": [str(p) for p in self.readable],
                "memory_bytes": self.memory_bytes,
                "max_file_bytes": self.max_file_bytes,
            }
        )

    def kill_all(self) -> None:
        """Kill every command running now and refuse new ones (Ctrl-C)."""
        with self._lock:
            host = self._host
        if host is not None:
            host.kill_all()

    def close(self) -> None:
        with self._lock:
            host, self._host = self._host, None
        if host is not None:
            host.close()


if __name__ == "__main__" and sys.argv[1:] == ["--serve"]:
    serve(sys.stdin.buffer, sys.stdout.buffer)
