"""``chaox sweep``: run a simulation over a grid, a random sample or a search of parameter values, on this machine.

The spec, its rules and limits, the results tables and the numbers in them (``_sweep_spec``, C15) and the running of the
sweep (``_sweep_runner``) are those of ``chaox mcp``'s sweep tool, so a sweep means the same here, in a local agent and
on a Chaox server. This module has what the command adds: its options, where its runs go, and its report.

It only needs the standard library (and numpy, in the runs): ``pip install chaox`` is enough.
"""

from __future__ import annotations

import contextlib
import math
import shutil
import sys
import threading
from collections.abc import Callable
from pathlib import Path
from typing import Any

from ._jobs import SWEEP_STOPPED, Job, start_run
from ._params import ParamError, ParamSpec
from ._results import run_manifest
from ._sweep_runner import Launch
from ._sweep_spec import (
    HAS_RESULT,
    MAX_AXIS_VALUES,
    MAX_SEEDS,
    Spec,
    aggregates,
    best_text,
    columns,
    param_formatter,
    stored_spec,
    sweep_rows,
)

__all__ = ["AxisError", "launcher", "parse_assignment", "parse_seeds", "progress_line", "report", "result"]

# A quick run's and a batch run's time limit: chaox mcp's defaults (and a Chaox server's).
QUICK_SECONDS = 60.0
BATCH_SECONDS = 3600.0
# What the report prints at most; points.csv has every point and column.
SHOWN_POINTS = 40
SHOWN_COLUMNS = 4
# Points in --json output, as get_sweep's points.
JSON_POINTS = 200
# Runs without a result the report names (sweep.json has every run's error).
SHOWN_FAILURES = 3


class AxisError(ValueError):
    """A -p value that can't be read: reported as a usage error."""


def _number_text(text: str, item: str) -> float:
    try:
        value = float(text)
    except ValueError:
        raise AxisError(f"-p {item}: {text.strip()!r} isn't a number") from None
    if not math.isfinite(value):
        raise AxisError(f"-p {item}: {text.strip()!r} isn't a finite number")
    return value


def parse_assignment(item: str, specs: dict[str, ParamSpec]) -> tuple[str, str, Any]:
    """One ``-p NAME=...``: ``(name, "value", v)`` fixes a parameter, ``(name, "axis", node)`` sweeps it, with
    ``node`` a list of values or a range ``{from, to, count, log}`` as the sweep tool takes them.

    ``lo:hi:n`` (and ``lo:hi:n:log``) is a range of a number or integer parameter (``lo:hi`` and ``lo:hi:log`` for a
    random sweep), ``a,b,c`` a list, and anything else one value. A choice whose option has a comma stays one value.
    """
    name, sep, text = item.partition("=")
    name = name.strip()
    if not sep or not name:
        raise AxisError(f"-p {item!r}: expected NAME=VALUE, NAME=LO:HI:N or NAME=A,B,C")
    spec = specs.get(name)
    if spec is None:
        known = ", ".join(specs) or "none declared"
        raise AxisError(f"-p {item!r}: unknown parameter {name!r} (parameters: {known})")
    try:
        if spec.kind in ("number", "integer") and ":" in text:
            parts = [part.strip() for part in text.split(":")]
            log = parts[-1].lower() == "log"
            if log:
                parts = parts[:-1]
            if len(parts) not in (2, 3):
                raise AxisError(
                    f"-p {item!r}: a range is LO:HI:N (N values), LO:HI:N:log on a log scale, or LO:HI with --samples"
                )
            node: dict[str, Any] = {"from": _number_text(parts[0], item), "to": _number_text(parts[1], item)}
            if len(parts) == 3:
                try:
                    count = int(parts[2])
                except ValueError:
                    raise AxisError(f"-p {item!r}: N, how many values, must be a whole number") from None
                if not 1 <= count <= MAX_AXIS_VALUES:
                    raise AxisError(f"-p {item!r}: N must be from 1 to {MAX_AXIS_VALUES}")
                node["count"] = count
            node["log"] = log
            return name, "axis", node
        if "," in text and not (spec.kind == "choice" and _is_option(spec, text)):
            parts = [part.strip() for part in text.split(",")]
            if any(not part for part in parts):
                raise AxisError(f"-p {item!r}: an empty value in the list")
            if len(parts) > MAX_AXIS_VALUES:
                raise AxisError(f"-p {item!r}: at most {MAX_AXIS_VALUES} values")
            return name, "axis", [spec.parse(part, name) for part in parts]
        return name, "value", spec.parse(text, name)
    except ParamError as exc:
        raise AxisError(f"-p {item!r}: {exc}") from None


