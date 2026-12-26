"""The C12 tools as the local server implements them, independent of the MCP SDK.

``LocalTools.call(name, arguments, apps=...)`` returns ``(structuredContent, text, is_error)``. Errors are tool
results (C12): invalid arguments, unknown runs and simulations, code over 256 KB, the run limit, and anything
that goes wrong reading what a run left (``unavailable``). User code only ever runs in child processes
(``_jobs``); the server itself only parses it (``inspect_source``). Reading files happens in worker threads, so
a large run never holds up the server's other requests.
"""

from __future__ import annotations

import base64
import binascii
import contextlib
import csv
import hashlib
import json
import os
import re
import secrets
import shutil
import sys
import threading
import time
import traceback
from collections.abc import Callable
from dataclasses import dataclass, field
from functools import partial
from pathlib import Path
from typing import Any

import anyio

from .._changes import check_changes
from .._compare import compare, duplicate
from .._data import NAME_RULE, valid_name
from .._files import LinkRefused, refuse_links, write_json
from .._inspect import inspect_source
from .._jobs import GRACE_SECONDS, Job, default_jobs, failure, pid_alive, start_run, wait_for
from .._params import ParamError
from .._results import (
    FINAL_STATUSES,
    RECORDED_STATUSES,
    capped,
    changes_text,
    csv_text,
    file_stat,
    finite,
    first_changes,
    inline_recording,
    inspect_metric,
    logs_tail,
    manifest_file,
    metric_rows,
    metric_summaries,
    read_json,
    read_logs,
    run_error,
    run_manifest,
    safe_file,
)
from .._sweep_runner import SweepRunner
from .._sweep_spec import (
    Spec,
    SpecError,
    TooManyRuns,
    aggregates,
    best_text,
    columns,
    param_formatter,
    parse_spec,
    stored_spec,
    sweep_rows,
)
from .._values import clipped, now, number, show, whole
from .._version import __version__
from ._content import MAX_EXAMPLE_DATA_BYTES, guide_section, search_examples
from ._contract import contract, input_problems, output_problems, tool
from ._project import DataLimit, NotFound, Project, normalize_notes

__all__ = ["LocalTools", "Settings", "ToolError", "default_jobs"]

MAX_CODE_BYTES = 256 * 1024
MAX_INLINE_DATA = 256 * 1024
# A data file put_data_file takes, at most (C16).
MAX_DATA_FILE_BYTES = 5 * 1024 * 1024
# The longest a call waits for a run (C12; a TypeScript client's requests time out after 60 s).
MAX_WAIT_SECONDS = 25
# A result's text summary, at most (data and code a tool was asked for come whole).
MAX_TEXT_CHARS = 24 * 1024
EMPTY_INDEX: dict[str, Any] = {"order": [], "items": {}}
MAX_CHANNELS = 256


class ToolError(Exception):
    def __init__(self, code: str, message: str, detail: Any = None):
        super().__init__(message)
        self.code = code
        self.message = message
        self.detail = detail

    def to_json(self) -> dict[str, Any]:
        error: dict[str, Any] = {"code": self.code, "message": self.message}
        if self.detail is not None:
            error["detail"] = self.detail
        return {"error": error}


@dataclass
class Settings:
    """Local limits: a quick run's and a batch run's time limit, a check's, how many runs at once, how many runs of
    sweeps at once (``jobs``, for all sweeps together), how many runs a sweep may have, and how many data files a
    version may have and how many bytes of them (a Chaox server's defaults, so a simulation moves there as is)."""

    quick_seconds: float = 60.0
    batch_seconds: float = 3600.0
    check_seconds: float = 30.0
    max_runs: int = 4
    grace_seconds: float = GRACE_SECONDS
    jobs: int = field(default_factory=default_jobs)
    max_sweep_runs: int = 200
    max_data_files: int = 20
    max_data_bytes: int = 100 * 1024 * 1024


async def _thread(function, *args, **kwargs):
    return await anyio.to_thread.run_sync(partial(function, *args, **kwargs))


# --- Untrusted values from a run directory, made to fit the output schema ---


def _channel_index(value: Any) -> dict[str, Any]:
    if not isinstance(value, dict) or not isinstance(value.get("items"), dict):
        return dict(EMPTY_INDEX)
    items = {}
    for name, item in list(value["items"].items())[:MAX_CHANNELS]:
        if isinstance(item, dict) and isinstance(item.get("kind"), str):
            clean = {"kind": item["kind"][:40]}
            for key in ("group", "unit"):
                if key in item:
                    clean[key] = clipped(item[key], 200)
            items[str(name)[:200]] = clean
    order = (
        [n for n in value["order"] if isinstance(n, str) and n in items]
        if isinstance(value.get("order"), list)
        else list(items)
    )
    return {"order": order, "items": items}


def _data_file_hint(result: dict[str, Any]) -> None:
    """A run that failed on a data file it doesn't have: its error says how to give it one, as the hosted server's does
    (code alone runs without data files)."""
    error = result.get("error")
    if not isinstance(error, dict) or not isinstance(error.get("data_file"), str):
        return
    name = error["data_file"]
    if result.get("simulation_id") is None:
        hint = (
            f"Code alone runs without data files: save it with save_simulation, put_data_file {name!r} (and any other "
            "file it reads), then run it with simulation_id."
        )
    else:
        hint = f"Add it to simulation {result['simulation_id']} with put_data_file, then run it again."
    error["message"] = f"{error['message']}. {hint}"


def _clip(text: str, limit: int = MAX_TEXT_CHARS) -> str:
    return text if len(text) <= limit else text[: limit - 60] + "\n… (cut short; the structured result has the rest)"


# --- Text summaries for clients that read only the text content ---


