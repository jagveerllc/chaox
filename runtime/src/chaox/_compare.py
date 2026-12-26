"""Two to six runs side by side, for the compare_runs tool (C12) and ``chaox compare``.

``compare`` builds the comparison from runs as get_run describes them. ``compare_directories`` reads those from run
directories (recordings: run.json and its files, as ``chaox run``, ``chaox sweep`` and ``chaox mcp`` write them), as
``chaox mcp`` reads one: only C4 files, never through a link, with caps.

The hosted server builds the same comparison (``backend/Chaox.Application/Agents/RunComparison.cs``); both follow
``shared/mcp/README.md``: which parameters differ, each metric's values per run in run order, and at most ``points``
of each run's (already at most 100) points, picked as ``round(i * (m - 1) / (points - 1))`` (half to even).
"""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

from ._results import (
    FINAL_STATUSES,
    capped,
    first_changes,
    manifest_file,
    metric_summaries,
    read_json,
    run_error,
    run_manifest,
    safe_file,
)
from ._values import clipped, number, show, whole

__all__ = ["MAX_RUNS", "NotARun", "compare", "compare_directories", "duplicate", "pick_points", "run_result"]

MAX_RUNS = 6
# Metrics returned when the caller doesn't name them.
DEFAULT_METRICS = 32
# The fields of a run result a comparison keeps.
RUN_FIELDS = (
    "run_id",
    "status",
    "kind",
    "simulation_id",
    "steps",
    "steps_completed",
    "t",
    "seed",
    "params",
    "changes",
    "duration_seconds",
    "summary",
    "error",
    "url",
)
STATS = ("last", "min", "max", "mean")


def duplicate(run_ids: list[str]) -> str | None:
    """The first run id given more than once, else None."""
    seen: set[str] = set()
    for run_id in run_ids:
        if run_id in seen:
            return run_id
        seen.add(run_id)
    return None


def pick_points(points: list[Any], count: int) -> list[Any]:
    """At most ``count`` of ``points``, evenly spaced, first and last included (one: the last)."""
    m = len(points)
    if m <= count:
        return list(points)
    if count <= 0:
        return []
    if count == 1:
        return [points[-1]]
    # round() is half to even, as the hosted server's MidpointRounding.ToEven.
    return [points[round(i * (m - 1) / (count - 1))] for i in range(count)]


def _same(a: Any, b: Any) -> bool:
    """JSON equality: 1 and 1.0 are the same number, true is not 1."""
    if isinstance(a, bool) or isinstance(b, bool):
        return isinstance(a, bool) and isinstance(b, bool) and a == b
    if isinstance(a, (int, float)) and isinstance(b, (int, float)):
        return float(a) == float(b)
    if isinstance(a, (dict, list)) or isinstance(b, (dict, list)):
        return json.dumps(a, sort_keys=True) == json.dumps(b, sort_keys=True)
    return type(a) is type(b) and a == b


_MISSING = object()

# What the text says to do for more: to a model that called the tool, and to a person at the command line.
TOOL_HINTS = {
    "pick": "pass metrics to pick others",
    "more": "The structured result has min, max, mean and points for every metric shown.",
}
COMMAND_HINTS = {
    "pick": "--metric picks others",
    "more": "--json prints min, max, mean and points over time for every metric shown.",
}


def compare(
    results: list[dict[str, Any]], names: list[str] | None, points: int, hints: dict[str, str] = TOOL_HINTS
) -> tuple[dict[str, Any], str]:
    """The comparison of ``results`` (get_run results, in the order asked) and its text summary."""
    runs = [{key: result.get(key) for key in RUN_FIELDS} for result in results]
    for run in runs:
        if not isinstance(run["params"], dict):
            run["params"] = {}
        if not run["changes"]:
            del run["changes"]

    differ: dict[str, list[Any]] = {}
    same: dict[str, Any] = {}
    for name in sorted({name for run in runs for name in run["params"]}):
        values = [run["params"].get(name, _MISSING) for run in runs]
        first = values[0]
        if first is not _MISSING and all(v is not _MISSING and _same(first, v) for v in values[1:]):
            same[name] = first
        else:
            differ[name] = [None if v is _MISSING else v for v in values]

    recorded: list[str] = []
    seen: set[str] = set()
    for result in results:
        for name in result.get("metrics") or {}:
            if name not in seen:
                seen.add(name)
                recorded.append(name)
    if names is None:
        chosen = recorded[:DEFAULT_METRICS]
    else:
        chosen = []
        for name in names:
            if name in seen and name not in chosen:
                chosen.append(name)

    metrics: dict[str, Any] = {}
    for name in chosen:
        summaries = [(result.get("metrics") or {}).get(name) for result in results]
        entry: dict[str, Any] = {key: [s.get(key) if s else None for s in summaries] for key in STATS}
        entry["points"] = [pick_points(s.get("points") or [], points) if s else None for s in summaries]
        metrics[name] = entry

    structured = {
        "runs": runs,
        "params": differ,
        "same_params": same,
        "metrics": metrics,
        "metrics_total": len(recorded),
    }
    missing = [name for name in names or [] if name not in seen]
    return structured, _text(structured, missing, hints)