def _is_option(spec: ParamSpec, text: str) -> bool:
    try:
        spec.parse(text, "parameter")
    except ParamError:
        return False
    return True


def parse_seeds(text: str) -> int | list[int]:
    """``--seeds``: a count k (seeds 1 to k) or a comma-separated list."""
    try:
        if "," not in text:
            count = int(text)
            if not 1 <= count <= MAX_SEEDS:
                raise AxisError(f"--seeds {text}: a count is from 1 to {MAX_SEEDS}")
            return count
        seeds = [int(part) for part in text.split(",")]
    except ValueError:
        raise AxisError(f"--seeds {text}: give a count (3) or a list of seeds (1,7,42)") from None
    if len(seeds) > MAX_SEEDS:
        raise AxisError(f"--seeds: at most {MAX_SEEDS} seeds")
    if any(not 0 <= seed <= 2**32 - 1 for seed in seeds):
        raise AxisError(f"--seeds {text}: seeds are from 0 to {2**32 - 1}")
    return seeds


def launcher(spec: Spec, code: str, filename: str, directory: Path, time_limit: float, data_dir: Path | None) -> Launch:
    """Starts the sweep's runs in ``<directory>/runs/<run id>``, each named after its index, point and seed."""
    width = max(4, len(str(spec.total - 1)))

    def launch(index: int, params: dict[str, Any], seed: int, on_end: Callable[[Path, Job], None]) -> tuple[str, Job]:
        run_id = f"{index:0{width}d}-p{spec.child(index)[0]}-s{seed}"
        run_dir = directory / "runs" / run_id
        run_dir.mkdir(parents=True)

        def ended(job: Job) -> None:
            on_end(run_dir, job)
            if job.killed == SWEEP_STOPPED and run_manifest(run_dir) is None:
                shutil.rmtree(run_dir, ignore_errors=True)  # a part of a recording, which nothing reads

        job = start_run(
            run_dir,
            code,
            params=params,
            seed=seed,
            steps=spec.steps,
            dt=spec.dt,
            time_limit=time_limit,
            filename=filename,
            data_dir=data_dir,
            on_exit=ended,
        )
        return run_id, job

    return launch


# --- What the command prints ---


def result(record: dict[str, Any], spec: Spec, directory: Path, limit: int | None = JSON_POINTS) -> dict[str, Any]:
    """The sweep as get_sweep returns one (its points capped at ``limit``), plus the spec and the first runs that
    ended without a result (not those a Ctrl-C stopped) with their errors."""
    points = spec.points(spec.distances(record.get("runs") or []))
    runs = sorted(record.get("runs") or [], key=lambda r: r["index"])
    rows = sweep_rows(spec, points, runs)
    cols = columns(spec, rows)
    failures = [
        {"run_id": r["run_id"], "status": r["status"], "error": r.get("error")}
        for r in runs
        if r.get("status") not in (*HAS_RESULT, "queued", "running", "canceled")
    ]
    return {
        "sweep_id": record.get("sweep_id"),
        "status": record.get("status"),
        "total": record.get("total"),
        "done": record.get("done"),
        "failed": record.get("failed"),
        "running": sum(1 for r in rows if r["status"] in ("queued", "running")),
        "points": aggregates(spec, points, rows, cols, limit=limit),
        "points_total": len(points),
        "columns": cols,
        "error": record.get("error"),
        "failures": failures[:limit] if limit is not None else failures,
        "failures_total": len(failures),
        "spec": spec.to_json(),
        "seconds": record.get("seconds"),
        "path": str(directory),
    }


def _stat(value: float | None) -> str:
    return "-" if value is None else f"{value:.4g}"


