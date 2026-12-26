"""Runs a sweep's runs on this machine and keeps its record, for ``chaox sweep`` and ``chaox mcp``'s sweep tool.

Each run is an ordinary run in a child process of its own (``_jobs``). The caller starts it (``launch``), so it decides
where its recording goes; ``slots`` says how many go at once. As each run ends, the sweep's directory gets
``sweep.json`` (the spec, the status, each run and its numbers), ``results.csv`` (a row per run) and ``points.csv`` (a
row per point) again, so a sweep stopped part-way keeps what it has.
"""

from __future__ import annotations

import json
import math
import sys
import threading
import time
from collections.abc import Callable
from pathlib import Path
from typing import Any, Protocol

from ._files import refuse_links, write_json, write_text
from ._jobs import SWEEP_STOPPED, Job, failure
from ._results import FINAL_STATUSES, RECORDED_STATUSES, describe, run_error, run_manifest
from ._sweep_spec import (
    HAS_RESULT,
    SUMMARY,
    Spec,
    aggregates,
    columns,
    points_csv,
    run_horizon,
    run_values,
    runs_csv,
    sweep_rows,
)
from ._values import now

__all__ = ["Launch", "SweepRunner"]

# How long stopping a sweep waits for the runs it killed to be recorded.
STOP_WAIT_SECONDS = 5.0


class Launch(Protocol):
    """Starts run ``index`` in a child process and returns its id and its job. ``on_end`` gets the run's directory and
    the job once it has ended."""

    def __call__(
        self, index: int, params: dict[str, Any], seed: int, on_end: Callable[[Path, Job], None]
    ) -> tuple[str, Job]: ...


