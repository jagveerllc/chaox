"""Sweeps on this machine (C15): the spec, the points and seeds it expands to, and the results tables.

The rules are the hosted server's (``backend/Chaox.Application/Sweeps``), so a spec means the same everywhere:

- ``axes`` maps each parameter to a list of values or a range ``{from, to, count, log}``, checked against the
  parameter's kind and bounds. A grid range's ``count`` values are evenly (or geometrically) spaced and rounded to
  12 significant digits; an integer parameter's are rounded half away from zero and repeats are dropped.
- ``mode: grid`` is every combination, the first axis varying slowest; ``mode: random`` draws ``samples`` points
  with SplitMix64 seeded by ``sample_seed`` (chosen when not given), so the same spec draws the same points.
- ``mode: search`` makes ``samples`` tries in rounds, each chosen from how the rounds before did (``_sweep_search``).
- ``seeds`` is a count k (seeds 1..k) or a list. Run ``i`` is point ``i % points`` with seed ``seeds[i // points]``.
  In a search it is point ``i // seeds``, because a try is judged by all its seeds.
- Per point, the stats of each value column over comparable completed runs, finite values only:
  mean, the sample standard deviation (absent below two values), min and max.

``chaox mcp``'s sweep tool and the ``chaox sweep`` command both use this module; ``_sweep_runner`` runs the runs.
"""

from __future__ import annotations

import csv
import json
import math
import secrets
from collections.abc import Callable
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from ._results import FINAL_STATUSES, manifest_file, safe_file, verified_metric_rows
from ._sweep_search import Goal, average, round_for, tries
from ._values import number, show

__all__ = [
    "HAS_RESULT",
    "RUN_STATUSES",
    "Spec",
    "SpecError",
    "SplitMix64",
    "TooManyRuns",
    "aggregates",
    "best_text",
    "columns",
    "param_formatter",
    "parse_spec",
    "points_csv",
    "run_horizon",
    "run_values",
    "runs_csv",
    "stored_spec",
    "sweep_rows",
]

MAX_AXES = 16
MAX_AXIS_VALUES = 1000
MAX_SEEDS = 1000
MAX_SAMPLES = 100_000
MAX_METRICS = 64
MAX_COLUMNS = 200
MAX_SUMMARY_VALUES = 100
MAX_STEPS = 1_000_000
SUMMARY = "summary."
HAS_RESULT = ("completed", "time_limit")
# A run's statuses (a sweep's record keeps one per run).
RUN_STATUSES = ("queued", "running", *FINAL_STATUSES)
MASK = (1 << 64) - 1


class SpecError(ValueError):
    """The spec doesn't fit: ``problems`` lists each one as {path, message}."""

    def __init__(self, problems: list[dict[str, str]]):
        super().__init__(problems[0]["message"] if problems else "invalid spec")
        self.problems = problems


class TooManyRuns(SpecError):
    """The sweep has more runs than the server allows (``max``)."""

    def __init__(self, message: str, maximum: int):
        super().__init__([{"path": "axes", "message": message}])
        self.maximum = maximum


class SplitMix64:
    """SplitMix64, exactly as the hosted server's ``SplitMix64``: the same seed gives the same draws."""

    def __init__(self, seed: int):
        self.state = seed & MASK

    def next(self) -> int:
        self.state = (self.state + 0x9E3779B97F4A7C15) & MASK
        z = self.state
        z = ((z ^ (z >> 30)) * 0xBF58476D1CE4E5B9) & MASK
        z = ((z ^ (z >> 27)) * 0x94D049BB133111EB) & MASK
        return z ^ (z >> 31)

    def random(self) -> float:
        """Uniform in [0, 1): the top 53 bits."""
        return (self.next() >> 11) * (1.0 / (1 << 53))


def _is_number(value: Any) -> bool:
    return number(value) is not None


def _integral(value: Any) -> int | None:
    """A whole number, given as 3 or as 3.0."""
    if _is_number(value) and abs(value) < 9e15 and float(value).is_integer():
        return int(value)
    return None


def round_half_away(value: float) -> float:
    """Half away from zero (Python's own ``round`` is half to even)."""
    floor = math.floor(value)
    rest = value - floor
    if rest > 0.5 or (rest == 0.5 and value > 0):
        return float(floor + 1)
    return float(floor)