def report(sweep: dict[str, Any], name: str) -> str:
    """The sweep's outcome and its points table, for a terminal."""
    spec = sweep["spec"]
    seeds = len(spec["seeds"])
    count = sweep["points_total"]
    took = f", {sweep['seconds']:.1f} s" if isinstance(sweep.get("seconds"), int | float) else ""
    points = sweep["points"]
    fmt = param_formatter([p["params"] for p in points])
    lines = [
        f"Sweep of {name}: {sweep['status']}, {sweep['done']} of {sweep['total']} runs ended "
        f"({sweep['failed']} without a result), {count} point{'' if count == 1 else 's'} "
        f"× {seeds} seed{'' if seeds == 1 else 's'}{took}."
    ]
    if spec.get("mode") == "random":
        lines.append(
            f"Random points drawn with sample seed {spec['sample_seed']} (--sample-seed {spec['sample_seed']} draws "
            "the same ones again)."
        )
    if spec.get("mode") == "search":
        lines.append(best_text(stored_spec(spec), points, fmt))
        lines.append(f"--sample-seed {spec['sample_seed']} makes the same search again.")
    if sweep.get("error") and sweep["error"].get("message"):
        lines.append(sweep["error"]["message"])
    failures = sweep.get("failures") or []
    if failures and (sweep.get("error") or {}).get("code") != "no-results":
        lines.append("Runs without a result:")
        for failure in failures[:SHOWN_FAILURES]:
            why = (failure.get("error") or "no error recorded").strip().splitlines()[0][:300]
            lines.append(f"  {failure['run_id']} ({failure['status']}): {why}")
        more = sweep.get("failures_total", len(failures)) - SHOWN_FAILURES
        if more > 0:
            lines.append(f"  … and {more} more (sweep.json has each run's error).")
    cols = sweep["columns"]
    shown = cols[:SHOWN_COLUMNS]
    axes = list(spec["axes"])
    if points and shown:
        header = ["point", *axes, "n", *shown]
        table = [header]
        for point in points[:SHOWN_POINTS]:
            cells = [str(point["point"]), *(fmt(a, point["params"].get(a)) for a in axes), str(point["n"])]
            for c in shown:
                s = point["metrics"][c]
                cells.append(_stat(s["mean"]) + (f" ± {_stat(s['std'])}" if s["std"] is not None else ""))
            table.append(cells)
        widths = [max(len(row[i]) for row in table) for i in range(len(header))]
        lines.append("")
        if shown:
            lines.append("Mean ± std over eligible completed runs with a value. Fewer than two values give no std.")
            horizon = points[0]["coverage"]["horizon"]
            if horizon == "mixed":
                lines.append("Incompatible endpoints. Inspect results.csv instead of comparing means.")
            else:
                lines.append("Only runs at the common full horizon count. See results.csv for excluded runs.")
        lines += ["  " + "  ".join(cell.ljust(widths[i]) for i, cell in enumerate(row)).rstrip() for row in table]
        more = []
        if sweep["points_total"] > SHOWN_POINTS:
            more.append(f"{sweep['points_total'] - SHOWN_POINTS} more points")
        if len(cols) > len(shown):
            more.append(f"{len(cols) - len(shown)} more columns ({', '.join(cols[len(shown) : len(shown) + 6])}…)")
        if more:
            lines.append(f"  … {' and '.join(more)} in points.csv; --metric picks the columns shown first.")
        lines.append("")
    elif not cols and sweep["done"]:
        lines.append("The runs recorded no numbers: give the simulation a summary() or cx.metric() calls.")
    path = sweep["path"]
    lines.append(f"Results: {path}/results.csv (a row per run) and points.csv (a row per point); runs in {path}/runs/.")
    return "\n".join(lines)


@contextlib.contextmanager
def progress_line(enabled: bool):
    """An on_progress callback that shows the count on a terminal (stderr), cleared at the end."""
    state = {"shown": False}
    lock = threading.Lock()

    def show(progress: dict[str, Any]) -> None:
        if not enabled:
            return
        with lock:
            state["shown"] = True
            failed = f", {progress['failed']} without a result" if progress["failed"] else ""
            sys.stderr.write(
                f"\r\033[Ksweep: {progress['done']} of {progress['total']} runs ended{failed}, "
                f"{progress['running']} running"
            )
            sys.stderr.flush()

    try:
        yield show
    finally:
        with lock:
            if state["shown"]:
                sys.stderr.write("\r\033[K")
                sys.stderr.flush()