def _run_text(result: dict[str, Any], notes: list[str]) -> str:
    rid, status = result["run_id"], result["status"]
    if status in ("queued", "running"):
        steps = f" of {result['steps']}" if result.get("steps") else ""
        lines = [
            f"Run {rid}: {status}, step {result.get('steps_completed') or 0}{steps} "
            f"after {result.get('duration_seconds') or 0:.0f} s.",
            f"Call get_run with run_id {rid!r} (wait_seconds up to {MAX_WAIT_SECONDS}) for the result.",
            *notes,
        ]
        return "\n".join(lines)
    head = f"Run {rid}: {status}"
    if result.get("steps") is not None:
        head += f", {result.get('steps_completed')} of {result['steps']} steps"
    if result.get("t") is not None:
        head += f", t = {show(result['t'])}"
    if result.get("duration_seconds") is not None:
        head += f", {result['duration_seconds']:.2f} s"
    if result.get("seed") is not None:
        head += f", seed {result['seed']}"
    lines = [head + "."]
    if result.get("params"):
        lines.append("Params: " + ", ".join(f"{k[:60]}={show(v)}" for k, v in list(result["params"].items())[:40]))
    if result.get("changes"):
        lines.append("Changed while it ran: " + changes_text(result["changes"]))
    error = result.get("error")
    if error:
        where = []
        if error.get("phase"):
            where.append(error["phase"])
        if error.get("step") is not None:
            where.append(f"after {error['step']} steps")
        if error.get("line"):
            where.append(f"line {error['line']}")
        lines.append(f"Error ({', '.join(where) or 'run'}): {error['message'][:2000]}")
        if error.get("traceback"):
            lines += ["  " + line[:300] for line in error["traceback"].rstrip().splitlines()[-12:]]
        elif error.get("source_line"):
            lines.append(f"    {error['source_line'][:300]}")
    if result.get("summary"):
        lines.append("Summary: " + ", ".join(f"{k[:60]}={show(v)}" for k, v in list(result["summary"].items())[:40]))
    metrics = result.get("metrics") or {}
    if metrics:
        lines.append("Metrics (last; min..max; mean; 10 values over the run):")
        for name, m in list(metrics.items())[:24]:
            points = m["points"]
            trend = (
                [points[round(i * (len(points) - 1) / 9)][1] for i in range(10)]
                if len(points) >= 10
                else [p[1] for p in points]
            )
            lines.append(
                f"  {name[:80]}: {show(m['last'])}; {show(m['min'])}..{show(m['max'])}; mean {show(m['mean'])}; "
                + " ".join(show(v) for v in trend)
            )
        if len(metrics) > 24:
            lines.append(f"  ... and {len(metrics) - 24} more (get_run_data has every value)")
    tail = result.get("logs_tail") or []
    if tail:
        lines.append(f"Log (last {len(tail)}):")
        lines += [f"  [step {e.get('step')}] {e['level']}: {e['message'][:300]}" for e in tail]
    lines += notes
    return _clip("\n".join(lines))


def _check_text(result: dict[str, Any]) -> str:
    from ..cli import _check_report

    try:
        return _clip(_check_report(result))
    except (KeyError, TypeError, ValueError):
        return _clip(json.dumps(result, ensure_ascii=False, default=str))


def _clean_check(result: dict[str, Any]) -> dict[str, Any]:
    """A check result from the child, with its free text and summary capped."""
    out = dict(result)
    if isinstance(out.get("problems"), list):
        out["problems"] = [
            {**p, "message": p["message"][:4000], **({"traceback": p["traceback"][:20000]} if "traceback" in p else {})}
            if isinstance(p, dict) and isinstance(p.get("message"), str) and isinstance(p.get("traceback", ""), str)
            else p
            for p in out["problems"][:100]
        ]
    if isinstance(out.get("summary"), dict):
        out["summary"], _ = capped(out["summary"])
    if isinstance(out.get("logs"), list):
        out["logs"] = [
            {**e, "message": e["message"][:2000]} if isinstance(e, dict) and isinstance(e.get("message"), str) else e
            for e in out["logs"][:50]
        ]
    if "channels" in out:
        out["channels"] = _channel_index(out["channels"])
    return out


def _valid_output(name: str, structured: Any) -> bool:
    problems = output_problems(name, structured)
    for problem in problems[:5]:
        print(f"chaox mcp: {name} result: {problem['path']}: {problem['message']}", file=sys.stderr)
    return not problems