class SweepRunner:
    """One sweep: ``start()`` runs it in a thread of its own, ``ended`` is set once it has ended and ``stop()`` ends it
    early. ``about`` is what the caller wants kept in the record too."""

    def __init__(
        self,
        spec: Spec,
        directory: Path,
        launch: Launch,
        slots: threading.Semaphore,
        about: dict[str, Any],
        on_progress: Callable[[dict[str, int]], None] | None = None,
    ):
        self.spec = spec
        self.dir = directory
        self.ended = threading.Event()
        self._launch = launch
        self._slots = slots
        self._on_progress = on_progress
        self._points = spec.points()
        self._jobs: dict[int, Job] = {}
        self._started = time.monotonic()
        # Held while a run is started too, so a run is in the record before it can end or the sweep be stopped.
        self._lock = threading.Lock()
        self._record: dict[str, Any] = {
            "sweep_id": directory.name,
            "status": "queued",
            **about,
            "spec": spec.to_json(),
            "total": spec.total,
            "done": 0,
            "failed": 0,
            "runs": [],
            "error": None,
            "created_at": now(),
            "started_at": None,
            "completed_at": None,
        }
        self._save()

    def start(self) -> None:
        threading.Thread(target=self._drive, name=f"chaox-sweep-{self.dir.name}", daemon=True).start()

    def snapshot(self) -> dict[str, Any]:
        with self._lock:
            return json.loads(json.dumps(self._record))

    def stop(self, message: str | None = None, status: str = "canceled") -> str:
        """Ends the sweep: no more runs start, and the ones going are killed and recorded as canceled, which this waits
        a moment for. Returns the sweep's status before (one that had ended keeps it)."""
        with self._lock:
            before = self._record["status"]
            self._end(status, {"message": message, "code": status} if message else None)
            going = list(self._jobs.values())
        for job in going:
            job.kill(SWEEP_STOPPED)
        deadline = time.monotonic() + STOP_WAIT_SECONDS
        for job in going:
            job.done.wait(max(0.0, deadline - time.monotonic()))
        return before

    def _drive(self) -> None:
        for index in range(self.spec.total):
            new_round = self.spec.goal is not None and index > 0 and index % self.spec.round_runs == 0
            if new_round and not self._next_round(index):
                return
            while not self._slots.acquire(timeout=0.2):
                if self.ended.is_set():
                    return
            if not self._start_run(index):
                self._slots.release()
                return

    def _next_round(self, index: int) -> bool:
        """Chooses a search's next tries once every run so far has ended. False when the sweep has ended, or ends here
        because no run gave the number it looks for."""
        while not self.ended.wait(0.05):
            with self._lock:
                if self._jobs:
                    continue
                runs = self._record["runs"]
                distances = self.spec.distances(runs, index)
                if min(distances) < math.inf:
                    self._points = self.spec.points(distances)
                    return True
                if self._record["failed"] == len(runs):
                    self._end_without_result()
                    return False
                if not any(run["status"] == "completed" for run in runs):
                    why = "none of them completed in the time limit."
                else:
                    names = dict.fromkeys(name.removeprefix(SUMMARY) for run in runs for name in run["values"])
                    gave = ", ".join(list(names)[:20]) or "no numbers"
                    why = f"none of them gave the number {self.spec.goal.metric}. They gave {gave}."
                message = f"The search stopped after {len(runs)} runs: {why}"
                self._end("partial", {"message": message, "code": "no-goal"})
        return False

    def _start_run(self, index: int) -> bool:
        """Starts a run in the slot taken for it. False when the sweep has ended."""
        point, seed = self.spec.child(index)
        with self._lock:
            if self.ended.is_set():
                return False
            try:
                run_id, job = self._launch(
                    index,
                    self.spec.run_params(self._points[point]),
                    seed,
                    lambda run_dir, job: self._run_ended(index, run_dir, job),
                )
            except Exception as exc:  # the directory, the process table: the sweep can't go on
                problem = f"A run of the sweep couldn't be started: {exc}"[:2000]
            else:
                self._jobs[index] = job
                self._record["runs"].append({"index": index, "run_id": run_id, "status": "running", "values": {}})
                if self._record["status"] == "queued":
                    self._record.update(status="running", started_at=now())
                self._save()
                return True
        self.stop(problem, "failed")
        return False

    def _run_ended(self, index: int, run_dir: Path, job: Job) -> None:
        """In the run's watcher thread: records how it ended and its numbers, and frees its slot."""
        try:
            outcome = self._outcome(run_dir, job)
        except Exception as exc:  # what a run left can be anything: the sweep still counts it
            outcome = {"status": "error", "error": f"chaox couldn't read what the run left: {exc}"[:2000]}
        try:
            with self._lock:
                del self._jobs[index]
                next(run for run in self._record["runs"] if run["index"] == index).update(outcome)
                self._record["done"] += 1
                self._record["failed"] += outcome["status"] not in HAS_RESULT
                if self._record["done"] < self.spec.total:
                    self._save()
                elif self._record["failed"] < self.spec.total:
                    self._end("completed", None)
                else:
                    self._end_without_result()
                progress = {
                    "done": self._record["done"],
                    "failed": self._record["failed"],
                    "total": self.spec.total,
                    "running": len(self._jobs),
                }
            if self._on_progress is not None:
                self._on_progress(progress)
        finally:
            self._slots.release()

    def _outcome(self, run_dir: Path, job: Job) -> dict[str, Any]:
        """What the record keeps of a run that has ended: its status, its numbers and, without a result, why."""
        run = run_manifest(run_dir)
        if run is not None and run.get("status") in FINAL_STATUSES:
            status, error = run["status"], run_error(run.get("error"))
        else:
            status, error = failure(job)
        outcome: dict[str, Any] = {
            "status": status,
            "values": run_values(run_dir, run, self.spec.recorded_metrics) if status in RECORDED_STATUSES else {},
            "horizon": run_horizon(run),
        }
        if status not in HAS_RESULT:
            outcome["error"] = describe(error)
        return outcome

    def _end_without_result(self) -> None:
        """Ends the sweep as failed, saying why its first run gave nothing (with the lock held)."""
        first = min(self._record["runs"], key=lambda run: run["index"])
        message = f"None of the sweep's runs ended with a result. The first, {first['run_id']}: {first['error']}"
        self._end("failed", {"message": message, "code": "no-results"})

    def _end(self, status: str, error: dict[str, Any] | None) -> None:
        """Ends the sweep, unless it has ended (with the lock held)."""
        if self._record["status"] in ("queued", "running"):
            self._record.update(status=status, error=error, completed_at=now())
            self._record["seconds"] = round(time.monotonic() - self._started, 3)
        self._save()
        self.ended.set()

    def _save(self) -> None:
        """Writes sweep.json and the results tables (with the lock held)."""
        rows = sweep_rows(self.spec, self._points, self._record["runs"])
        cols = columns(self.spec, rows)
        points = aggregates(self.spec, self._points, rows, cols)
        try:
            write_json(refuse_links(self.dir, "sweep.json"), self._record)
            write_text(refuse_links(self.dir, "results.csv"), runs_csv(self.spec, rows, cols))
            write_text(refuse_links(self.dir, "points.csv"), points_csv(self.spec, points, cols))
        except OSError as exc:
            print(f"chaox: couldn't write the sweep's results to {self.dir}: {exc.strerror or exc}", file=sys.stderr)