def _cell(value: Any) -> str:
    """A value in a table: short, on one line and without the character that ends a cell."""
    return "-" if value is None else show(value, 40).replace("|", "/").replace("\n", " ")


def _text(result: dict[str, Any], missing: list[str], hints: dict[str, str]) -> str:
    runs = result["runs"]
    sims = {run["simulation_id"] for run in runs}
    of = f" of simulation {next(iter(sims))}" if len(sims) == 1 and None not in sims else ""
    lines = [f"Compared {len(runs)} runs{of}."]
    if result["params"]:
        lines.append("Parameters that differ: " + ", ".join(result["params"]) + ".")
    elif runs:
        lines.append("Every run has the same parameter values.")
    if result["same_params"]:
        shared = list(result["same_params"].items())[:20]
        lines.append("Same in every run: " + ", ".join(f"{k}={_cell(v)}" for k, v in shared) + ".")
    metric_names = list(result["metrics"])[:8]
    header = ["run", "status", "seed", *result["params"], *(f"{name} (last)" for name in metric_names)]
    lines.append("")
    lines.append("| " + " | ".join(_cell(h) for h in header) + " |")
    lines.append("|" + "---|" * len(header))
    for i, run in enumerate(runs):
        cells = [run["run_id"], run["status"], run["seed"]]
        cells += [values[i] for values in result["params"].values()]
        cells += [result["metrics"][name]["last"][i] for name in metric_names]
        lines.append("| " + " | ".join(_cell(c) for c in cells) + " |")
    lines.append("")
    for run in runs:
        error = run.get("error")
        if isinstance(error, dict) and error.get("message"):
            lines.append(f"Run {run['run_id']} error: {str(error['message'])[:300]}")
    shown = len(result["metrics"])
    if result["metrics_total"] > shown:
        lines.append(
            f"{shown} of {result['metrics_total']} metrics shown; {hints['pick']}."
            if shown
            else f"{result['metrics_total']} metrics recorded; none of those asked for."
        )
    if missing:
        lines.append("No run recorded: " + ", ".join(missing[:20]) + ".")
    if len(result["metrics"]) > len(metric_names):
        lines.append(hints["more"])
    return "\n".join(lines).rstrip()


# --- Run directories ---


class NotARun(ValueError):
    """The directory has no readable recording."""


def run_result(directory: Path, label: str) -> dict[str, Any]:
    """The run in ``directory`` as get_run describes a run, without its recording (as compare_runs reads it)."""
    run = run_manifest(directory)
    if run is None or not str(run.get("format", "")).startswith("chaox-run/"):
        raise NotARun(f"{label}: not a run directory (no readable run.json)")
    # chaox mcp's own record of a run it made, for its kind and simulation.
    record_path = directory / "mcp.json"
    record = read_json(record_path) if record_path.is_file() and not record_path.is_symlink() else None
    record = record if isinstance(record, dict) else {}
    params, _ = capped(run.get("params"))
    summary, _ = capped(run.get("summary"))
    return {
        "run_id": label,
        "status": run.get("status") if run.get("status") in FINAL_STATUSES else "error",
        "kind": record.get("kind") if record.get("kind") in ("quick", "batch") else None,
        "simulation_id": clipped(record.get("simulation_id"), 128),
        "steps": whole(run.get("steps")),
        "steps_completed": whole(run.get("steps_completed")),
        "t": number(run.get("t")),
        "seed": whole(run.get("seed")),
        "params": params or {},
        "changes": first_changes(run.get("changes")),
        "duration_seconds": number(run.get("duration_seconds")),
        "summary": summary,
        "error": run_error(run.get("error")),
        "url": None,
        "metrics": metric_summaries(safe_file(directory, manifest_file(run, "metrics", "metrics.csv")), run),
    }


def _labels(paths: list[str]) -> list[str]:
    """How each run is named: its directory's name, or the path as given when two runs share a name."""
    names = [Path(path).name or path for path in paths]
    return [
        name if names.count(name) == 1 else path.rstrip("/\\") or path for name, path in zip(names, paths, strict=True)
    ]


def compare_directories(
    paths: list[str], metrics: list[str] | None = None, points: int = 20
) -> tuple[dict[str, Any], str]:
    """compare_runs over run directories: the structured comparison and its text. Raises NotARun or ValueError
    (a run given twice, too few or too many)."""
    if not 2 <= len(paths) <= MAX_RUNS:
        raise ValueError(f"compare takes 2 to {MAX_RUNS} runs, got {len(paths)}")
    resolved = [Path(path).resolve() for path in paths]
    for i, path in enumerate(resolved):
        if path in resolved[:i]:
            raise ValueError(f"{paths[i]} is given twice; give each run once")
    results = [run_result(path, label) for path, label in zip(resolved, _labels(paths), strict=True)]
    return compare(results, metrics, points, COMMAND_HINTS)
