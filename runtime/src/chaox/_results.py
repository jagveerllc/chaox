"""Reading a run directory back: metric summaries, the log tail, run data and the inline recording.

A run directory is written by the child process, where user code runs, so everything in it is untrusted input:
only C4 paths are read, never through a symbolic link, with byte caps (on every line too), manifest fields are
type-checked, malformed rows are skipped, and non-finite numbers become null.
"""

from __future__ import annotations

import base64
import csv
import io
import itertools
import json
import math
import os
from collections import deque
from collections.abc import Iterator
from pathlib import Path
from typing import Any

from ._metrics import verified_rows
from ._recording import RECORDING_FILE
from ._values import clipped, show, whole

__all__ = [
    "FINAL_STATUSES",
    "MAX_INLINE_BYTES",
    "MAX_SUMMARY_BYTES",
    "RECORDED_STATUSES",
    "cap_entries",
    "capped",
    "csv_text",
    "describe",
    "file_stat",
    "finite",
    "inline_recording",
    "inspect_metric",
    "logs_tail",
    "manifest_file",
    "metric_rows",
    "metric_summaries",
    "read_json",
    "read_logs",
    "run_error",
    "run_manifest",
    "safe_file",
    "verified_metric_rows",
]

# How a run ends; those that keep a recording with results to read are the first three.
FINAL_STATUSES = ("completed", "time_limit", "failed", "canceled", "error")
RECORDED_STATUSES = FINAL_STATUSES[:3]
MAX_POINTS = 100
MAX_LOG_TAIL = 20
MAX_CHANGES_SHOWN = 50  # changes of live parameters in a result; run.json has them all
# At most this many metrics in a result (the runtime allows 64 channels in all).
MAX_METRICS = 64
# The inline recording's size (base64, all files together), C12.
MAX_INLINE_BYTES = 5 * 1024 * 1024
MAX_JSON_BYTES = 16 * 1024 * 1024
# A summary (or the params) in a result: about 16 KB of JSON; get_run_data and run.json have everything.
MAX_SUMMARY_BYTES = 16 * 1024
# Values nested deeper than this in a result are replaced (the MCP SDK's serializer gives up near 255 levels).
MAX_DEPTH = 64
TOO_DEEP = "… (nested too deeply to show)"
# metrics.csv holds at most 5 million rows; logs.jsonl at most 10,000 entries of 2,000 characters.
MAX_METRICS_BYTES = 512 * 1024 * 1024
MAX_LOGS_BYTES = 64 * 1024 * 1024
MAX_LINE_BYTES = 64 * 1024


def finite(value: Any, depth: int = 0) -> Any:
    """The value with every NaN and infinity replaced by None (JSON has neither), and any object or list nested
    more than 64 levels deep replaced by a short text."""
    if isinstance(value, float):
        return value if math.isfinite(value) else None
    if isinstance(value, dict | list | tuple) and depth >= MAX_DEPTH:
        return TOO_DEEP
    if isinstance(value, dict):
        return {str(k): finite(v, depth + 1) for k, v in value.items()}
    if isinstance(value, list | tuple):
        return [finite(v, depth + 1) for v in value]
    return value


def cap_entries(value: dict[str, Any], limit: int = MAX_SUMMARY_BYTES) -> tuple[dict[str, Any], bool]:
    """The entries of a dict that fit in ``limit`` bytes of JSON, in order (an entry too big is left out, the
    ones after it still count), with values nested too deeply cut short; and whether any were left out."""
    out: dict[str, Any] = {}
    size = 2
    for key, item in value.items():
        item = finite(item, 1)
        try:
            entry = len(json.dumps({str(key): item}, ensure_ascii=False, default=str)) - 1
        except (TypeError, ValueError, RecursionError):
            continue
        if size + entry > limit:
            continue
        out[str(key)] = item
        size += entry
    return out, len(out) < len(value)


def capped(value: Any) -> tuple[dict[str, Any] | None, str | None]:
    """A summary (or params) capped at about 16 KB of JSON, and a note when entries were left out."""
    if not isinstance(value, dict):
        return None, None
    kept, cut = cap_entries(value)
    if not cut:
        return kept, None
    return kept, f"{len(kept)} of {len(value)} entries (the rest are over 16 KB; run.json has them all)"


def first_changes(value: Any) -> list[dict[str, Any]]:
    """A run's changes of live parameters (run.json's ``changes``), the first MAX_CHANGES_SHOWN of them."""
    changes = value if isinstance(value, list) else []
    well_formed = (
        {"step": change["step"], "params": change["params"]}
        for change in changes
        if isinstance(change, dict) and whole(change.get("step")) is not None and isinstance(change.get("params"), dict)
    )
    return list(itertools.islice(well_formed, MAX_CHANGES_SHOWN))