class LocalTools:
    def __init__(self, project: Project, settings: Settings | None = None):
        self.project = project
        self.settings = settings or Settings()
        self.active: dict[str, Job] = {}
        self._lock = threading.Lock()
        # Runs of sweeps: they don't count towards max_runs, and take one of the `jobs` slots each.
        self.sweep_runs: set[str] = set()
        self.sweep_slots = threading.BoundedSemaphore(self.settings.jobs)
        self.sweeps: dict[str, SweepRunner] = {}

    # --- Dispatch ---

    async def call(self, name: str, arguments: dict[str, Any] | None, *, apps: bool = False) -> tuple[Any, str, bool]:
        """Runs a tool: (structuredContent, text, isError). Raises LookupError for a tool that doesn't exist."""
        spec = tool(name)
        if spec is None:
            raise LookupError(f"Unknown tool {name!r}")
        arguments = {} if arguments is None else arguments
        try:
            problems = input_problems(name, arguments)
            if problems:
                first = problems[0]
                where = f"{first['path']}: " if first["path"] else ""
                raise ToolError("invalid-input", f"Invalid arguments for {name}: {where}{first['message']}.", problems)
            structured, text = await getattr(self, f"_{name}")(arguments, apps)
            structured = await _thread(finite, structured)
            if not await _thread(_valid_output, name, structured):
                # A safety net: clients reject a result that doesn't match outputSchema, so say what happened.
                raise ToolError("unavailable", f"chaox mcp made a {name} result that doesn't match its schema.")
            return structured, text, False
        except NotFound as exc:
            error = ToolError("not-found", str(exc))
        except ToolError as exc:
            error = exc
        except LinkRefused as exc:
            error = ToolError(
                "unavailable",
                f"Refused: {exc}, and chaox mcp doesn't read or write through links in its project directory.",
            )
        except OSError as exc:  # the project directory isn't writable, the disk is full...
            error = ToolError(
                "unavailable",
                f"chaox mcp couldn't use its project directory {self.project.root}: {exc.strerror or exc}. "
                "Start it with --dir pointing at a writable directory.",
            )
        except Exception as exc:  # anything else (what a run left behind can be anything): still a tool result
            traceback.print_exc(file=sys.stderr)
            error = ToolError("unavailable", f"chaox mcp couldn't complete {name}: {type(exc).__name__}: {exc}"[:2000])
        return error.to_json(), f"Error ({error.code}): {error.message}", True

    # --- Helpers ---

    @staticmethod
    def _code(arguments: dict[str, Any], key: str = "code") -> str:
        code = arguments[key]
        size = len(code.encode("utf-8"))
        if size > MAX_CODE_BYTES:
            raise ToolError("too-large", f"{key} is {size} bytes; at most {MAX_CODE_BYTES} (256 KB).")
        return code

    @staticmethod
    def _inspect(code: str):
        """inspect_source, or None when the code can't be read at all (it's only parsed, never run)."""
        try:
            return inspect_source(code, "sim.py")
        except Exception:  # a last resort: inspect_source reports problems itself
            return None

    def _params_schema(self, code: str) -> list[dict[str, Any]] | None:
        info = self._inspect(code)
        if info is None or not info.ok:
            return None
        return [spec.to_json(name) for name, spec in info.params.items()]

    def _running(self) -> int:
        with self._lock:
            return self._running_locked()

    def _running_locked(self) -> int:
        return sum(1 for run_id, job in list(self.active.items()) if job.running and run_id not in self.sweep_runs)

    def _check_run_limit(self, running: int) -> None:
        if running >= self.settings.max_runs:
            raise ToolError(
                "limit-reached",
                f"{running} runs are going already, the most this server runs at once "
                f"({self.settings.max_runs}); wait for one with get_run, or start chaox mcp with --max-runs.",
            )

    # --- get_guide, search_examples ---

    async def _get_guide(self, arguments: dict[str, Any], apps: bool):
        topic = arguments.get("topic", "overview")
        heading = None if topic == "overview" else contract()["guide"]["topics"][topic]
        try:
            text = guide_section(heading)
        except LookupError as exc:
            raise ToolError("unavailable", str(exc))
        return {"topic": topic, "text": text, "chaox": __version__}, text

    async def _search_examples(self, arguments: dict[str, Any], apps: bool):
        found = await _thread(search_examples, arguments.get("query"), arguments.get("limit", 5))
        if not found:
            return {"examples": []}, "No examples match; search_examples without a query lists them."
        return {"examples": [e.to_json() for e in found]}, "\n\n".join(_example_text(e) for e in found)

    # --- check_simulation ---

    async def _check_simulation(self, arguments: dict[str, Any], apps: bool):
        code = self._code(arguments)
        request = {"op": "check", "code": code, "params": arguments.get("params")}
        if arguments.get("simulation_id") is not None:
            data_dir = await _thread(self.project.data_dir, arguments["simulation_id"], arguments.get("version"))
            if data_dir is not None:
                request["data_dir"] = str(data_dir)
        job = await _thread(Job, request, timeout=self.settings.check_seconds)
        try:
            if not await job.wait(self.settings.check_seconds + 5):
                job.kill("it didn't finish")
                await job.wait(5)
        finally:
            if job.running:  # the call was cancelled: so is the check
                job.kill("the check was cancelled")
        result = job.answer
        # The answer comes from the process user code ran in: it must be a check result.
        if isinstance(result, dict) and "ok" in result:
            result = _clean_check(result)
            if not await _thread(_valid_output, "check_simulation", result):
                result = None
        else:
            result = None
        if result is None:
            result = await _thread(self._failed_check, code, job)
        return result, _check_text(result)

    def _failed_check(self, code: str, job: Job) -> dict[str, Any]:
        if job.killed:
            message = (
                f"The check took longer than {self.settings.check_seconds:g} s: the file's top level, setup() or "
                "the first step() didn't finish."
            )
        else:
            tail = job.output_tail()
            message = f"The check's process ended (exit code {job.returncode}) before it finished."
            if tail:
                message += f" Its output ended with: {tail[-1500:]}"
        info = self._inspect(code)
        params = [spec.to_json(name) for name, spec in info.params.items()] if info and info.ok else []
        settings = {"steps": 200, "dt": 1.0, **(info.settings if info and info.ok else {})}
        return {
            "ok": False,
            "chaox": __version__,
            "problems": [{"severity": "error", "message": message, "line": None, "phase": "limit"}],
            "params": params,
            "settings": settings,
            "seed": 0,
            "channels": dict(EMPTY_INDEX),
            "setup_seconds": None,
            "step_seconds": None,
            "summary": None,
            "logs": [],
        }

    # --- run_simulation, get_run ---

    async def _run_simulation(self, arguments: dict[str, Any], apps: bool):
        simulation_id = arguments.get("simulation_id")
        if "code" not in arguments and simulation_id is None:
            raise ToolError(
                "invalid-input",
                "Give code (the simulation to run), simulation_id (a saved simulation) or both.",
                [{"path": "", "message": "code or simulation_id is required"}],
            )
        version = arguments.get("version")
        if "code" in arguments:
            code = self._code(arguments)
            if simulation_id is not None:
                saved = await _thread(self.project.get_simulation, simulation_id, version)
                version = saved["version"]
        else:
            saved = await _thread(self.project.get_simulation, simulation_id, version)
            code, version = saved["code"], saved["version"]
        # A run of a saved simulation (its code or a draft of it) gets the data files of the version it runs.
        data_dir = await _thread(self.project.data_dir, simulation_id, version) if simulation_id is not None else None
        self._check_run_limit(self._running())
        info = await _thread(self._inspect, code)
        schema = [spec.to_json(n) for n, spec in info.params.items()] if info is not None and info.ok else None
        changes = arguments.get("changes")
        if changes and info is not None and info.ok:
            try:
                check_changes(info.params, changes)
            except ParamError as exc:
                raise ToolError("invalid-input", str(exc), [{"path": "changes", "message": str(exc)}]) from None
        steps = arguments.get("steps")
        if steps is None and info is not None and info.ok:
            steps = info.settings.get("steps", 200)
        run_id, job = await _thread(
            self._launch,
            code=code,
            kind=arguments.get("kind", "quick"),
            simulation_id=simulation_id,
            version=version,
            params=arguments.get("params") or {},
            changes=changes,
            steps=arguments.get("steps"),
            planned_steps=steps,
            dt=arguments.get("dt"),
            seed=arguments.get("seed", secrets.randbelow(2**32)),
            schema=schema,
            data_dir=data_dir,
        )
        await job.wait(min(arguments.get("wait_seconds", 25), MAX_WAIT_SECONDS))
        return await _thread(self._run_result, run_id, apps)

    def _launch(
        self,
        *,
        code: str,
        kind: str,
        simulation_id: str | None,
        version: int | None,
        params: dict[str, Any],
        changes: list[dict[str, Any]] | None = None,
        steps: int | None,
        planned_steps: int | None,
        dt: float | None,
        seed: int,
        schema: list[dict[str, Any]] | None,
        sweep: tuple[str, int] | None = None,
        on_end: Callable[[Path, Job], None] | None = None,
        data_dir: Path | None = None,
    ) -> tuple[str, Job]:
        """Starts a run in a child process, in a new directory with its record (mcp.json): its id and its job. A run
        of a sweep (``sweep`` is its id and index) doesn't count towards max_runs; ``on_end`` is told once it has
        ended.
        ``data_dir`` is the saved simulation's data files (the version's directory), or None."""
        time_limit = self.settings.quick_seconds if kind == "quick" else self.settings.batch_seconds
        run_id, run_dir = self.project.new_run(simulation_id or ("sweep" if sweep else "sim"))
        record = {
            "run_id": run_id,
            "kind": kind,
            "simulation_id": simulation_id,
            "version": version,
            "params": params,
            **({"changes": changes} if changes else {}),
            "steps": planned_steps,
            "dt": dt,
            "seed": seed,
            "time_limit": time_limit,
            "params_schema": schema,
            "created_at": now(),
            "owner_pid": os.getpid(),
            "child_pid": None,
            "status": "running",
            "error": None,
        }
        if sweep is not None:
            record.update(sweep_id=sweep[0], sweep_index=sweep[1])
        with self._lock:  # no other call starts a run in between; _finish waits for the run to be registered
            try:
                if sweep is None:
                    self._check_run_limit(self._running_locked())
            except ToolError:
                shutil.rmtree(run_dir, ignore_errors=True)
                raise
            job = start_run(
                run_dir,
                code,
                params=params,
                changes=changes,
                seed=seed,
                steps=steps,
                dt=dt,
                time_limit=time_limit,
                data_dir=data_dir,
                grace_seconds=self.settings.grace_seconds,
                on_exit=lambda job: self._finish(run_id, run_dir, record, job, on_end),
            )
            self.active[run_id] = job
            if sweep is not None:
                self.sweep_runs.add(run_id)
            record["child_pid"] = job.pid
            write_json(run_dir / "mcp.json", record)
        return run_id, job

    @staticmethod
    def _cache(run_dir: Path, run: Any) -> dict[str, Any]:
        """The run's metric summaries and log tail, computed once, with the files they were computed from."""
        metrics = safe_file(run_dir, manifest_file(run, "metrics", "metrics.csv"))
        logs = safe_file(run_dir, manifest_file(run, "logs", "logs.jsonl"))
        return {
            "metrics_stat": file_stat(metrics),
            "manifest_stat": file_stat(safe_file(run_dir, "run.json")),
            "metrics": metric_summaries(metrics, run),
            "logs_stat": file_stat(logs),
            "logs_tail": logs_tail(logs),
        }

    def _finish(
        self,
        run_id: str,
        run_dir: Path,
        record: dict[str, Any],
        job: Job,
        on_end: Callable[[Path, Job], None] | None = None,
    ) -> None:
        """When a run's process has ended (in its watcher thread): records how it ended unless its recording says
        so, and computes its summaries for get_run."""
        try:
            with self._lock:  # _run_simulation holds it until the run is registered
                pass
            run = run_manifest(run_dir)
            if run is None:
                status, error = failure(job)
                record.update(status=status, error=error)
            else:
                record.update(status="finished", cache=self._cache(run_dir, run))
            record["finished_at"] = now()
            with contextlib.suppress(OSError):
                write_json(run_dir / "mcp.json", record)
        except Exception:  # the watcher thread must still end the job
            traceback.print_exc(file=sys.stderr)
        finally:
            with self._lock:
                self.active.pop(run_id, None)
                self.sweep_runs.discard(run_id)
            if on_end is not None:
                try:
                    on_end(run_dir, job)
                except Exception:
                    traceback.print_exc(file=sys.stderr)

    async def _get_run(self, arguments: dict[str, Any], apps: bool):
        run_id = arguments["run_id"]
        run_dir = await _thread(self.project.run_dir, run_id)
        wait = min(arguments.get("wait_seconds", 0), MAX_WAIT_SECONDS)
        job = self.active.get(run_id)
        if job is not None:
            await job.wait(wait)
        elif wait > 0:
            # Another chaox mcp may be running it: wait for its recording or its record to change.
            deadline = time.monotonic() + wait
            while time.monotonic() < deadline and await _thread(self._owned_elsewhere, run_dir):
                await anyio.sleep(0.5)
        return await _thread(self._run_result, run_id, apps)

    @staticmethod
    def _owned_elsewhere(run_dir: Path) -> bool:
        """A run without its recording yet whose record says another live chaox mcp runs it."""
        if (run_dir / "run.json").is_file():
            return False
        record = read_json(run_dir / "mcp.json")
        return (
            isinstance(record, dict)
            and record.get("status") == "running"
            and pid_alive(record.get("owner_pid"))
            and pid_alive(record.get("child_pid"))
        )

    def _run_result(self, run_id: str, apps: bool) -> tuple[dict[str, Any], str]:
        run_dir = self.project.run_dir(run_id)
        record = read_json(run_dir / "mcp.json")
        record = record if isinstance(record, dict) else {}
        job = self.active.get(run_id)
        kind = record.get("kind") if record.get("kind") in ("quick", "batch", "browser") else "quick"
        schema = record.get("params_schema") if isinstance(record.get("params_schema"), list) else None
        params, params_note = capped(record.get("params"))
        changes = first_changes(record.get("changes"))
        result: dict[str, Any] = {
            "run_id": run_id,
            "status": "running",
            "kind": kind,
            "simulation_id": clipped(record.get("simulation_id"), 128),
            "steps": whole(record.get("steps")),
            "steps_completed": 0,
            "t": None,
            "seed": whole(record.get("seed")),
            "params": params or {},
            "duration_seconds": None,
            "summary": None,
            "error": None,
            "metrics": {},
            "channels": dict(EMPTY_INDEX),
            "logs_tail": [],
            "url": None,
            "recording": None,
            "params_schema": schema,
            "path": str(run_dir.resolve()),
        }
        notes: list[str] = []
        run = run_manifest(run_dir)
        if job is not None and job.running:
            progress = read_json(job.progress)
            progress = progress if isinstance(progress, dict) else {}
            result.update(
                steps_completed=whole(progress.get("step")) or 0,
                t=number(progress.get("t")),
                duration_seconds=round(time.monotonic() - job.started, 3),
            )
        elif run is not None and str(run.get("format", "")).startswith("chaox-run/"):
            status = run.get("status") if run.get("status") in FINAL_STATUSES else "error"
            params, params_note = capped(run.get("params"))
            changes = first_changes(run.get("changes"))
            summary, summary_note = capped(run.get("summary"))
            cache = record.get("cache") if isinstance(record.get("cache"), dict) else {}
            metrics_path = safe_file(run_dir, manifest_file(run, "metrics", "metrics.csv"))
            logs_path = safe_file(run_dir, manifest_file(run, "logs", "logs.jsonl"))
            fresh = (
                cache.get("manifest_stat") == file_stat(safe_file(run_dir, "run.json"))
                and cache.get("metrics_stat") == file_stat(metrics_path)
                and cache.get("logs_stat") == file_stat(logs_path)
                and isinstance(cache.get("metrics"), dict)
                and isinstance(cache.get("logs_tail"), list)
            )
            if not fresh:
                # Computed once more (a run `chaox run` made, or files that changed), then kept for next time.
                cache = self._cache(run_dir, run)
                with contextlib.suppress(OSError):
                    write_json(refuse_links(run_dir, "mcp.json"), {**record, "cache": cache})
            result.update(
                status=status,
                steps=whole(run.get("steps")),
                steps_completed=whole(run.get("steps_completed")),
                t=number(run.get("t")),
                seed=whole(run.get("seed")),
                params=params or {},
                duration_seconds=number(run.get("duration_seconds")),
                summary=summary,
                error=run_error(run.get("error")),
                metrics=cache["metrics"],
                channels=_channel_index(run.get("channels")),
                logs_tail=cache["logs_tail"],
            )
            if summary_note:
                notes.append(f"Summary: {summary_note}.")
            if status in RECORDED_STATUSES and apps:
                files = inline_recording(run_dir, run)
                if files is not None:
                    result["recording"] = {"inline": files}
                else:
                    notes.append(f"The recording is too large to show inline (over 5 MB): chaox view {result['path']}")
        elif record.get("status") in ("failed", "error", "canceled"):
            result.update(status=record["status"], error=run_error(record.get("error")))
        elif self._owned_elsewhere(run_dir):
            notes.append(f"Another chaox mcp server (pid {record['owner_pid']}) is running it.")
        else:
            result.update(
                status="error",
                error={"message": "The run stopped when the chaox mcp server that started it exited."},
            )
        if changes:
            result["changes"] = changes
        if params_note:
            notes.append(f"Params: {params_note}.")
        _data_file_hint(result)
        return result, _run_text(result, notes)

    # --- compare_runs ---

    async def _compare_runs(self, arguments: dict[str, Any], apps: bool):
        return await _thread(self._compare, arguments)

    def _compare(self, arguments: dict[str, Any]) -> tuple[dict[str, Any], str]:
        run_ids = list(arguments["run_ids"])
        again = duplicate(run_ids)
        if again is not None:
            raise ToolError("invalid-input", f"run_ids lists {again} twice; give each run once.")
        # Without the recordings: a comparison never shows a player.
        results = [self._run_result(run_id, False)[0] for run_id in run_ids]
        return compare(results, arguments.get("metrics"), arguments.get("points", 20))

    # --- inspect_metric ---

    async def _inspect_metric(self, arguments: dict[str, Any], apps: bool):
        return await _thread(self._metric_evidence, arguments)

    def _metric_evidence(self, args: dict[str, Any]) -> tuple[dict[str, Any], str]:
        run_id = args["run_id"]
        directory = self.project.run_dir(run_id)
        run = run_manifest(directory)
        path = safe_file(directory, "metrics.csv")
        if run is None or run.get("status") not in RECORDED_STATUSES or path is None:
            raise ToolError("not-found", "The run has no completed recording to inspect.")
        completed = run.get("steps_completed")
        if type(completed) is not int or not 0 <= completed <= 2_147_483_647:
            raise ToolError("unavailable", "The recorded step count is invalid.")
        if not 0 <= args.get("from_step", 0) <= args.get("to_step", completed) <= completed:
            raise ToolError("invalid-input", f"Expected 0 <= from_step <= to_step <= {completed} steps completed.")
        if "relation" in args and "threshold" not in args:
            raise ToolError("invalid-input", "relation requires threshold.")
        if "threshold" in args and number(args["threshold"]) is None:
            raise ToolError("invalid-input", "threshold must be a finite number.")
        try:
            result = inspect_metric(path, run, args)
        except (KeyError, TypeError, ValueError, csv.Error) as exc:
            raise ToolError("unavailable", "The metric recording is incomplete or invalid.") from exc
        except LookupError as exc:
            raise ToolError("not-found", str(exc)) from exc
        return result, json.dumps(result, allow_nan=False)

    # --- get_run_data ---

    async def _get_run_data(self, arguments: dict[str, Any], apps: bool):
        return await _thread(self._run_data, arguments)

    def _run_data(self, arguments: dict[str, Any]) -> tuple[dict[str, Any], str]:
        run_id, what = arguments["run_id"], arguments["what"]
        run_dir = self.project.run_dir(run_id)
        fmt = arguments.get("format", "csv")
        every = arguments.get("every", 1)
        max_rows = arguments.get("max_rows", 10000)
        run = run_manifest(run_dir)
        default = "metrics.csv" if what == "metrics" else "logs.jsonl"
        path = safe_file(run_dir, manifest_file(run, what, default)) if run is not None else None
        header = ["step", "t", "name", "value"] if what == "metrics" else ["step", "t", "level", "message"]
        rows: list[list[Any]] = []
        truncated = False
        if path is not None:
            names = set(arguments["names"]) if what == "metrics" and arguments.get("names") else None
            source = (
                ([s, t, n, v] for s, t, n, v in metric_rows(path) if names is None or n in names)
                if what == "metrics"
                else ([e["step"], e["t"], e["level"], e["message"]] for e in read_logs(path))
            )
            for row in source:
                if every > 1 and (row[0] is None or row[0] % every):
                    continue
                if len(rows) >= max_rows:
                    truncated = True
                    break
                rows.append(finite(row))
        data: Any = csv_text(header, rows) if fmt == "csv" else [dict(zip(header, row, strict=True)) for row in rows]
        encoded = data if fmt == "csv" else json.dumps(data, ensure_ascii=False)
        result: dict[str, Any] = {"format": fmt, "rows": len(rows), "truncated": truncated}
        if path is None:
            note = "The run is still going (or has no recording): its data is written when it ends."
            result["data"] = data
            return result, note
        more = " (truncated at max_rows)" if truncated else ""
        if len(encoded.encode("utf-8")) <= MAX_INLINE_DATA:
            result["data"] = data
            return result, f"{len(rows)} {what} rows{more}:\n{encoded}"
        out_dir = refuse_links(run_dir, "data")
        out_dir.mkdir(exist_ok=True)
        key = json.dumps([what, sorted(arguments.get("names") or []), every, max_rows, fmt])
        out = refuse_links(out_dir, f"{what}-{hashlib.sha256(key.encode()).hexdigest()[:8]}.{fmt}")
        out.write_text(encoded, encoding="utf-8")
        result["path"] = str(out.resolve())
        return result, f"{len(rows)} {what} rows{more} are over 256 KB, so they are in {result['path']}."

    # --- save_simulation, list_simulations, get_simulation ---

    async def _save_simulation(self, arguments: dict[str, Any], apps: bool):
        return await _thread(self._save, arguments)

    def _save(self, arguments: dict[str, Any]) -> tuple[dict[str, Any], str]:
        code = self._code(arguments)
        notes = arguments.get("notes")
        if notes is not None and not (arguments.get("new_version") and arguments.get("simulation_id")):
            raise ToolError(
                "invalid-input",
                "notes go with simulation_id and new_version: they describe the version new_version locks. "
                "Leave notes out to save without a new version.",
            )
        try:
            normalize_notes(notes)
        except ValueError as error:
            raise ToolError("invalid-input", str(error)) from None
        info = self._inspect(code)
        if info is None or not info.ok:
            problems = [p.to_json() for p in info.problems if p.severity == "error"] if info else []
            summary = "; ".join(
                f"line {p['line']}: {p['message']}" if p.get("line") else p["message"] for p in problems
            )
            raise ToolError(
                "invalid-input",
                f"The code has errors, so it wasn't saved: {summary or 'it could not be read'}. "
                "Fix them (check_simulation shows them) and save again.",
                problems,
            )
        simulation_id, version = self.project.save_simulation(
            code,
            arguments["name"],
            arguments.get("description"),
            arguments.get("readme"),
            arguments.get("simulation_id"),
            bool(arguments.get("new_version", False)),
            notes,
        )
        schema = [spec.to_json(name) for name, spec in info.params.items()]
        result = {"simulation_id": simulation_id, "version": version, "url": None, "params_schema": schema}
        text = f"Saved simulation {simulation_id} version {version} in {self.project.simulations / simulation_id}."
        # Saving never runs the code, so code that reads data files the simulation doesn't have yet is saved too
        # (as a Chaox server saves it): say which, so they get put.
        have = {f["name"] for f in self.project.data_files(simulation_id, version)}
        missing = [name for name in info.data if name not in have]
        if missing:
            text += (
                f" It reads data files it doesn't have yet: {', '.join(repr(n) for n in missing[:20])}; "
                "put_data_file adds them."
            )
        return result, text

    async def _list_simulations(self, arguments: dict[str, Any], apps: bool):
        if arguments.get("scope", "workspace") == "public":
            return {"simulations": []}, "The local server has no public gallery (hosted Chaox servers have one)."
        found = await _thread(
            self.project.list_simulations,
            arguments.get("query"),
            arguments.get("limit", 20),
            arguments.get("packages"),
            arguments.get("has_data_files"),
        )
        if not found:
            return {"simulations": []}, "No saved simulations match."
        lines = [f"{s['id']}: {s['name']}" + (f" ({s['description']})" if s["description"] else "") for s in found]
        return {"simulations": found}, _clip("\n".join(lines))

    async def _get_simulation(self, arguments: dict[str, Any], apps: bool):
        return await _thread(self._get, arguments)

    def _get(self, arguments: dict[str, Any]) -> tuple[dict[str, Any], str]:
        sim = self.project.get_simulation(arguments["simulation_id"], arguments.get("version"))
        sim["params_schema"] = self._params_schema(sim["code"]) or []
        sim["data_files"] = self.project.data_files(sim["id"], sim["version"], previews=True)
        versions = ", ".join(f"{v['version']}{' (locked)' if v['locked'] else ''}" for v in sim["versions"])
        text = (
            f"Simulation {sim['id']}: {sim['name']}, version {sim['version']} (versions {versions}).\n"
            + (f"{sim['description']}\n" if sim["description"] else "")
            + _data_files_text(sim["data_files"])
            + _version_notes_text(sim["versions"])
            + (f"README:\n{_fenced(sim['readme'], 'markdown')}\n" if sim.get("readme") else "")
            + _fenced(sim["code"], "python")
        )
        return sim, text

    # --- put_data_file, get_data_file, delete_data_file ---

    @staticmethod
    def _data_name(name: str) -> str:
        # The schema's pattern ends in $, which also matches before a final newline: check the name exactly.
        if not valid_name(name):
            raise ToolError(
                "invalid-input",
                f"{name[:200]!r} isn't a data file name: {NAME_RULE}, at most 100 characters, e.g. cities.csv.",
                [{"path": "name", "message": NAME_RULE}],
            )
        return name

    async def _put_data_file(self, arguments: dict[str, Any], apps: bool):
        return await _thread(self._put_data, arguments)

    def _put_data(self, arguments: dict[str, Any]) -> tuple[dict[str, Any], str]:
        simulation_id, name = arguments["simulation_id"], self._data_name(arguments["name"])
        if ("text" in arguments) == ("base64" in arguments):
            raise ToolError(
                "invalid-input",
                "Give the file's content as text or as base64: one of them, not both.",
                [{"path": "", "message": "exactly one of text or base64 is required"}],
            )
        if "text" in arguments:
            try:
                data = arguments["text"].encode("utf-8")
            except UnicodeEncodeError:
                raise ToolError("invalid-input", "text isn't valid Unicode; send the file as base64 instead.")
        else:
            try:
                data = base64.b64decode(arguments["base64"], validate=True)
            except (binascii.Error, ValueError):
                raise ToolError("invalid-input", "base64 isn't valid base64 (the standard alphabet, with padding).")
        if len(data) > MAX_DATA_FILE_BYTES:
            raise ToolError("too-large", f"The file is {len(data)} bytes; at most {MAX_DATA_FILE_BYTES} (5 MB).")
        try:
            version, file, files = self.project.put_data_file(
                simulation_id,
                name,
                data,
                max_files=self.settings.max_data_files,
                max_bytes=self.settings.max_data_bytes,
            )
        except DataLimit as exc:
            raise ToolError("limit-reached", str(exc), {"limit": exc.limit, "max": exc.maximum})
        result = {"simulation_id": simulation_id, "version": version, "file": file, "data_files": files}
        text = (
            f"Put {name} ({file['size']} bytes, sha256 {file['sha256']}) into simulation {simulation_id} version "
            f"{version}. Its code reads it with cx.data({name!r}).\n" + _data_files_text(files)
        )
        return result, text

    async def _get_data_file(self, arguments: dict[str, Any], apps: bool):
        return await _thread(self._get_data, arguments)

    def _get_data(self, arguments: dict[str, Any]) -> tuple[dict[str, Any], str]:
        result = self.project.read_data_file(
            arguments["simulation_id"],
            self._data_name(arguments["name"]),
            arguments.get("version"),
            arguments.get("max_bytes", 64 * 1024),
        )
        head = f"{result['name']}: {result['size']} bytes, sha256 {result['sha256']}, at {result['path']}."
        if "text" not in result:
            return result, f"{head} It isn't UTF-8 text, so no content comes back here."
        more = " It goes on (truncated); the path has the whole file." if result["truncated"] else ""
        return result, f"{head}{more}\n{result['text']}"

    async def _delete_data_file(self, arguments: dict[str, Any], apps: bool):
        return await _thread(self._delete_data, arguments)

    def _delete_data(self, arguments: dict[str, Any]) -> tuple[dict[str, Any], str]:
        simulation_id, name = arguments["simulation_id"], self._data_name(arguments["name"])
        version, files = self.project.delete_data_file(simulation_id, name)
        result = {"simulation_id": simulation_id, "version": version, "data_files": files}
        return result, f"Deleted {name} from simulation {simulation_id} version {version}.\n" + _data_files_text(files)

    # --- sweep, get_sweep ---

    async def _sweep(self, arguments: dict[str, Any], apps: bool):
        simulation_id = arguments.get("simulation_id")
        if "code" not in arguments and simulation_id is None:
            raise ToolError(
                "invalid-input",
                "Give code (the simulation to sweep), simulation_id (a saved simulation) or both.",
                [{"path": "", "message": "code or simulation_id is required"}],
            )
        version = arguments.get("version")
        if "code" in arguments:
            code = self._code(arguments)
            if simulation_id is not None:
                version = (await _thread(self.project.get_simulation, simulation_id, version))["version"]
        else:
            saved = await _thread(self.project.get_simulation, simulation_id, version)
            code, version = saved["code"], saved["version"]
        data_dir = await _thread(self.project.data_dir, simulation_id, version) if simulation_id is not None else None
        info = await _thread(self._inspect, code)
        if info is None or not info.ok:
            problems = [p.to_json() for p in info.problems if p.severity == "error"] if info else []
            summary = "; ".join(
                f"line {p['line']}: {p['message']}" if p.get("line") else p["message"] for p in problems
            )
            raise ToolError(
                "invalid-input",
                f"The code can't be swept: {summary or 'it could not be read'}. Check it and fix it first.",
                problems,
            )
        schema = [spec.to_json(n) for n, spec in info.params.items()]
        try:
            spec = parse_spec(arguments, schema, self.settings.max_sweep_runs)
        except TooManyRuns as exc:
            raise ToolError(
                "limit-reached", exc.problems[0]["message"], {"limit": "max_sweep_runs", "max": exc.maximum}
            )
        except SpecError as exc:
            first = exc.problems[0]
            raise ToolError("invalid-input", f"Invalid sweep: {first['path']}: {first['message']}", exc.problems)

        sweep_id, sweep_dir = await _thread(self.project.new_sweep, simulation_id or "sweep")

        def launch(
            index: int, params: dict[str, Any], seed: int, on_end: Callable[[Path, Job], None]
        ) -> tuple[str, Job]:
            return self._launch(
                code=code,
                kind=spec.kind,
                simulation_id=simulation_id,
                version=version,
                params=params,
                steps=spec.steps,
                planned_steps=spec.steps if spec.steps is not None else info.settings.get("steps", 200),
                dt=spec.dt,
                seed=seed,
                schema=schema,
                sweep=(sweep_id, index),
                on_end=on_end,
                data_dir=data_dir,
            )

        about = {
            "simulation_id": simulation_id,
            "version": version,
            "code_sha256": hashlib.sha256(code.encode("utf-8")).hexdigest(),
            "owner_pid": os.getpid(),
        }
        runner = await _thread(SweepRunner, spec, sweep_dir, launch, self.sweep_slots, about)
        with self._lock:
            self.sweeps[sweep_id] = runner
        runner.start()
        await wait_for(runner.ended, min(arguments.get("wait_seconds", 25), MAX_WAIT_SECONDS))
        return await _thread(self._sweep_result, sweep_id)

    async def _get_sweep(self, arguments: dict[str, Any], apps: bool):
        sweep_id = arguments["sweep_id"]
        sweep_dir = await _thread(self.project.sweep_dir, sweep_id)
        wait = min(arguments.get("wait_seconds", 0), MAX_WAIT_SECONDS)
        runner = self.sweeps.get(sweep_id)
        if runner is not None:
            await wait_for(runner.ended, wait)
        elif wait > 0:
            # Another chaox mcp may be running it: wait for its record to say it ended.
            deadline = time.monotonic() + wait
            while time.monotonic() < deadline:
                record = await _thread(read_json, sweep_dir / "sweep.json")
                if not (
                    isinstance(record, dict)
                    and record.get("status") in ("queued", "running")
                    and pid_alive(record.get("owner_pid"))
                ):
                    break
                await anyio.sleep(0.5)
        return await _thread(self._sweep_result, sweep_id)

    async def _cancel_sweep(self, arguments: dict[str, Any], apps: bool):
        sweep_id = arguments["sweep_id"]
        sweep_dir = await _thread(self.project.sweep_dir, sweep_id)
        runner = self.sweeps.get(sweep_id)
        if runner is not None:
            before = await _thread(runner.stop)
        else:
            record = await _thread(read_json, refuse_links(sweep_dir, "sweep.json"))
            before = record.get("status") if isinstance(record, dict) else None
            if before in ("queued", "running") and pid_alive(record.get("owner_pid")):
                raise ToolError(
                    "unavailable",
                    f"Another chaox mcp server (pid {record['owner_pid']}) is running sweep {sweep_id!r}; only that "
                    "server can cancel it. Stopping that server stops the sweep too.",
                )
        result, text = await _thread(self._sweep_result, sweep_id)
        if before in ("queued", "running") and runner is not None:
            lead = f"Cancelled sweep {sweep_id}: no more of its runs start, and the runs still going were stopped."
        else:
            lead = f"Sweep {sweep_id} had ended already ({result['status']}); cancelling it changed nothing."
        return result, f"{lead}\n{text}"

    def _sweep_result(self, sweep_id: str) -> tuple[dict[str, Any], str]:
        sweep_dir = self.project.sweep_dir(sweep_id)
        runner = self.sweeps.get(sweep_id)
        record = runner.snapshot() if runner is not None else read_json(refuse_links(sweep_dir, "sweep.json"))
        if not isinstance(record, dict) or not isinstance(record.get("spec"), dict):
            raise ToolError("unavailable", f"Sweep {sweep_id!r} is damaged: its sweep.json can't be read.")
        status = record.get("status") if record.get("status") in SWEEP_STATUSES else "failed"
        error = record.get("error") if isinstance(record.get("error"), dict) else None
        runs = [r for r in record.get("runs") or [] if isinstance(r, dict)]
        if status in ("queued", "running") and runner is None and not pid_alive(record.get("owner_pid")):
            # Its server stopped (its runs were stopped with it); the runs that ended are kept.
            status = "partial"
            error = {
                "message": "The chaox mcp server running this sweep stopped before it finished; the runs that ended "
                "are kept. Start a new sweep for the rest.",
                "code": "server-stopped",
            }
            runs = [r for r in runs if r.get("status") not in ("queued", "running")]
        spec = stored_spec(record["spec"])
        points = spec.points(spec.distances(runs))
        rows = sweep_rows(spec, points, runs)
        cols = columns(spec, rows)
        result: dict[str, Any] = {
            "sweep_id": sweep_id,
            "status": status,
            "total": whole(record.get("total")) or spec.total,
            "done": whole(record.get("done")) or 0,
            "failed": whole(record.get("failed")) or 0,
            "running": sum(1 for r in runs if r.get("status") in ("queued", "running")),
            "points": aggregates(spec, points, rows, cols, limit=MAX_SWEEP_POINTS),
            "points_total": len(points),
            "error": {
                "message": str(error.get("message", ""))[:4000],
                **({"code": str(error["code"])} if error.get("code") else {}),
            }
            if error
            else None,
            "results_url": None,
            "url": None,
            "path": str(sweep_dir.resolve()),
        }
        return result, _sweep_text(result, cols, spec)


