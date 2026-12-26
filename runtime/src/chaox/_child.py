"""The child process of ``chaox mcp``'s checks and runs (and of ``chaox sweep``'s and ``chaox view --watch``'s):
``python -P -m chaox._child REQUEST.json [--lifeline FD]``.

User code runs here, never in the server. The request names the file this writes its answer to: stdout and
stderr may carry anything user code writes, so the server reads neither for results. The server starts this
in its own process group and kills the group when it runs too long or the server exits. ``--lifeline`` is the
read end of a pipe only the server can write to: when it closes (the server is gone, however it ended), this
kills its own process group.
"""

from __future__ import annotations

import contextlib
import json
import os
import shutil
import signal
import sys
import threading
import time
from pathlib import Path
from typing import Any

from chaox import check, run
from chaox._files import write_json

# How often a run updates its progress file (steps completed, t) for get_run.
PROGRESS_SECONDS = 0.5


def _check(request: dict[str, Any]) -> dict[str, Any]:
    return check(
        request["code"],
        params=request.get("params"),
        filename=request.get("filename") or "sim.py",
        data_dir=request.get("data_dir"),
    )


def _run(request: dict[str, Any]) -> dict[str, Any]:
    directory = Path(request["directory"])
    progress = Path(request["progress"])
    next_write = 0.0

    def on_frame(frame: Any) -> None:
        nonlocal next_write
        now = time.monotonic()
        if now >= next_write:
            next_write = now + PROGRESS_SECONDS
            write_json(progress, {"step": frame.step, "t": frame.t})

    result = run(
        request["code"],
        params=request.get("params"),
        changes=request.get("changes"),
        seed=request.get("seed"),
        steps=request.get("steps"),
        dt=request.get("dt"),
        time_limit=request.get("time_limit"),
        filename=request.get("filename") or "sim.py",
        directory=directory,
        on_frame=on_frame,
        data_dir=request.get("data_dir"),
    )
    # As `chaox run` does: a streamed run has written its recording; refused parameters wrote nothing.
    if result.run_json is None and not (result.error is not None and result.error.phase == "params"):
        result.write(directory)
    return {
        "status": result.status,
        "seed": result.seed,
        "steps": result.steps,
        "steps_completed": result.steps_completed,
        "t": result.t,
        "params": result.params,
        "duration_seconds": result.duration_seconds,
        "error": result.error.to_json() if result.error is not None else None,
    }


def _end_group(temp: Path) -> None:
    """Removes the job's temporary directory (the code, the answer), which the server is no longer there to
    remove, then kills this process and every process in its group (it leads the group)."""
    if temp.name.startswith("chaox-mcp-"):  # only ever the directory the server made for this job
        shutil.rmtree(temp, ignore_errors=True)
    with contextlib.suppress(OSError):
        os.killpg(os.getpgrp(), signal.SIGKILL)
    os._exit(137)


def _watch_lifeline(fd: int, temp: Path) -> None:
    parent = os.getppid()
    try:
        while os.read(fd, 1):  # the server never writes: this returns b"" once it is gone
            pass
    except OSError:  # user code closed the descriptor: watch the parent instead
        while os.getppid() == parent:
            time.sleep(1.0)
    _end_group(temp)


def main(argv: list[str]) -> int:
    if len(argv) >= 3 and argv[1] == "--lifeline" and os.name == "posix":
        lifeline = threading.Thread(
            target=_watch_lifeline, args=(int(argv[2]), Path(argv[0]).parent), name="chaox-lifeline", daemon=True
        )
        lifeline.start()
    request = json.loads(Path(argv[0]).read_text(encoding="utf-8"))
    answer = _check(request) if request["op"] == "check" else _run(request)
    write_json(Path(request["result"]), answer)
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
