"""``chaox view --watch SIM.py``: run a simulation again each time its file is saved, and let the open page follow.

Each run goes to a numbered directory under one directory (``.chaox/watch/<name>/0001``, ``0002``, ...; the newest
KEEP are kept) and runs in a child process of its own (``_jobs``), so a run that hangs, or one a newer
save makes stale, is stopped. The file (and the data files it reads) is polled, which needs nothing beyond the
standard library and works however an editor saves. Every run takes the same seed (``--seed``, or one picked at the
start), so what changes from one run to the next is the code.

``chaox view`` serves the runs (``_view.ViewServer``, still read-only on 127.0.0.1): its ``watch.json`` says which
run is the newest, and the player page goes to it when it changes.
"""

from __future__ import annotations

import contextlib
import os
import re
import shutil
import sys
import threading
from collections.abc import Callable
from datetime import datetime
from pathlib import Path
from typing import Any

from ._jobs import Job, failure, start_run
from ._params import ParamError
from ._results import describe, run_error, run_manifest

__all__ = ["KEEP", "Watcher"]

# Runs kept in the watch directory (older ones are removed).
KEEP = 10
POLL_SECONDS = 0.25
# A change is run once the file has stayed the same this long (editors write in pieces).
SETTLE_SECONDS = 0.15
RUN_NAME = re.compile(r"^[0-9]{4,}$")
# Lists the runs a watcher made in the directory, one a line: only those are ever removed, whatever else is there.
RUNS_FILE = ".chaox-watch"


def _stamp() -> str:
    return datetime.now().strftime("%H:%M:%S")