def changes_text(changes: list[dict[str, Any]], most: int = 20) -> str:
    """Changes in one line: ``step 120: density=0.6; step 300: density=0.2``."""
    parts = [
        f"step {change['step']}: " + ", ".join(f"{str(k)[:60]}={show(v)}" for k, v in change["params"].items())
        for change in changes[:most]
    ]
    more = f"; and {len(changes) - most} more" if len(changes) > most else ""
    return "; ".join(parts) + more


def run_error(value: Any) -> dict[str, Any] | None:
    """A run's error (run.json's ``error``) with only the fields a result carries, each capped."""
    if not isinstance(value, dict) or not isinstance(value.get("message"), str):
        return None
    error: dict[str, Any] = {"message": value["message"][:4000]}
    if isinstance(value.get("phase"), str):
        error["phase"] = value["phase"][:40]
    for key in ("line", "step"):
        if key in value:
            error[key] = whole(value[key])
    if "source_line" in value:
        error["source_line"] = clipped(value["source_line"], 1000)
    if "traceback" in value:
        error["traceback"] = clipped(value["traceback"], 20000)
    if isinstance(value.get("data_file"), str):
        error["data_file"] = value["data_file"][:200]
    return error


def describe(error: dict[str, Any] | None) -> str:
    """A run's error (run_error's) in one text: its line and its message."""
    if error is None:
        return "it failed"
    return f"line {error['line']}: {error['message']}" if error.get("line") is not None else error["message"]


def safe_file(directory: Path, name: Any) -> Path | None:
    """``directory/name`` when name is a C4 path and the file is a regular file there (no symbolic link)."""
    if not isinstance(name, str) or not RECORDING_FILE.match(name):
        return None
    path = directory / name
    try:
        if directory.is_symlink() or path.parent.is_symlink() or path.is_symlink() or not path.is_file():
            return None
    except OSError:
        return None
    return path


def manifest_file(run: Any, key: str, default: str) -> str:
    """run.json's ``metrics.file`` or ``logs.file`` when it is text, else the C4 default."""
    section = run.get(key) if isinstance(run, dict) else None
    name = section.get("file") if isinstance(section, dict) else None
    return name if isinstance(name, str) else default


def file_stat(path: Path | None) -> list[int] | None:
    """[size, mtime in ns], to tell whether a cached summary of the file is still its own."""
    try:
        info = path.stat() if path is not None else None
    except OSError:
        return None
    return [info.st_size, info.st_mtime_ns] if info is not None else None


def _open(path: Path):
    """A file opened for reading, refusing a symbolic link put in its place since it was checked."""
    return os.fdopen(os.open(path, os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0)), "rb")


def read_json(path: Path) -> Any:
    """A JSON file of at most 16 MB, or None when it's missing, a link, too big, too deep or not JSON."""
    try:
        if path.is_symlink() or path.stat().st_size > MAX_JSON_BYTES:
            return None
        with _open(path) as handle:
            data = handle.read(MAX_JSON_BYTES + 1)
        if len(data) > MAX_JSON_BYTES:
            return None
        return json.loads(data.decode("utf-8"))
    except (OSError, ValueError, RecursionError):
        return None


def run_manifest(directory: Path) -> dict[str, Any] | None:
    """The recording's run.json, or None when there is none to read."""
    path = safe_file(directory, "run.json")
    run = read_json(path) if path is not None else None
    return run if isinstance(run, dict) else None


def _lines(path: Path, max_bytes: int) -> Iterator[str]:
    """The file's lines, at most ``max_bytes`` in all; a line over 64 KB is skipped (never held whole)."""
    total = 0
    with _open(path) as handle:
        while total < max_bytes:
            line = handle.readline(MAX_LINE_BYTES + 1)
            if not line:
                return
            total += len(line)
            if len(line) > MAX_LINE_BYTES:
                while line and not line.endswith(b"\n") and total < max_bytes:
                    line = handle.readline(MAX_LINE_BYTES + 1)
                    total += len(line)
                continue
            yield line.decode("utf-8", "replace")


def _parse_number(text: str) -> float | None:
    try:
        value = float(text)
    except ValueError:
        return None
    return value if math.isfinite(value) else None


