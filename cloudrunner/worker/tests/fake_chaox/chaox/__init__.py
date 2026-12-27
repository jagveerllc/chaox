"""A stand-in for the chaox runtime (C2), for the worker's tests.

The first word of the source picks the behaviour: ``ok`` runs, ``params`` and ``load`` raise SimulationError,
``hang`` never returns, ``kill`` dies from SIGKILL, ``exit`` calls sys.exit(0) mid-run, ``exitcode N`` calls
os._exit(N) mid-run, ``signal N`` sends itself signal N mid-run, ``stopworker`` sends the worker SIGTERM and
SIGINT mid-run and goes on, ``leave`` starts two processes that outlive it, one of them in a session of its own,
``big`` records a lot, ``error nan|huge|deep`` writes an error of its own that can't be passed on,
``llm`` asks the run's LLM provider (the worker's bridge) the source's other words and records the answers. Every run
and check records what it sees of its ``data_dir`` (C16).
"""

from __future__ import annotations

import json
import os
import signal
import sys
import time
from pathlib import Path
from typing import Any

__version__ = "0.0.0+fake"


class Limits:
    max_recording_bytes = 256_000_000


class LLMError(Exception):
    def __init__(self, code: str, message: str) -> None:
        super().__init__(f"{code}: {message}")
        self.code = code
        self.message = message


class LLMRequest:
    def __init__(self, system, prompt, max_tokens, temperature) -> None:
        self.system, self.prompt, self.max_tokens, self.temperature = system, prompt, max_tokens, temperature


class SimulationError(Exception):
    def __init__(self, phase: str, message: str) -> None:
        super().__init__(message)
        self.phase = phase
        self.message = message

    def to_dict(self) -> dict[str, Any]:
        return {"phase": self.phase, "message": self.message, "line": 1, "step": None}


class Frame:
    def __init__(self, step: int) -> None:
        self.step = step
        self.t = float(step)


def _probe() -> dict[str, Any]:
    """What the simulation process can see of the worker's secrets."""
    seen = {"env": any(k.startswith("CHAOX_") for k in os.environ)}
    try:
        with open(f"/proc/{os.getppid()}/environ", "rb") as f:
            seen["parent_environ"] = b"CHAOX_TOKEN" in f.read()
    except OSError:
        seen["parent_environ"] = None  # unreadable (or no /proc)
    return seen


class RunResult:
    def __init__(self, status: str, steps: int, source: str, summary: dict[str, Any], big: bool = False) -> None:
        self.error: SimulationError | None = None
        self.status = status
        self.steps = steps
        self.source = source
        self.summary = summary
        self.big = big
        self.llm_calls: list[dict[str, Any]] = []

    def write(self, directory: str) -> None:
        if self.source.split()[0] == "nan":
            raise ValueError("Out of range float values are not JSON compliant: nan")
        d = Path(directory)
        (d / "frames").mkdir(parents=True, exist_ok=True)
        (d / "sim.py").write_text(self.source)
        (d / "metrics.csv").write_text("step,t,name,value\n")
        (d / "logs.jsonl").write_text("")
        (d / "frames" / "000000.cxf.gz").write_bytes(os.urandom(4 << 20) if self.big else b"gz")
        (d / "notes.txt").write_text("not part of a recording")
        if self.llm_calls:
            (d / "llm.jsonl").write_text("".join(json.dumps(c) + "\n" for c in self.llm_calls))
        manifest = {
            "format": "chaox-run/1",
            "status": self.status,
            "steps_completed": self.steps,
            "summary": self.summary,
            "error": None,
            "frames": {"count": 1, "chunks": [{"file": "frames/000000.cxf.gz"}]},
            "metrics": {"file": "metrics.csv"},
            "logs": {"file": "logs.jsonl"},
        }
        (d / "run.json").write_text(json.dumps(manifest))


def run(
    source: str,
    *,
    params=None,
    changes=None,
    seed=None,
    steps=None,
    dt=None,
    record_every=None,
    max_frames=2000,
    time_limit=None,
    limits=None,
    filename="sim.py",
    on_frame=None,
    directory=None,
    llm=None,
    data_dir=None,
) -> RunResult:
    """Like chaox.run: with directory, the recording is complete there on return (none for refused parameters)."""
    if source.split()[0] == "llm":
        return _llm_run(source, llm, directory)
    result = _run(source, params, seed, steps, dt, max_frames, time_limit, limits, filename, on_frame)
    result.summary["data"] = _data(data_dir)
    result.summary["changes"] = changes
    if directory is not None and getattr(result.error, "phase", None) != "params":
        result.write(directory)
        words = source.split()
        if words[0] == "symlink":  # a simulation that swaps a recording file for a link to a secret
            target = Path(directory) / words[1]
            target.unlink()
            target.symlink_to("/proc/1/environ" if sys.platform == "linux" else "/etc/hosts")
        if words[0] == "fifo":
            os.unlink(Path(directory) / "sim.py")
            os.mkfifo(Path(directory) / "sim.py")
    return result