class Watcher:
    """Runs ``sim`` again on each change, into ``root``. ``state()`` is what the page polls."""

    def __init__(
        self,
        sim: Path,
        root: Path,
        *,
        params: Callable[[str, str], dict[str, Any] | None],
        seed: int,
        steps: int | None = None,
        dt: float | None = None,
        time_limit: float | None = None,
        data_dir: Path | None = None,
        log: Callable[[str], None] | None = None,
    ):
        self.sim = sim
        self.root = root
        self.params = params
        self.seed = seed
        self.steps = steps
        self.dt = dt
        self.time_limit = time_limit
        self.data_dir = data_dir
        self.log = log or (lambda text: print(text, file=sys.stderr, flush=True))
        self.lock = threading.Lock()
        self.stopped = threading.Event()
        self.latest: str | None = None
        self.running: str | None = None
        self.message: str | None = None
        self.job: Job | None = None
        self.runs = 0
        self.made: list[str] = []
        root.mkdir(parents=True, exist_ok=True)
        existing = [int(entry.name) for entry in os.scandir(root) if RUN_NAME.match(entry.name)]
        self.number = max(existing, default=0)
        with contextlib.suppress(OSError, UnicodeDecodeError):
            listed = (root / RUNS_FILE).read_text(encoding="utf-8").split()
            self.made = [name for name in listed if RUN_NAME.match(name)]

    # --- What the page reads ---

    def state(self) -> dict[str, Any]:
        with self.lock:
            return {
                "run": self.latest,
                "running": self.running is not None,
                "message": self.message,
                "file": self.sim.name,
            }

    # --- Watching ---

    def start(self) -> None:
        threading.Thread(target=self._loop, name="chaox-watch", daemon=True).start()

    def stop(self) -> None:
        self.stopped.set()
        with self.lock:
            job = self.job
        if job is not None:
            job.kill("chaox view stopped")
            job.done.wait(5)

    def _fingerprint(self) -> tuple[Any, ...]:
        """What says the file or its data files changed: their sizes and times (and the file's inode, for editors
        that save by renaming a new file over it)."""
        try:
            info = os.stat(self.sim)
            own: Any = (info.st_ino, info.st_size, info.st_mtime_ns)
        except OSError:
            own = None
        data: list[Any] = []
        if self.data_dir is not None:
            with contextlib.suppress(OSError), os.scandir(self.data_dir) as entries:
                for entry in entries:
                    with contextlib.suppress(OSError):
                        stat = entry.stat(follow_symlinks=False)
                        data.append((entry.name, stat.st_size, stat.st_mtime_ns))
        return own, tuple(sorted(data))

    def _loop(self) -> None:
        seen: tuple[Any, ...] | None = None
        while not self.stopped.is_set():
            now = self._fingerprint()
            if now != seen:
                self.stopped.wait(SETTLE_SECONDS)
                if self._fingerprint() == now:
                    seen = now
                    try:
                        self._run(now[0] is not None)
                    except Exception as exc:  # the disk, the process table: say so and keep watching
                        with self.lock:
                            self.message = f"chaox couldn't start the run: {exc}"
                        self.log(f"[{_stamp()}] chaox couldn't start the run: {exc}")
            self.stopped.wait(POLL_SECONDS)

    def _run(self, present: bool) -> None:
        """Starts a run of the file as it is now, stopping the one going."""
        name = self.sim.name
        if not present:
            with self.lock:
                self.message = f"{name} is gone (renamed or deleted?): waiting for it to come back."
            self.log(f"[{_stamp()}] {self.message}")
            return
        try:
            source = self.sim.read_text(encoding="utf-8")
        except (OSError, UnicodeDecodeError) as exc:
            with self.lock:
                self.message = f"{name} can't be read: {exc}"
            self.log(f"[{_stamp()}] {self.message}")
            return
        try:
            params = self.params(source, name)
        except (ParamError, ValueError) as exc:
            with self.lock:
                self.message = f"Not run: {exc}"
                previous = self.job
            if previous is not None:
                previous.kill("the file changed")
            self.log(f"[{_stamp()}] {name} changed: not run: {exc}")
            return
        with self.lock:
            previous = self.job
            self.number += 1
            self.runs += 1
            run_id = f"{self.number:04d}"
            # The run going from now on: a run that ends after another has started is stale.
            self.running = run_id
            self.job = None
            self.message = None
        if previous is not None:
            previous.kill("the file changed")
        run_dir = self.root / run_id
        run_dir.mkdir(parents=True)
        with self.lock:
            self.made.append(run_id)
            self._write_made()
        try:
            job = start_run(
                run_dir,
                source,
                params=params,
                seed=self.seed,
                steps=self.steps,
                dt=self.dt,
                time_limit=self.time_limit,
                filename=name,
                data_dir=self.data_dir if self.data_dir is not None and self.data_dir.is_dir() else None,
                on_exit=lambda job, run_id=run_id, run_dir=run_dir: self._ended(run_id, run_dir, job),
            )
        except BaseException:
            with self.lock:
                if self.running == run_id:
                    self.running = None
            shutil.rmtree(run_dir, ignore_errors=True)
            raise
        with self.lock:
            if self.running == run_id and job.running:
                self.job = job
        what = f"running {name}" if self.runs == 1 else f"{name} changed: running it again"
        self.log(f"[{_stamp()}] {what} (run {run_id})")

    def _ended(self, run_id: str, run_dir: Path, job: Job) -> None:
        """In the run's watcher thread: the newest run becomes the page's, or says why it has no recording."""
        with self.lock:
            current = self.running == run_id
        run = run_manifest(run_dir)
        stamp = _stamp()
        if job.killed == "the file changed" or not current:
            # A newer save made it stale (or chaox view is stopping): what it left isn't shown.
            shutil.rmtree(run_dir, ignore_errors=True)
            return
        if run is not None:
            status = run.get("status")
            if status in ("completed", "time_limit"):
                steps = f"{run.get('steps_completed')} of {run.get('steps')} steps"
                seconds = run.get("duration_seconds")
                took = f", {seconds:.2f} s" if isinstance(seconds, int | float) else ""
                self.log(f"[{stamp}] run {run_id}: {status}, {steps}{took}")
            else:
                self.log(f"[{stamp}] run {run_id}: {status}: {describe(run_error(run.get('error')))[:500]}")
            with self.lock:
                self.latest = run_id
                self.message = None
                if self.running == run_id:
                    self.running = None
                    self.job = None
            self._prune()
            return
        status, error = failure(job)
        message = f"{'Not run' if status == 'failed' else f'Run {run_id}'}: {describe(error)}"[:1000]
        shutil.rmtree(run_dir, ignore_errors=True)
        self.log(f"[{stamp}] {message}")
        with self.lock:
            self.message = message
            if self.running == run_id:
                self.running = None
                self.job = None

    def _prune(self) -> None:
        """Removes all but the newest KEEP of the runs made here (never the one shown or going)."""
        with self.lock:
            made = sorted((name for name in set(self.made) if (self.root / name).is_dir()), key=int)
            old = [name for name in made[:-KEEP] if name not in (self.latest, self.running)]
            self.made = [name for name in made if name not in old]
            self._write_made()
        for name in old:
            shutil.rmtree(self.root / name, ignore_errors=True)

    def _write_made(self) -> None:
        path = self.root / RUNS_FILE
        with contextlib.suppress(OSError):
            if not path.is_symlink():
                path.write_text("".join(f"{name}\n" for name in self.made), encoding="utf-8")