def _fenced(text: str, info: str) -> str:
    """``text`` in a Markdown fence longer than any run of backticks in it."""
    longest = max((len(run) for run in re.findall(r"`+", text)), default=0)
    fence = "`" * max(3, longest + 1)
    return f"{fence}{info}\n{text.rstrip(chr(10))}\n{fence}"


def _example_text(example: Any) -> str:
    """An example for the text content: its title, description, data files (their text too) and code."""
    packages = ", ".join(example.packages) or "no extra packages"
    parts = [f"## {example.title} (id {example.id}; {packages})"]
    if example.description:
        parts.append(example.description)
    if example.data_files:
        names = ", ".join(f["name"] for f in example.data_files)
        parts.append(f"It reads data files ({names}): save it, then put_data_file each one before you run it.")
        for f in example.data_files:
            if "text" in f:
                parts.append(f"{f['name']} ({f['size']} bytes):\n{_fenced(f['text'], 'text')}")
            elif "base64" in f:
                parts.append(
                    f"{f['name']} ({f['size']} bytes), binary: its content is in the structured result, as base64."
                )
            else:
                parts.append(
                    f"{f['name']} ({f['size']} bytes), larger than {MAX_EXAMPLE_DATA_BYTES} bytes, so its content "
                    "doesn't come with the example."
                )
    parts.append(_fenced(example.code, "python"))
    return "\n\n".join(parts)