def _llm_run(source: str, llm: Any, directory: str | None) -> RunResult:
    """Asks llm (twice, to see one batch after another) and records what came back, and what the process sees."""
    prompts = source.split()[1:]
    summary: dict[str, Any] = {"provider": type(llm).__name__, "argv": len(sys.argv), "seen": _probe()}
    answers: list[Any] = []
    for _ in range(2):
        try:
            answers.append(llm.complete([LLMRequest("be brief", p, 64, 0.5) for p in prompts]))
        except LLMError as e:
            answers.append({"code": e.code, "message": e.message})
    summary["answers"] = answers
    result = RunResult("completed", 1, source, summary)
    result.llm_calls = [{"i": i, "prompt": p} for i, p in enumerate(prompts)]
    if directory is not None:
        result.write(directory)
    return result


def _run(source, params, seed, steps, dt, max_frames, time_limit, limits, filename, on_frame) -> RunResult:
    mode = source.split()[0]
    if mode == "params":
        raise SimulationError("params", "unknown parameter m")
    if mode == "refused":  # how chaox reports refused parameters: a failed result, nothing run
        result = RunResult("failed", 0, source, {})
        result.error = SimulationError("params", "n must be at most 5000")
        return result
    if mode == "load":
        raise SimulationError("load", "SyntaxError: invalid syntax")
    if mode == "error":  # the simulation runs in the process that writes the outcome, so it can write it too
        message = {"nan": "NaN", "huge": f'"{"x" * 100_000}"', "deep": "[" * 100_000 + "]" * 100_000}[source.split()[1]]
        Path(sys.argv[4]).write_text(f'{{"error": {{"phase": "load", "message": {message}}}}}')
        os._exit(1)
    if mode == "hang":
        time.sleep(3600)
    if mode == "kill":
        os.kill(os.getpid(), signal.SIGKILL)
    steps = steps or 5
    for i in range(1, steps + 1):
        if on_frame:
            on_frame(Frame(i))
        time.sleep(0.01)
        if mode == "exit" and i == 2:
            sys.exit(0)
        if mode == "exitcode" and i == 2:
            print("the answer is 42", flush=True)
            os._exit(int(source.split()[1]))
        if mode == "stopworker" and i == 2:
            os.kill(os.getppid(), signal.SIGTERM)
            os.kill(os.getppid(), signal.SIGINT)
        if mode == "leave" and i == 2 and os.fork() == 0:
            if os.fork() == 0:
                os.setsid()
            with open("left", "a") as left:
                left.write(f"{os.getpid()}\n")
            time.sleep(60)
            os._exit(0)
        if mode == "signal" and i == 2:
            print("the answer is 42", flush=True)
            os.kill(os.getpid(), int(source.split()[1]))
            time.sleep(5)  # a signal that doesn't end it (none here) would end the run normally after this
    summary = {
        "seen": _probe(),
        "params": params,
        "seed": seed,
        "dt": dt,
        "time_limit": time_limit,
        "limits": limits,
        "max_frames": max_frames,
        "filename": filename,
        "hashseed": os.environ.get("PYTHONHASHSEED"),
        "threads": os.environ.get("OPENBLAS_NUM_THREADS"),
        "cwd": os.getcwd(),
    }
    if mode == "alloc":
        try:
            block = bytearray(int(source.split()[1]) << 20)
            summary["alloc"] = "ok" if len(block) else "empty"
        except MemoryError:
            summary["alloc"] = "MemoryError"
    status = "time_limit" if mode == "slow" else "completed"
    return RunResult(status, steps, source, summary, big=mode == "big")


def _data(data_dir: str | None) -> dict[str, Any] | None:
    """What the simulation sees of its data files: their contents, and whether it can change them."""
    if data_dir is None:
        return None
    d = Path(data_dir)
    seen: dict[str, Any] = {"files": {p.name: p.read_text() for p in sorted(d.iterdir())}}
    try:
        (d / "new.csv").write_text("x")
        seen["can_add"] = True
    except OSError:
        seen["can_add"] = False
    first = next(iter(sorted(d.iterdir())), None)
    if first is not None:
        try:
            with open(first, "a") as f:
                f.write("x")
            seen["can_write"] = True
        except OSError:
            seen["can_write"] = False
    return seen


def check(source: str, *, params=None, seed=0, filename="sim.py", data_dir=None, static=False) -> dict[str, Any]:
    if source.split()[0] == "hang":
        time.sleep(3600)
    if source.split()[0] == "signal":
        os.kill(os.getpid(), int(source.split()[1]))
    return {
        "data": _data(data_dir),
        "ok": True,
        "problems": [],
        "params": [],
        "settings": {"steps": 200, "dt": 1.0},
        "seed": seed,
        "channels": {"order": [], "items": {}},
        "setup_seconds": 0.0,
        "step_seconds": 0.0,
        "summary": {"seen": _probe(), "argv": len(sys.argv), "static": static},
        "logs": [],
    }