def metric_rows(path: Path):
    """(step, t, name, value) for each row of metrics.csv; malformed rows are skipped, and a file that stops
    being CSV ends there."""
    reader = csv.reader(_lines(path, MAX_METRICS_BYTES))
    try:
        next(reader, None)  # the header
        for row in reader:
            if len(row) != 4:
                continue
            try:
                step = int(row[0])
            except ValueError:
                continue
            t = _parse_number(row[1])
            yield step, (t if t is not None else 0.0), row[2][:200], (_parse_number(row[3]) if row[3] != "" else None)
    except (csv.Error, OSError):
        return


def verified_metric_rows(path: Path, run: dict[str, Any]) -> Iterator[tuple[int, float, str, float | None]]:
    """Validate a complete C4 stream. Consumers must finish the iterator before using any derived numbers."""
    section = run.get("metrics")
    expected = section.get("rows") if isinstance(section, dict) else None
    completed = run.get("steps_completed")
    if type(expected) is not int or not 0 <= expected <= 5_000_000:
        raise ValueError("invalid row count")
    if type(completed) is not int or not 0 <= completed <= 2_147_483_647:
        raise ValueError("invalid step count")
    with _open(path) as handle:

        def lines() -> Iterator[str]:
            size = 0
            while line := handle.readline(MAX_LINE_BYTES + 1):
                size += len(line)
                if len(line) > MAX_LINE_BYTES or size > MAX_METRICS_BYTES:
                    raise ValueError("metric file too large")
                yield line.decode("utf-8")

        yield from verified_rows(lines(), run, max_metrics=MAX_METRICS)


def _points(count: int) -> set[int]:
    """Which of ``count`` rows the points keep: all up to 100, else 100 evenly spaced, first and last."""
    if count <= MAX_POINTS:
        return set(range(count))
    return {round(i * (count - 1) / (MAX_POINTS - 1)) for i in range(MAX_POINTS)}


def metric_summaries(path: Path | None, run: dict[str, Any]) -> dict[str, Any]:
    """Each metric's last, min, max and mean, and up to 100 [step, value] points (two passes over the file);
    at most 64 metrics."""
    if path is None:
        return {}
    try:
        return _summaries(path, run)
    except (OSError, ValueError, csv.Error):
        return {}  # A partial file cannot tell us the last value or the extrema.


def _summaries(path: Path, run: dict[str, Any]) -> dict[str, Any]:
    stats: dict[str, dict[str, Any]] = {}
    for _, _, name, value in verified_metric_rows(path, run):
        s = stats.get(name)
        if s is None:
            if len(stats) >= MAX_METRICS:
                continue
            s = stats[name] = {"count": 0, "n": 0, "sum": 0.0, "min": None, "max": None, "last": None}
        s["count"] += 1
        s["last"] = value
        if value is not None:
            s["n"] += 1
            s["sum"] += value
            s["min"] = value if s["min"] is None else min(s["min"], value)
            s["max"] = value if s["max"] is None else max(s["max"], value)
    keep = {name: _points(s["count"]) for name, s in stats.items()}
    seen = dict.fromkeys(stats, 0)
    points: dict[str, list[list[Any]]] = {name: [] for name in stats}
    # Only rescale columns whose finite readings overflowed the sum, using the existing second pass.
    scales = {k: max(abs(s["min"]), abs(s["max"])) for k, s in stats.items() if not math.isfinite(s["sum"])}
    scaled = dict.fromkeys(scales, 0.0)
    for step, _, name, value in verified_metric_rows(path, run):
        if name in scales and value is not None:
            scaled[name] += value / scales[name]
        index = seen.get(name)
        if index is None:  # a metric past the first 64, or the file changed between the passes
            continue
        if index in keep[name]:
            points[name].append([step, value])
        seen[name] = index + 1
    out = {}
    for name, s in stats.items():
        if seen[name] != s["count"]:
            return {}  # The recording changed between passes.
        mean = s["sum"] / s["n"] if s["n"] else None
        if name in scales:
            mean = min(1, max(-1, scaled[name] / s["n"])) * scales[name]
        out[name] = {
            "last": s["last"],
            "min": s["min"],
            "max": s["max"],
            "mean": mean if mean is None or math.isfinite(mean) else None,
            "points": points[name][:MAX_POINTS],
        }
    return out


def read_logs(path: Path):
    """Each log entry of logs.jsonl as {step, t, level, message}; malformed lines are skipped."""
    try:
        for line in _lines(path, MAX_LOGS_BYTES):
            try:
                entry = json.loads(line)
            except (ValueError, RecursionError):
                continue
            if not isinstance(entry, dict):
                continue
            level = entry.get("level")
            step, t = entry.get("step"), entry.get("t")
            yield {
                "step": step if isinstance(step, int) and not isinstance(step, bool) else None,
                "t": finite(float(t)) if isinstance(t, int | float) and not isinstance(t, bool) else None,
                "level": level if level in ("debug", "info", "warn", "error") else "info",
                "message": str(entry.get("message", ""))[:2000],
            }
    except OSError:
        return