def _version_notes_text(versions: list[dict[str, Any]]) -> str:
    """The versions' notes for a text summary, newest first (nothing when none has notes)."""
    noted = [v for v in reversed(versions) if v.get("notes")]
    if not noted:
        return ""
    lines = ["Version notes (newest first):"]
    for v in noted:
        first, *rest = v["notes"].splitlines()
        lines.append(f"  v{v['version']}: {first}")
        lines += [f"    {line}" for line in rest]
    return _clip("\n".join(lines), 4000) + "\n"


def _data_files_text(files: list[dict[str, Any]]) -> str:
    """The data files for a text summary: names and sizes, and the start of each preview."""
    if not files:
        return "Data files: none.\n"
    lines = [f"Data files ({len(files)}; the code reads them with cx.data(name)):"]
    for f in files:
        lines.append(f"  {f['name']} ({f['size']} bytes)")
        if f.get("preview"):
            lines += ["    " + line[:200] for line in f["preview"].splitlines()[:5]]
    return _clip("\n".join(lines), 8000) + "\n"


MAX_SWEEP_POINTS = 200
SWEEP_STATUSES = ("queued", "running", "completed", "partial", "canceled", "failed")


def _sweep_text(result: dict[str, Any], cols: list[str], spec: Spec) -> str:
    lines = [
        f"Sweep {result['sweep_id']}: {result['status']}, {result['done']} of {result['total']} runs done "
        f"({result['failed']} without a result, {result['running']} running), {result['points_total']} points."
    ]
    if result.get("error"):
        lines.append(result["error"]["message"])
    if result["status"] in ("queued", "running"):
        lines.append(
            f"Call get_sweep with sweep_id {result['sweep_id']!r} (wait_seconds up to {MAX_WAIT_SECONDS}) to follow it."
        )
    # Values from a range print with the digits that tell them apart (0.311, not 0.311111111111).
    param = param_formatter([point["params"] for point in result["points"]])
    if spec.goal is not None:
        lines.append(best_text(spec, result["points"], param))
    if result["points"]:
        horizon = result["points"][0]["coverage"]["horizon"]
        if horizon == "mixed":
            lines.append("Incompatible endpoints. Inspect the run rows instead of comparing means.")
        else:
            lines.append("Only completed runs at the common full horizon count.")
    shown = cols[:6]
    for point in result["points"][:20]:
        params = ", ".join(f"{k}={param(k, v)}" for k, v in point["params"].items())
        stats = (
            "; ".join(
                f"{c} {show(point['metrics'][c]['mean'])}"
                + (f" ± {show(point['metrics'][c]['std'])}" if point["metrics"][c]["std"] is not None else "")
                if point["metrics"][c]["mean"] is not None
                else f"{c} -"
                for c in shown
            )
            or "no values"
        )
        lines.append(f"  {params} (n={point['n']}): {stats}")
    if result["points_total"] > 20:
        lines.append(f"  … {result['points_total'] - 20} more points in the structured result and {result['path']}.")
    lines.append(f"Results: {result['path']}/results.csv (a row per run) and points.csv.")
    return _clip("\n".join(lines))