def significant(value: float) -> float:
    """12 significant digits, so 0.1 + 0.2 shows as 0.3."""
    return float(f"{value:.12g}")


def _tidy(value: float, integer: bool = False) -> int | float:
    return int(value) if integer or (float(value).is_integer() and abs(value) < 1e15) else value


def _fmt(value: float) -> str:
    return f"{value:.12g}"


@dataclass
class Range:
    start: float
    stop: float
    count: int | None
    log: bool
    integer: bool

    def to_json(self) -> dict[str, Any]:
        out: dict[str, Any] = {"from": _tidy(self.start), "to": _tidy(self.stop)}
        if self.count is not None:
            out["count"] = self.count
        out["log"] = self.log
        if self.integer:
            out["integer"] = True
        return out


@dataclass
class Axis:
    name: str
    values: list[Any] | None = None
    range: Range | None = None


@dataclass
class Spec:
    axes: list[Axis]
    seeds: list[int]
    params: dict[str, Any] = field(default_factory=dict)
    mode: str = "grid"
    samples: int | None = None
    sample_seed: int | None = None
    goal: Goal | None = None
    round: int = 0
    steps: int | None = None
    dt: float | None = None
    kind: str = "quick"
    metrics: list[str] | None = None

    @property
    def point_count(self) -> int:
        if self.samples is not None:
            return self.samples
        count = 1
        for axis in self.axes:
            count *= len(axis.values or [])
        return count

    @property
    def total(self) -> int:
        return self.point_count * len(self.seeds)

    def child(self, index: int) -> tuple[int, int]:
        """The run at ``index``: its point and seed."""
        if self.goal is not None:
            return index // len(self.seeds), self.seeds[index % len(self.seeds)]
        return index % self.point_count, self.seeds[index // self.point_count]

    @property
    def round_runs(self) -> int:
        """A search's runs per round."""
        return self.round * len(self.seeds)

    @property
    def recorded_metrics(self) -> list[str] | None:
        """``metrics``, and the one a search looks for."""
        return self.metrics if self.goal is None or self.metrics is None else [*self.metrics, self.goal.metric]

    def points(self, distances: list[float] | None = None) -> list[dict[str, Any]]:
        """Every point's swept values. For a search those known so far: the first round's, and those of the rounds after
        the ones in ``distances``."""
        if self.samples is not None:
            rng = SplitMix64(self.sample_seed or 0)
            if self.goal is not None:
                places = tries(len(self.axes), self.samples, self.round, rng.random, distances or [])
            else:
                places = [[rng.random() for _ in self.axes] for _ in range(self.samples)]
            return [{axis.name: _at(axis, u) for axis, u in zip(self.axes, place, strict=True)} for place in places]
        out = []
        for p in range(self.point_count):
            picks = []
            rest = p
            for axis in reversed(self.axes):
                count = len(axis.values or [])
                picks.append(rest % count)
                rest //= count
            picks.reverse()
            out.append({axis.name: axis.values[i] for axis, i in zip(self.axes, picks, strict=True)})
        return out

    def reached(self, runs: list[dict[str, Any]]) -> float | None:
        """The goal's number for a try, from its runs ({status, values}): the average over its seeds. None (the worst)
        when a run of it didn't complete or has no such number."""
        numbers = []
        for run in runs:
            found = [run["values"][name] for name in self.goal.columns if run["values"].get(name) is not None]
            numbers.append(found[0] if found and run["status"] == "completed" else None)
        return average(numbers, len(self.seeds))

    def distances(self, runs: list[dict[str, Any]], index: int | None = None) -> list[float]:
        """How the tries of a search's rounds before run ``index``'s (by default the last one's) did, from the sweep's
        record of its runs. A round starts once every run before it has ended, so a run without a result never gets
        one."""
        if self.goal is None:
            return []
        if index is None:
            index = max((run["index"] for run in runs), default=0)
        by_try: dict[int, list[dict[str, Any]]] = {}
        for run in runs:
            by_try.setdefault(run["index"] // len(self.seeds), []).append(run)
        count = index // self.round_runs * self.round
        return [self.goal.distance(self.reached(by_try.get(t, []))) for t in range(count)]

    def run_params(self, point: dict[str, Any]) -> dict[str, Any]:
        return {**self.params, **point}

    def to_json(self) -> dict[str, Any]:
        """The resolved spec, as the sweep keeps it (grid ranges as the values they made)."""
        out: dict[str, Any] = {
            "axes": {a.name: list(a.values) if a.values is not None else a.range.to_json() for a in self.axes},
            "mode": self.mode,
        }
        if self.samples is not None:
            out["samples"] = self.samples
            out["sample_seed"] = self.sample_seed
        if self.goal is not None:
            out["goal"] = self.goal.to_json()
            out["round"] = self.round
        out["seeds"] = list(self.seeds)
        out["params"] = dict(self.params)
        if self.steps is not None:
            out["steps"] = self.steps
        if self.dt is not None:
            out["dt"] = self.dt
        out["kind"] = self.kind
        if self.metrics is not None:
            out["metrics"] = list(self.metrics)
        out["points"] = self.point_count
        return out


def _at(axis: Axis, u: float) -> Any:
    """An axis' value at ``u``, from 0 to 1 along it."""
    if axis.values is not None:
        return axis.values[min(len(axis.values) - 1, int(u * len(axis.values)))]
    r = axis.range
    lo, hi = min(r.start, r.stop), max(r.start, r.stop)
    if r.integer and not r.log:
        first = math.ceil(lo)
        span = math.floor(hi) - first + 1
        return int(first + min(span - 1, math.floor(u * span)))
    value = math.exp(math.log(lo) + u * (math.log(hi) - math.log(lo))) if r.log else lo + u * (hi - lo)
    if r.integer:
        return int(min(max(round_half_away(value), math.ceil(lo)), math.floor(hi)))
    return _tidy(min(max(significant(value), lo), hi))


def expand(r: Range) -> list[Any]:
    """A grid range's values: evenly or geometrically spaced, rounded, integer repeats dropped."""
    count = r.count or 1
    values: list[Any] = []
    seen: set[float] = set()
    for i in range(count):
        if count == 1 or i == 0:
            value = r.start
        elif i == count - 1:
            value = r.stop
        else:
            f = i / (count - 1)
            value = r.start * (r.stop / r.start) ** f if r.log else r.start + (r.stop - r.start) * f
        value = round_half_away(value) if r.integer else significant(value)
        if value not in seen:
            seen.add(value)
            values.append(_tidy(value, r.integer))
    return values


def _bounds(param: dict[str, Any]) -> str:
    low, high = param.get("min"), param.get("max")
    if low is not None and high is not None:
        return f"{_fmt(low)} to {_fmt(high)}"
    return f"{_fmt(low)} or more" if low is not None else f"{_fmt(high)} or less"


def check_value(param: dict[str, Any], value: Any) -> str | None:
    """Why ``value`` isn't a value of ``param`` (ParamJSON), or None when it is."""
    name, kind = param["name"], param.get("kind")
    if kind == "boolean":
        return None if isinstance(value, bool) else f"{name} is a boolean parameter: true or false."
    if kind == "choice":
        options = param.get("options") or []
        if any(type(o) is type(value) and o == value for o in options):
            return None
        return f"{name} must be one of {', '.join(json.dumps(o) for o in options)}."
    if kind in ("number", "integer"):
        if not _is_number(value):
            return f"{name} is {'an integer' if kind == 'integer' else 'a number'} parameter: give numbers."
        if kind == "integer" and not float(value).is_integer():
            return f"{name} is an integer parameter: {_fmt(value)} isn't a whole number."
        low, high = param.get("min"), param.get("max")
        if (low is not None and value < low) or (high is not None and value > high):
            return f"{name} must be within {_bounds(param)}; {_fmt(value)} isn't."
    return None


SPEC_KEYS = ("axes", "mode", "samples", "sample_seed", "goal", "seeds", "params", "steps", "dt", "kind", "metrics")


def parse_spec(
    args: dict[str, Any],
    schema: list[dict[str, Any]] | None,
    max_runs: int | None,
    limit: str = "this server runs at most {max} per sweep (chaox mcp --max-sweep-runs)",
) -> Spec:
    """Parses and checks a spec (the ``sweep`` tool's arguments) against the code's parameters. Raises SpecError
    listing every problem, or a single one for a sweep over ``max_runs`` runs (TooManyRuns, its message ending with
    ``limit``, where ``{max}`` is the limit)."""
    problems: list[dict[str, str]] = []

    def fail(path: str, message: str) -> None:
        problems.append({"path": path, "message": message})

    mode = args.get("mode", "grid")
    sampled = mode != "grid"
    samples = args.get("samples")
    if samples is not None and not sampled:
        fail("samples", "samples is for mode random or search; a grid runs every combination of the axes.")
    if mode == "random" and samples is None:
        fail("samples", "A random sweep needs samples: how many points to draw.")
    if mode == "search" and samples is None:
        fail("samples", "A search needs samples: how many settings it may try.")
    sample_seed = args.get("sample_seed")
    if sample_seed is not None and not sampled:
        fail("sample_seed", "sample_seed is for mode random or search.")
    if sampled and sample_seed is None:
        sample_seed = secrets.randbelow(2**32)
    goal = None
    if mode != "search":
        if args.get("goal") is not None:
            fail("goal", "goal is for mode search.")
    elif not args.get("goal"):
        fail(
            "goal",
            'A search needs a goal, such as {"metric": "infected error", "aim": "lowest"}: a number of the run\'s '
            "result or a metric, and lowest, highest or the number to come near.",
        )
    else:
        aim = args["goal"].get("aim", "lowest")
        goal = Goal(args["goal"]["metric"], aim == "highest", float(aim) if _is_number(aim) else None)

    seeds_arg = args.get("seeds", 1)
    seeds: list[int] = []
    if isinstance(seeds_arg, list):
        seeds = [int(s) for s in seeds_arg]
        if len(set(seeds)) != len(seeds):
            fail("seeds", "The seeds must differ from each other.")
    elif _integral(seeds_arg) is not None:
        seeds = list(range(1, int(seeds_arg) + 1))

    by_name = {p["name"]: p for p in schema} if schema is not None else None
    axes: list[Axis] = []
    for name, node in (args.get("axes") or {}).items():
        path = f"axes.{name}"
        param = by_name.get(name) if by_name is not None else None
        if by_name is not None and param is None:
            known = ", ".join(list(by_name)[:20])
            fail(
                path,
                f"The simulation has no parameter {name}"
                + (f" (it has {known})." if known else " (it declares none)."),
            )
            continue
        axis = _parse_axis(name, node, param, sampled, path, fail)
        if axis is not None:
            axes.append(axis)
    if not args.get("axes"):
        fail("axes", 'axes must map at least one parameter to its values, e.g. {"rate": [0.1, 0.2]}.')
    elif len(args["axes"]) > MAX_AXES:
        fail("axes", f"A sweep has at most {MAX_AXES} axes.")

    params = dict(args.get("params") or {})
    for name, value in params.items():
        path = f"params.{name}"
        if name in (args.get("axes") or {}):
            fail(path, f"{name} is swept (in axes); leave it out of params.")
        elif by_name is not None and name not in by_name:
            fail(path, f"The simulation has no parameter {name}.")
        elif by_name is not None and (problem := check_value(by_name[name], value)):
            fail(path, problem)

    if problems:
        raise SpecError(problems)
    spec = Spec(
        axes=axes,
        seeds=seeds,
        params=params,
        mode=mode,
        samples=samples if sampled else None,
        sample_seed=sample_seed,
        goal=goal,
        # A stored search keeps the round it was made with: its tries follow from it.
        round=0 if goal is None else args.get("round") if schema is None else round_for(len(axes)),
        steps=args.get("steps"),
        dt=args.get("dt"),
        kind=args.get("kind", "quick"),
        metrics=list(dict.fromkeys(args["metrics"])) if args.get("metrics") else None,
    )
    if max_runs is not None and spec.total > max_runs:
        raise TooManyRuns(
            f"This sweep would start {spec.total:,} runs ({spec.point_count:,} points × {len(seeds)} "
            f"seed{'' if len(seeds) == 1 else 's'}); "
            f"{limit.format(max=f'{max_runs:,}')}.",
            max_runs,
        )
    return spec


def _parse_axis(name: str, node: Any, param: dict[str, Any] | None, sampled: bool, path: str, fail) -> Axis | None:
    if isinstance(node, list):
        values = []
        for value in node:
            if param is not None and (problem := check_value(param, value)):
                fail(path, problem)
                return None
            values.append(int(value) if param is not None and param.get("kind") == "integer" else value)
        return Axis(name, values=values)
    kind = param.get("kind") if param else None
    if param is not None and kind not in ("number", "integer"):
        fail(path, f"{name} is a {kind} parameter: list its values instead of a range.")
        return None
    start, stop, log = node["from"], node["to"], bool(node.get("log", False))
    if log and (start <= 0 or stop <= 0):
        fail(path, "A log range needs from and to above 0.")
        return None
    integer = kind == "integer" or (param is None and node.get("integer") is True)
    if integer and math.ceil(min(start, stop)) > math.floor(max(start, stop)):
        fail(path, f"{name} is an integer parameter, and no whole number lies from {_fmt(start)} to {_fmt(stop)}.")
        return None
    if param is not None:
        low, high = param.get("min"), param.get("max")
        if any((low is not None and end < low) or (high is not None and end > high) for end in (start, stop)):
            fail(path, f"{name} must be within {_bounds(param)}; the range goes from {_fmt(start)} to {_fmt(stop)}.")
            return None
    r = Range(float(start), float(stop), node.get("count"), log, integer)
    if sampled:
        return Axis(name, range=r)
    if r.count is None:
        fail(path, "A range in a grid needs count: how many values from from to to.")
        return None
    return Axis(name, values=expand(r))


def stored_spec(resolved: dict[str, Any]) -> Spec:
    """Reads a spec back from its resolved form (already checked)."""
    args = {k: v for k, v in resolved.items() if k in (*SPEC_KEYS, "round")}
    return parse_spec(args, None, None)


# --- A run's numbers, and the tables ---


def _flatten(node: dict[str, Any], prefix: str, into: dict[str, Any], depth: int) -> None:
    for key, value in node.items():
        if len(into) >= MAX_SUMMARY_VALUES:
            return
        segment = key.replace("\\", "\\\\").replace(".", "\\.")
        name = f"{prefix}.{segment}"
        if len(name) > 200:
            continue
        if isinstance(value, dict) and depth < 8:
            _flatten(value, name, into, depth + 1)
        elif _is_number(value):
            into[name] = value


def _metric_name(name: str) -> str:
    return "metric." + name if name.startswith((SUMMARY, "metric.")) else name


def run_values(run_dir: Path, run: Any, metrics: list[str] | None) -> dict[str, Any]:
    """A run's numbers: its summary's numbers as ``summary.key`` and each metric's last value (the spec's metrics,
    or every metric its recording lists, at most 64)."""
    values: dict[str, Any] = {}
    if not isinstance(run, dict):
        return values
    if isinstance(run.get("summary"), dict):
        _flatten(run["summary"], "summary", values, 0)
    listed = (run.get("metrics") or {}).get("names") if isinstance(run.get("metrics"), dict) else None
    wanted = set(metrics) if metrics else None
    if wanted is None and isinstance(listed, list):
        wanted = {name for name in listed[:MAX_METRICS] if isinstance(name, str)}
    path = safe_file(run_dir, manifest_file(run, "metrics", "metrics.csv"))
    last: dict[str, Any] = {}
    if path is not None:
        try:
            for _step, _t, name, value in verified_metric_rows(path, run):
                if wanted is None or name in wanted:
                    last[name] = value
        except (OSError, ValueError, csv.Error):
            return values  # Keep the independent summary, never a partial stream's last readings.
    for name, value in last.items():
        if len(values) >= MAX_COLUMNS:
            break
        values[_metric_name(name)] = value if value is not None and math.isfinite(value) else None
    return values


def run_horizon(run: Any) -> dict[str, Any]:
    """Stored separately from user metric names, even when the run left no readable endpoint."""
    if not isinstance(run, dict):
        return {}
    return {k: run[k] for k in ("steps", "steps_completed", "dt") if _is_number(run.get(k))}


def _full_horizon(spec: Spec, row: dict[str, Any]) -> tuple[int, float] | None:
    h = row.get("horizon")
    if not isinstance(h, dict):
        return None
    steps = _integral(h.get("steps"))
    dt = h.get("dt")
    if not steps or steps < 0 or _integral(h.get("steps_completed")) != steps or not _is_number(dt) or dt <= 0:
        return None
    if (spec.steps is not None and spec.steps != steps) or (spec.dt is not None and spec.dt != dt):
        return None
    return steps, dt


def sweep_rows(spec: Spec, points: list[dict[str, Any]], runs: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """The rows of the results table from a sweep's record of its runs ({index, run_id, status, values}), in index
    order: each run's point, seed, status, swept values and numbers."""
    rows = []
    for entry in sorted(runs, key=lambda r: r.get("index", 0)):
        index = entry.get("index")
        if not isinstance(index, int) or isinstance(index, bool) or not 0 <= index < spec.total:
            continue
        point, seed = spec.child(index)
        values = entry.get("values") if isinstance(entry.get("values"), dict) else {}
        status = entry.get("status") if entry.get("status") in RUN_STATUSES else "error"
        rows.append(
            {
                "point": point,
                "seed": seed,
                "status": status,
                "run_id": str(entry.get("run_id", "")),
                "params": points[point],
                "values": values,
                **({"horizon": entry["horizon"]} if "horizon" in entry else {}),
            }
        )
    return rows


def columns(spec: Spec, rows: list[dict[str, Any]]) -> list[str]:
    """The value columns: a search's goal and the spec's metrics first, then the summary numbers, then other metrics
    (each sorted)."""
    seen = {name for row in rows for name in row.get("values", {})}
    goal = [name for name in spec.goal.columns if name in seen][:1] if spec.goal is not None else []
    first = list(dict.fromkeys(goal + [name for name in map(_metric_name, spec.metrics or []) if name in seen]))
    summary = sorted(n for n in seen if n.startswith(SUMMARY) and n not in first)
    rest = sorted(n for n in seen if not n.startswith(SUMMARY) and n not in first)
    return (first + summary + rest)[:MAX_COLUMNS]


def stats(values: list[float]) -> dict[str, Any]:
    if not values:
        return {"n": 0, "mean": None, "std": None, "min": None, "max": None}
    n = len(values)
    low, high = min(values), max(values)
    scale = max(abs(low), abs(high))
    try:
        mean = math.fsum(values) / n
    except OverflowError:
        mean = math.inf
    if not math.isfinite(mean):
        mean = min(1, max(-1, math.fsum(v / scale for v in values) / n)) * scale
    std = None
    if n > 1:
        std = math.sqrt(sum((v - mean) * (v - mean) for v in values) / (n - 1))
        if not math.isfinite(std) or (std == 0 and low != high):
            std = scale * math.sqrt(sum((v / scale - mean / scale) ** 2 for v in values) / (n - 1))
            if not math.isfinite(std):
                std = None
    return {"n": n, "mean": mean, "std": std, "min": low, "max": high}


def aggregates(
    spec: Spec, points: list[dict[str, Any]], rows: list[dict[str, Any]], cols: list[str], limit: int | None = None
):
    """Per point, the stats of each column, a search's best try first. The same horizon and missing-data policy as
    hosted SweepTables, over the entire sweep before paging."""
    by_point: dict[int, list[dict[str, Any]]] = {}
    for row in rows:
        by_point.setdefault(row["point"], []).append(row)
    completed = [r for r in rows if r["status"] == "completed"]
    endpoints = {h for row in completed if (h := _full_horizon(spec, row))}
    if len(endpoints) == 1:
        horizon = "common"
    else:
        horizon = "mixed" if endpoints else "unknown"
    order = range(len(points))
    if spec.goal is not None:
        goals = {p: spec.reached(by_point.get(p, [])) for p in order}
        order = sorted(order, key=lambda p: spec.goal.distance(goals[p]))
    out = []
    for p in order[:limit]:
        runs = by_point.get(p, [])
        finished = [r for r in runs if r["status"] == "completed"]
        timed_out = sum(r["status"] == "time_limit" for r in runs)
        done = [r for r in finished if horizon == "common" and _full_horizon(spec, r)]
        metrics = {}
        for column in cols:
            numbers = [r["values"][column] for r in done if _is_number(r["values"].get(column))]
            metrics[column] = stats(numbers)
        coverage = {
            "completed": len(finished),
            "time_limit": timed_out,
            "excluded": len(finished) + timed_out - len(done),
            "horizon": horizon,
        }
        out.append({"point": p, "params": points[p], "n": len(done), "coverage": coverage, "metrics": metrics})
        if spec.goal is not None:
            out[-1]["goal"] = goals[p]
    return out


def best_text(spec: Spec, points: list[dict[str, Any]], param: Callable[[str, Any], str]) -> str:
    """A search's best try in a sentence, from its aggregates."""
    aim = spec.goal.to_json()["aim"]
    goal = f"{spec.goal.metric} {aim}" if isinstance(aim, str) else f"{spec.goal.metric} near {show(aim)}"
    if not points or points[0]["goal"] is None:
        return f"Search for {goal}: no try has that number yet."
    params = ", ".join(f"{k}={param(k, v)}" for k, v in points[0]["params"].items())
    return f"Search for {goal}: the best try is point {points[0]['point']} ({params}) with {show(points[0]['goal'])}."


def _text(text: str) -> str:
    """A text cell: quoted as CSV needs, with a leading ' when it would start a spreadsheet formula."""
    if text[:1] in ("=", "+", "-", "@", "\t", "\r"):
        text = "'" + text
    return '"' + text.replace('"', '""') + '"' if any(c in text for c in ',"\n\r') else text


def _cell(value: Any) -> str:
    if value is None:
        return ""
    if isinstance(value, bool):
        return "true" if value else "false"
    if isinstance(value, int | float):
        return str(_tidy(value)) if math.isfinite(value) else ""
    return _text(str(value))


def _header(standard: list[str], axes: list[str], values: list[str]) -> str:
    seen = set(standard)

    def unique(name: str, prefix: str) -> str:
        while _text(name) in seen:
            name = prefix + name
        seen.add(_text(name))
        return name

    return ",".join(
        _text(h) for h in [*standard, *(unique(a, "param.") for a in axes), *(unique(v, "value.") for v in values)]
    )


def runs_csv(spec: Spec, rows: list[dict[str, Any]], cols: list[str]) -> str:
    axes = [a.name for a in spec.axes]
    lines = [_header(["point", "seed", "status", "run_id"], axes, cols)]
    for row in rows:
        cells = [str(row["point"]), str(row["seed"]), row["status"], _text(row["run_id"])]
        cells += [_cell(row["params"].get(a)) for a in axes]
        cells += [_cell(row["values"].get(c)) for c in cols]
        lines.append(",".join(cells))
    return "\n".join(lines) + "\n"


def points_csv(spec: Spec, points: list[dict[str, Any]], cols: list[str]) -> str:
    axes = [a.name for a in spec.axes]
    header: list[str] = []
    for c in cols:
        header += [f"{c}.mean", f"{c}.std", f"{c}.min", f"{c}.max"]
    lines = [_header(["point", "n"], axes, header)]
    for point in points:
        cells = [str(point["point"]), str(point["n"])] + [_cell(point["params"].get(a)) for a in axes]
        for c in cols:
            s = point["metrics"][c]
            cells += [_cell(s["mean"]), _cell(s["std"]), _cell(s["min"]), _cell(s["max"])]
        lines.append(",".join(cells))
    return "\n".join(lines) + "\n"


# --- Printing swept values ---


def _format_number(value: float, digits: int) -> str:
    """A whole number as it is, else ``digits`` significant digits ("0.311", "1.5e-05")."""
    if abs(value) < 1e15 and value == round(value):
        return str(int(value))
    return f"{value:.{digits}g}"


def _digits_for(values: set[float]) -> int:
    """The fewest significant digits, from 3 to 12, that print ``values`` apart."""
    for digits in range(3, 12):
        if len({_format_number(v, digits) for v in values}) == len(values):
            return digits
    return 12


def param_formatter(points: list[dict[str, Any]]) -> Callable[[str, Any], str]:
    """How each swept parameter's values print in a summary: with the fewest significant digits (at least 3, at most
    12, the precision ranges are rounded to) that keep that parameter's values in ``points`` apart, so a range reads
    ``rate=0.311`` rather than ``rate=0.311111111111``. The values the runs get stay exact."""
    values: dict[str, set[float]] = {}
    for point in points:
        for name, value in point.items():
            if _is_number(value):
                values.setdefault(name, set()).add(value)
    digits = {name: _digits_for(numbers) for name, numbers in values.items()}

    def format_param(name: str, value: Any) -> str:
        return _format_number(value, digits.get(name, 3)) if _is_number(value) else show(value)

    return format_param