def logs_tail(path: Path | None, count: int = MAX_LOG_TAIL) -> list[dict[str, Any]]:
    return list(deque(read_logs(path), maxlen=count)) if path is not None else []


def inline_recording(directory: Path, run: dict[str, Any]) -> dict[str, str] | None:
    """The files the player replays (run.json, metrics, logs, frame chunks) and sim.py (its params form runs the
    code again) as base64, or None when they come to more than 5 MB of base64 or one of them is missing."""
    names = ["run.json"]
    if safe_file(directory, "sim.py") is not None:
        names.append("sim.py")
    for key, default in (("metrics", "metrics.csv"), ("logs", "logs.jsonl")):
        if isinstance(run.get(key), dict):
            names.append(manifest_file(run, key, default))
    frames = run.get("frames")
    chunks = frames.get("chunks") if isinstance(frames, dict) else None
    if chunks is not None and not isinstance(chunks, list):
        return None
    names += [chunk.get("file") for chunk in chunks or [] if isinstance(chunk, dict)]
    if len(names) > 1100:  # a recording has at most 1004 files
        return None
    files: dict[str, str] = {}
    total = 0
    for name in dict.fromkeys(names):
        path = safe_file(directory, name)
        if path is None:
            return None
        try:
            size = path.stat().st_size
            total += 4 * ((size + 2) // 3)
            if total > MAX_INLINE_BYTES:
                return None
            with _open(path) as handle:
                data = handle.read(size + 1)
            if len(data) != size:  # it changed while being read
                return None
            files[name] = base64.b64encode(data).decode("ascii")
        except OSError:
            return None
    return files


def csv_cell(text: str) -> str:
    """A text cell with a leading ' when it would start a spreadsheet formula: names and messages come from the code."""
    return "'" + text if text[:1] in ("=", "+", "-", "@", "\t", "\r") else text


def csv_text(header: list[str], rows: list[list[Any]]) -> str:
    out = io.StringIO()
    writer = csv.writer(out, lineterminator="\n")
    writer.writerow(header)
    for row in rows:
        writer.writerow(["" if v is None else csv_cell(v) if isinstance(v, str) else v for v in row])
    return out.getvalue()


def inspect_metric(path: Path, run: dict[str, Any], args: dict[str, Any]) -> dict[str, Any]:
    """One bounded C4 scan, independent of get_run's sampled points and the CSV export limit.

    The file came from user code. A truncated stream cannot prove an extremum or a missing crossing.
    Check the manifest row count, ordering, shape and values before returning any evidence.
    """
    metric = args["metric"]
    channels = run.get("channels")
    items = channels.get("items") if isinstance(channels, dict) else None
    channel = items.get(metric) if isinstance(items, dict) else None
    unit = channel.get("unit") if isinstance(channel, dict) else None
    threshold = args.get("threshold")
    relation = args.get("relation", "at_least" if threshold is not None else None)
    start = int(args.get("from_step", 0))
    end = int(args.get("to_step", run["steps_completed"]))
    points: list[dict[str, Any]] = []
    limit = args.get("max_points", 10)
    low = high = first = None
    count = missing = 0
    observed = False
    for step, time, name, value in verified_metric_rows(path, run):
        if name != metric:
            continue
        observed = True
        if not start <= step <= end:
            continue
        point = {"step": step, "t": time, "value": value, "url": None}
        count += 1
        if len(points) < limit:
            points.append(point)
        if value is None:
            missing += 1
            continue
        if low is None or value < low["value"]:
            low = point
        if high is None or value > high["value"]:
            high = point
        if (
            threshold is not None
            and first is None
            and (value <= threshold if relation == "at_most" else value >= threshold)
        ):
            first = point
    if not observed and (not isinstance(channel, dict) or channel.get("kind") != "metric"):
        raise LookupError("The run did not record this metric.")
    return {
        "run_id": args["run_id"],
        "metric": metric,
        "status": run["status"],
        "steps_completed": run["steps_completed"],
        "unit": unit if isinstance(unit, str) and len(unit) <= 128 else None,
        "from_step": start,
        "to_step": end,
        "rows": count,
        "missing": missing,
        "truncated": count > len(points),
        "points": points,
        "min": low,
        "max": high,
        "threshold": threshold,
        "relation": relation,
        "first_match": first,
    }
