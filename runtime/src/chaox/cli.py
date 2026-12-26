"""The ``chaox`` command: run, check, sweep and compare simulations, replay their recordings, and push them to and
pull them from a Chaox server.

Exit codes: 0 the run completed (or stopped at its time limit), the check passed, the sweep had results, or the
push or pull was done; 1 the simulation failed (a run still writes its recording, with the error), no run of a sweep
had a result, or the server refused or couldn't be reached; 2 a usage or parameter error (nothing ran); 3 an
internal error in chaox itself; 130 interrupted (Ctrl-C).
"""

from __future__ import annotations

import argparse
import contextlib
import hashlib
import json
import math
import os
import secrets
import sys
import threading
import time
import traceback
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

from ._changes import check_changes
from ._check import check
from ._data import DataDir
from ._declare import DEFAULT_SETTINGS, MAX_STEPS
from ._inspect import inspect_source
from ._llm import ReplayProvider, read_replay
from ._params import ParamError, ParamSpec, resolve_values
from ._recording import pinned_packages, runtime_versions
from ._results import changes_text
from ._runner import RunResult, check_run_arguments, run
from ._session import Frame
from ._values import show
from ._version import __version__

__all__ = ["main"]

EXIT_OK, EXIT_FAILED, EXIT_USAGE, EXIT_INTERNAL = 0, 1, 2, 3


class UsageError(Exception):
    """Bad arguments or parameter values: reported with exit code 2, nothing runs."""


def _int_at_least(minimum: int, maximum: int | None = None):
    def parse(text: str) -> int:
        try:
            value = int(text)
        except ValueError:
            raise argparse.ArgumentTypeError(f"expected a whole number, got {text[:40]!r}") from None
        if value < minimum or (maximum is not None and value > maximum):
            upper = f" and at most {maximum}" if maximum is not None else ""
            raise argparse.ArgumentTypeError(f"must be at least {minimum}{upper}, got {value}")
        return value

    return parse


def _positive_float(text: str) -> float:
    try:
        value = float(text)
    except ValueError:
        raise argparse.ArgumentTypeError(f"expected a number, got {text!r}") from None
    if not (math.isfinite(value) and value > 0):
        raise argparse.ArgumentTypeError(f"must be a positive number, got {text}")
    return value


def _parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(prog="chaox", description="Run, check, inspect and replay Chaox simulations.")
    commands = parser.add_subparsers(dest="command", required=True, metavar="COMMAND")

    def params_options(p: argparse.ArgumentParser) -> None:
        p.add_argument(
            "-p", dest="param", action="append", default=[], metavar="NAME=VALUE", help="set a parameter (repeatable)"
        )

    def data_option(p: argparse.ArgumentParser) -> None:
        p.add_argument(
            "--data",
            metavar="DIR",
            help="the simulation's data files, for cx.data() (default: the data/ directory next to SIM.py, if any)",
        )

    p = commands.add_parser("run", help="run a simulation and write its recording")
    p.add_argument("sim", metavar="SIM.py")
    params_options(p)
    p.add_argument("--params-json", metavar="FILE|-", help="parameter values as a JSON object (- reads stdin)")
    p.add_argument(
        "--change",
        action="append",
        default=[],
        metavar="STEP:NAME=VALUE",
        help="change a live parameter from that step on (repeatable)",
    )
    p.add_argument("--steps", type=_int_at_least(1, MAX_STEPS), help="number of steps (default: the file's settings)")
    p.add_argument("--dt", type=_positive_float, help="time step (default: the file's settings)")
    p.add_argument("--seed", type=_int_at_least(0, 2**32 - 1), help="random seed (default: a random one)")
    p.add_argument("--record-every", type=_int_at_least(1, MAX_STEPS), metavar="K", help="record every K-th frame")
    p.add_argument("--max-frames", type=_int_at_least(1, MAX_STEPS), default=2000, metavar="F", help="frame budget")
    p.add_argument("--time-limit", type=_positive_float, metavar="SECONDS", help="stop after this much wall time")
    p.add_argument("--out", metavar="DIR", help="recording directory (default ./.chaox/runs/<time>-<name>)")
    data_option(p)
    p.add_argument(
        "--llm-replay",
        metavar="DIR",
        help="answer cx.llm() with a recording's calls (its directory or llm.jsonl) instead of calling a model",
    )
    p.add_argument("--json", action="store_true", help="print run.json instead of a report")
    p.add_argument("--quiet", action="store_true", help="print nothing unless the run fails")
    p.set_defaults(handler=_cmd_run)

    p = commands.add_parser(
        "sweep",
        help="run a simulation over a grid of parameter values, a random sample, or a search for the best ones",
        description="Run SIM.py over every combination of the swept values (or --samples random points, or a search "
        "for the values that make a number --lowest, --highest or --near another), with "
        "--seeds seeds each, and write results.csv (a row per run) and points.csv (each point's mean, std, min and "
        "max over its seeds). The rules and limits are chaox mcp's sweep tool's.",
    )
    p.add_argument("sim", metavar="SIM.py")
    p.add_argument(
        "-p",
        "--param",
        dest="param",
        action="append",
        default=[],
        metavar="NAME=VALUES",
        help="sweep a parameter over LO:HI:N (N values; LO:HI:N:log on a log scale; LO:HI with --samples) or "
        "A,B,C, or fix it to one value (repeatable)",
    )
    p.add_argument(
        "--samples",
        type=_int_at_least(1, 100_000),
        metavar="N",
        help="draw N random points from the ranges and lists instead of running every combination",
    )
    p.add_argument(
        "--sample-seed",
        type=_int_at_least(0, 2**32 - 1),
        metavar="S",
        help="the seed of the random draws (default: a random one, printed, so the draw can be repeated)",
    )
    goal = p.add_mutually_exclusive_group()
    for aim in ("lowest", "highest"):
        goal.add_argument(
            f"--{aim}",
            metavar="NAME",
            help=f"search: choose the --samples N settings so that a number of the result, or a metric, gets as "
            f"{aim[:-3]} as possible",
        )
    goal.add_argument("--near", metavar="NAME=X", help="search: bring that number as near to X as possible")
    p.add_argument("--seeds", default="1", metavar="K|A,B,C", help="seeds per point: K (seeds 1 to K) or a list (1)")
    p.add_argument("--steps", type=_int_at_least(1, MAX_STEPS), help="steps per run (default: the file's settings)")
    p.add_argument("--dt", type=_positive_float, help="time step (default: the file's settings)")
    p.add_argument(
        "--metric",
        action="append",
        metavar="NAME",
        help="a metric to report (repeatable; default: every metric's last value and the summary's numbers)",
    )
    p.add_argument("--jobs", type=_int_at_least(1, 256), metavar="N", help="runs at once (default: half the CPUs)")
    p.add_argument(
        "--max-runs",
        type=_int_at_least(1, 100_000),
        default=200,
        metavar="N",
        help="the most runs (points × seeds) the sweep may have (200, as chaox mcp)",
    )
    p.add_argument("--batch", action="store_true", help="batch runs: an hour each at most, instead of a minute")
    p.add_argument(
        "--time-limit", type=_positive_float, metavar="SECONDS", help="each run's time limit (60, or 3600 with --batch)"
    )
    p.add_argument("--out", metavar="DIR", help="the sweep's directory (default ./.chaox/sweeps/<time>-<name>)")
    data_option(p)
    p.add_argument("--json", action="store_true", help="print the result as JSON (as get_sweep returns one)")
    p.add_argument("--quiet", action="store_true", help="print nothing unless the sweep fails")
    p.set_defaults(handler=_cmd_sweep)

    p = commands.add_parser(
        "compare",
        help="compare 2 to 6 recordings: the parameters that differ and each metric",
        description="Compare run directories (recordings of chaox run, chaox sweep or chaox mcp) as the "
        "compare_runs tool does: which parameters differ, and each metric's last value (--json: min, max, mean "
        "and points over time too).",
    )
    p.add_argument("runs", nargs="+", metavar="RUN_DIR", help="run directories (2 to 6)")
    p.add_argument("--metric", action="append", metavar="NAME", help="only these metrics (repeatable)")
    p.add_argument(
        "--points",
        type=_int_at_least(0, 100),
        default=20,
        metavar="N",
        help="points over time per metric and run in --json (20)",
    )
    p.add_argument("--json", action="store_true", help="print the comparison as JSON (as compare_runs returns it)")
    p.set_defaults(handler=_cmd_compare)

    p = commands.add_parser("check", help="load a simulation and run setup and one step")
    p.add_argument("sim", metavar="SIM.py")
    params_options(p)
    data_option(p)
    p.add_argument("--json", action="store_true", help="print the check result as JSON")
    p.set_defaults(handler=_cmd_check)

    p = commands.add_parser("params", help="print a simulation's parameters and settings as JSON (static)")
    p.add_argument("sim", metavar="SIM.py")
    p.set_defaults(handler=_cmd_params)

    p = commands.add_parser("mcp", help="serve the Chaox tools to an AI agent over MCP (stdio); needs chaox[mcp]")
    p.add_argument(
        "--dir", default=".chaox", metavar="DIR", help="where runs and saved simulations go (default ./.chaox)"
    )
    p.add_argument(
        "--quick-seconds", type=_positive_float, default=60.0, metavar="S", help="a quick run's time limit (60)"
    )
    p.add_argument(
        "--batch-seconds", type=_positive_float, default=3600.0, metavar="S", help="a batch run's time limit (3600)"
    )
    p.add_argument("--max-runs", type=_int_at_least(1, 64), default=4, metavar="N", help="runs at once (4)")
    p.add_argument(
        "--jobs",
        type=_int_at_least(1, 256),
        default=None,
        metavar="N",
        help="runs of sweeps at once, all sweeps together (default: half the CPUs)",
    )
    p.add_argument(
        "--max-sweep-runs",
        type=_int_at_least(1, 100_000),
        default=200,
        metavar="N",
        help="the most runs (points × seeds) one sweep may have (200)",
    )
    p.set_defaults(handler=_cmd_mcp)

    p = commands.add_parser(
        "view",
        help="replay recordings in the browser, served read-only on 127.0.0.1 (--watch: run a file on each save)",
        description="Replay recordings in the browser, served read-only on 127.0.0.1. With --watch SIM.py, run the "
        "simulation, and again each time the file (or its data files) is saved: the open page follows the newest "
        "run.",
    )
    p.add_argument(
        "dir",
        metavar="DIR|SIM.py",
        help="a run directory, or a directory of runs such as .chaox; with --watch, a simulation file",
    )
    p.add_argument("--port", type=_int_at_least(0, 65535), default=0, metavar="N", help="port (default: a free one)")
    p.add_argument("--no-browser", action="store_true", help="print the address without opening a browser")
    w = p.add_argument_group("--watch", "run SIM.py on each save; these options go with --watch")
    w.add_argument("--watch", action="store_true", help="run SIM.py, and again each time it changes")
    params_options(w)
    w.add_argument("--steps", type=_int_at_least(1, MAX_STEPS), help="number of steps (default: the file's settings)")
    w.add_argument("--dt", type=_positive_float, help="time step (default: the file's settings)")
    w.add_argument(
        "--seed", type=_int_at_least(0, 2**32 - 1), help="random seed of every run (default: one picked at the start)"
    )
    w.add_argument("--time-limit", type=_positive_float, metavar="SECONDS", help="stop a run after this much wall time")
    w.add_argument("--out", metavar="DIR", help="where the runs go (default ./.chaox/watch/<name>; the last 10 kept)")
    data_option(w)
    p.set_defaults(handler=_cmd_view)

    server_help = (
        "The server is CHAOX_URL (or --url) and the key CHAOX_TOKEN, an API key from the web app "
        "(never an option, so it stays off the command line)."
    )
    p = commands.add_parser(
        "push",
        help="save a simulation file and its data files to a Chaox server",
        description="Save SIM.py, and the data files next to it, to a Chaox server through its /mcp endpoint: a new "
        "private simulation the first time, the same one after that (.chaox/remote.json next to the file remembers "
        "it). The token needs the write scope, and read to update a simulation. " + server_help,
    )
    p.add_argument("sim", metavar="SIM.py")
    p.add_argument("--name", help="the simulation's name (default: the server's, or the file's name when new)")
    p.add_argument("--description", help="one or two sentences on what it models")
    p.add_argument("--workspace", metavar="SLUG", help="the workspace of a new simulation (default: the token's)")
    p.add_argument("--id", dest="simulation_id", metavar="ID", help="push to this simulation (one pulled elsewhere)")
    p.add_argument("--create", action="store_true", help="save as a new simulation, even if the file was pushed before")
    p.add_argument("--new-version", action="store_true", help="keep a private checkpoint and start a new draft")
    p.add_argument("--force", action="store_true", help="replace the server's code even if it changed there since")
    data_option(p)
    p.add_argument(
        "--publish",
        action="store_true",
        help="not possible: an API key can't publish (a person publishes, in the web app)",
    )
    p.add_argument("--url", metavar="URL", help="the server's address (default: CHAOX_URL)")
    p.add_argument("--json", action="store_true", help="print what was done as JSON")
    p.set_defaults(handler=_cmd_push)

    p = commands.add_parser(
        "pull",
        help="write a simulation and its data files from a Chaox server",
        description="Write a saved simulation's code (and its data files, into data/ next to it) from a Chaox server "
        "through its /mcp endpoint. A file or data file with changes of its own isn't replaced without --force. "
        "The token needs the read scope. " + server_help,
    )
    p.add_argument("simulation", metavar="ID|URL", help="the simulation's id, or its page's address on the server")
    p.add_argument("--version", type=_int_at_least(1), metavar="N", help="this version (default: the current one)")
    p.add_argument("--out", metavar="FILE", help="the file to write (default: the simulation's name, as name.py)")
    p.add_argument("--data", metavar="DIR", help="where the data files go (default: data/ next to the file)")
    p.add_argument("--force", action="store_true", help="replace a file or data file with changes of its own")
    p.add_argument("--url", metavar="URL", help="the server's address (default: CHAOX_URL)")
    p.add_argument("--json", action="store_true", help="print what was done as JSON")
    p.set_defaults(handler=_cmd_pull)

    p = commands.add_parser("guide", help="print the API guide")
    p.set_defaults(handler=_cmd_guide)

    p = commands.add_parser("version", help="print the versions of chaox, Python and the supported packages")
    p.set_defaults(handler=_cmd_version)
    return parser


def _read_source(path_text: str) -> tuple[str, str]:
    path = Path(path_text)
    try:
        return path.read_text(encoding="utf-8"), path.name
    except FileNotFoundError:
        raise UsageError(f"{path_text}: no such file") from None
    except UnicodeDecodeError:
        raise UsageError(f"{path_text}: not UTF-8 text") from None
    except OSError as exc:
        raise UsageError(f"{path_text}: {exc.strerror or exc}") from None


def _params_json(where: str) -> dict[str, Any]:
    try:
        text = sys.stdin.read() if where == "-" else Path(where).read_text(encoding="utf-8")
    except OSError as exc:
        raise UsageError(f"--params-json {where}: {exc.strerror or exc}") from None
    try:
        data = json.loads(text)
    except ValueError as exc:
        raise UsageError(f"--params-json {where}: not JSON ({exc})") from None
    if not isinstance(data, dict):
        raise UsageError(f"--params-json {where}: expected a JSON object of name: value")
    return data


def _parse_assignment(item: str, specs: dict[str, ParamSpec], option: str) -> tuple[str, Any]:
    name, sep, text = item.partition("=")
    name = name.strip()
    if not sep or not name:
        raise UsageError(f"{option}: expected NAME=VALUE, e.g. n=500")
    spec = specs.get(name)
    if spec is None:
        known = ", ".join(specs) or "none declared"
        raise UsageError(f"{option}: unknown parameter {name!r} (parameters: {known})")
    try:
        return name, spec.parse(text, name)
    except ParamError as exc:
        raise UsageError(f"{option}: {exc}") from None


def _parse_assignments(assignments: list[str], specs: dict[str, ParamSpec]) -> dict[str, Any]:
    return dict(_parse_assignment(item, specs, f"-p {item!r}") for item in assignments)


def _given_changes(items: list[str], source: str, filename: str) -> list[dict[str, Any]] | None:
    """The changes that --change asks for. A file that can't be read statically fails when it loads."""
    info = inspect_source(source, filename)
    if not items or not info.ok:
        return None
    changes = []
    for item in items:
        step, sep, assignment = item.partition(":")
        if not sep or not step.strip().isdecimal():
            raise UsageError(f"--change {item!r}: expected STEP:NAME=VALUE, e.g. 120:rate=0.5")
        name, value = _parse_assignment(assignment, info.params, f"--change {item!r}")
        changes.append({"step": int(step), "params": {name: value}})
    try:
        check_changes(info.params, changes)
    except ParamError as exc:
        raise UsageError(str(exc)) from None
    return changes


def _given_params(args: argparse.Namespace, source: str, filename: str, from_json: bool) -> dict[str, Any] | None:
    """Parameter values from --params-json and -p, checked against the file's declarations.

    When the file can't be read statically (a syntax error, say) they're passed on unchecked: loading reports
    the real problem.
    """
    info = inspect_source(source, filename)
    given: dict[str, Any] = _params_json(args.params_json) if from_json and args.params_json else {}
    if not info.ok:
        return given or None
    given.update(_parse_assignments(args.param, info.params))
    try:
        resolve_values(info.params, given)
    except ParamError as exc:
        raise UsageError(str(exc)) from None
    return given or None


def _data_dir(args: argparse.Namespace) -> DataDir:
    """The files of --data, or of the data/ directory next to the simulation file when there is one."""
    if args.data:
        path, option = Path(args.data), f"--data {args.data}"
    else:
        path, option = Path(args.sim).parent / "data", f"{Path(args.sim).parent / 'data'}"
        if not path.is_dir():
            return DataDir(None)
    try:
        return DataDir(path)
    except ValueError:
        raise UsageError(f"{option}: not a directory") from None
    except OSError as exc:
        raise UsageError(f"{option}: {exc.strerror or exc}") from None


def _default_out(filename: str) -> Path:
    stamp = datetime.now(UTC).strftime("%Y%m%d-%H%M%S")
    base = Path(".chaox") / "runs" / f"{stamp}-{Path(filename).stem}"
    out, n = base, 2
    while out.exists():
        out = base.with_name(f"{base.name}-{n}")
        n += 1
    return out


def _table(pairs: list[tuple[str, Any]], indent: str = "  ") -> list[str]:
    width = max((len(k) for k, _ in pairs), default=0)
    return [f"{indent}{k.ljust(width)}  {show(v)}" for k, v in pairs]


def _report(result: RunResult, out: Path) -> str:
    lines = [
        f"{result.status}: {result.steps_completed} of {result.steps} steps, t = {show(result.t)}, "
        f"{result.duration_seconds:.2f} s (seed {result.seed})"
    ]
    if result.params:
        lines.append("params: " + ", ".join(f"{k}={show(v)}" for k, v in result.params.items()))
    if result.changes:
        lines.append("changes: " + changes_text(result.changes))
    if result.summary:
        lines.append("summary:")
        lines += _table(list(result.summary.items()))
    last: dict[str, Any] = {}
    for _, _, name, value in result.iter_metrics():
        last[name] = value
    if last and result.summary is not None and set(last) != set(result.summary):
        lines.append("metrics (last value):")
        lines += _table(list(last.items()))
    if result.data_files:
        files = result.data_files
        listed = ", ".join(f"{f['name']} ({f['size']} bytes)" for f in files[:10])
        lines.append(f"data: {listed}" + (f" and {len(files) - 10} more" if len(files) > 10 else ""))
    if result.llm_calls:
        section = result.manifest().get("llm") or {}
        lines.append(
            f"llm: {section.get('calls', 0)} calls, {section.get('input_tokens', 0)} input and "
            f"{section.get('output_tokens', 0)} output tokens"
        )
    if result.logs:
        tail = result.logs[-5:]
        lines.append(f"logs (last {len(tail)} of {len(result.logs)}):")
        lines += [f"  [step {e['step']}] {e['level']}: {e['message']}" for e in tail]
    lines.append(f"recording: {out}")
    return "\n".join(lines)


def _progress(quiet: bool):
    """An on_frame callback that shows the step count on a terminal, at most a few times a second."""
    if quiet or not sys.stderr.isatty():
        return None, lambda: None
    state = {"next": time.perf_counter() + 1.0, "shown": False}

    def on_frame(frame: Frame) -> None:
        now = time.perf_counter()
        if now >= state["next"]:
            state["next"] = now + 0.25
            state["shown"] = True
            sys.stderr.write(f"\rstep {frame.step}, t = {frame.t:.6g} ")
            sys.stderr.flush()

    def clear() -> None:
        if state["shown"]:
            sys.stderr.write("\r\033[K")
            sys.stderr.flush()

    return on_frame, clear


def _cmd_run(args: argparse.Namespace) -> int:
    source, filename = _read_source(args.sim)
    given = _given_params(args, source, filename, from_json=True)
    changes = _given_changes(args.change, source, filename)
    data_dir = _data_dir(args)
    options = {
        "seed": args.seed,
        "steps": args.steps,
        "dt": args.dt,
        "record_every": args.record_every,
        "max_frames": args.max_frames,
        "time_limit": args.time_limit,
    }
    try:
        check_run_arguments(**options)
    except (ValueError, TypeError) as exc:
        raise UsageError(str(exc)) from None
    if args.llm_replay:
        try:
            options["llm"] = ReplayProvider(read_replay(args.llm_replay), f"the recording in {args.llm_replay}")
        except (OSError, ValueError) as exc:
            raise UsageError(f"--llm-replay: {exc}") from None
    on_frame, clear = _progress(args.quiet or args.json)
    out = Path(args.out) if args.out else _default_out(filename)
    try:
        # The recording streams to out as the run goes; nothing is written when the parameters are refused.
        result = run(
            source,
            params=given,
            changes=changes,
            filename=filename,
            on_frame=on_frame,
            directory=out,
            data_dir=data_dir,
            **options,
        )
    finally:
        clear()
    if result.error is not None and result.error.phase == "params":
        raise UsageError(result.error.message)
    manifest = result.run_json if result.run_json is not None else result.write(out)
    if args.json:
        print(json.dumps(manifest, ensure_ascii=False, indent=2))
    elif not args.quiet:
        print(_report(result, out))
    if result.error is not None:
        print(result.error.describe(), file=sys.stderr)
    return EXIT_OK if result.status in ("completed", "time_limit") else EXIT_FAILED


def _check_report(result: dict[str, Any]) -> str:
    lines = ["ok" if result["ok"] else "not ok"]
    for p in result["problems"]:
        where = f"line {p['line']}: " if p.get("line") else ""
        lines.append(f"{p['severity']} ({p['phase']}): {where}{p['message']}")
        if p.get("traceback"):
            lines += ["  " + line for line in p["traceback"].rstrip("\n").splitlines()]
        elif p.get("source_line"):
            lines.append(f"    {p['source_line']}")
    if result["params"]:
        lines.append(
            "params: " + ", ".join(f"{p['name']} ({p['kind']}, {show(p['default'])})" for p in result["params"])
        )
    s = result["settings"]
    lines.append(f"settings: steps={s['steps']}, dt={show(s['dt'])}")
    items = result["channels"]["items"]
    if items:
        lines.append("channels: " + ", ".join(f"{name} ({item['kind']})" for name, item in items.items()))
    if result["step_seconds"] is not None:
        lines.append(f"setup {result['setup_seconds']:.4f} s, one step {result['step_seconds']:.4f} s")
    if result["summary"]:
        lines.append("summary: " + ", ".join(f"{k}={show(v)}" for k, v in result["summary"].items()))
    for entry in result["logs"][-10:]:
        lines.append(f"log [step {entry['step']}] {entry['level']}: {entry['message']}")
    return "\n".join(lines)


def _cmd_check(args: argparse.Namespace) -> int:
    source, filename = _read_source(args.sim)
    given = _given_params(args, source, filename, from_json=False)
    result = check(source, params=given, filename=filename, data_dir=_data_dir(args))
    if any(p["phase"] == "params" and p["severity"] == "error" for p in result["problems"]):
        raise UsageError(next(p["message"] for p in result["problems"] if p["phase"] == "params"))
    print(json.dumps(result, ensure_ascii=False, indent=2) if args.json else _check_report(result))
    return EXIT_OK if result["ok"] else EXIT_FAILED


def _default_sweep_dir(filename: str) -> Path:
    stamp = datetime.now(UTC).strftime("%Y%m%d-%H%M%S")
    base = Path(".chaox") / "sweeps" / f"{stamp}-{Path(filename).stem}"
    out, n = base, 2
    while out.exists():
        out = base.with_name(f"{base.name}-{n}")
        n += 1
    return out


def _goal(args: argparse.Namespace) -> dict[str, Any] | None:
    """What ``chaox sweep`` searches for, as the spec says it."""
    for aim in ("lowest", "highest"):
        if name := getattr(args, aim):
            return {"metric": name, "aim": aim}
    if args.near is None:
        return None
    name, _, text = args.near.rpartition("=")
    try:
        target = float(text)
    except ValueError:
        target = math.nan
    if not name or not math.isfinite(target):
        raise UsageError(f"--near {args.near!r}: expected NAME=NUMBER")
    return {"metric": name, "aim": target}


def _cmd_sweep(args: argparse.Namespace) -> int:
    from ._jobs import default_jobs
    from ._sweep import (
        BATCH_SECONDS,
        QUICK_SECONDS,
        AxisError,
        launcher,
        parse_assignment,
        parse_seeds,
        progress_line,
        report,
        result,
    )
    from ._sweep_runner import SweepRunner
    from ._sweep_spec import MAX_METRICS, SpecError, TooManyRuns, parse_spec

    source, filename = _read_source(args.sim)
    info = inspect_source(source, filename)
    if not info.ok:
        problems = [p.to_json() for p in info.problems if p.severity == "error"]
        lines = [f"line {p['line']}: {p['message']}" if p.get("line") else p["message"] for p in problems]
        print(f"chaox sweep: {filename} can't be swept: " + "; ".join(lines or ["it can't be read"]), file=sys.stderr)
        print(f"(chaox check {args.sim} says more)", file=sys.stderr)
        return EXIT_FAILED
    axes: dict[str, Any] = {}
    fixed: dict[str, Any] = {}
    try:
        for item in args.param:
            name, what, value = parse_assignment(item, info.params)
            if name in axes or name in fixed:
                raise UsageError(f"-p {item!r}: {name} is given twice")
            (axes if what == "axis" else fixed)[name] = value
        seeds = parse_seeds(args.seeds)
    except AxisError as exc:
        raise UsageError(str(exc)) from None
    if not axes:
        raise UsageError("nothing to sweep: give a parameter a range or a list, e.g. -p rate=0.1:0.5:5 or -p mode=a,b")
    goal = _goal(args)
    if goal is not None and args.samples is None:
        raise UsageError("a search needs --samples N: how many settings it may try")
    if args.samples is None:
        for name, node in axes.items():
            if isinstance(node, dict) and "count" not in node:
                raise UsageError(
                    f"-p {name}={node['from']:g}:{node['to']:g}: a range in a grid needs N, how many values "
                    f"({name}={node['from']:g}:{node['to']:g}:5), or draw random points with --samples N"
                )
    if args.sample_seed is not None and args.samples is None:
        raise UsageError("--sample-seed goes with --samples (the seed of the random points)")
    if args.metric and len(args.metric) > MAX_METRICS:
        raise UsageError(f"--metric: at most {MAX_METRICS} metrics")
    spec_args: dict[str, Any] = {
        "axes": axes,
        "seeds": seeds,
        "params": fixed,
        "kind": "batch" if args.batch else "quick",
    }
    if args.samples is not None:
        spec_args.update(mode="random", samples=args.samples)
        if goal is not None:
            spec_args.update(mode="search", goal=goal)
        if args.sample_seed is not None:
            spec_args["sample_seed"] = args.sample_seed
    if args.steps is not None:
        spec_args["steps"] = args.steps
    if args.dt is not None:
        spec_args["dt"] = args.dt
    if args.metric:
        spec_args["metrics"] = args.metric
    schema = [spec.to_json(name) for name, spec in info.params.items()]
    try:
        spec = parse_spec(
            spec_args, schema, args.max_runs, limit="chaox sweep runs at most {max} unless --max-runs allows more"
        )
    except TooManyRuns as exc:
        raise UsageError(exc.problems[0]["message"]) from None
    except SpecError as exc:
        raise UsageError("; ".join(f"{p['path']}: {p['message']}" for p in exc.problems)) from None

    data = _data_dir(args)
    if args.out:
        out = Path(args.out)
        if out.exists() and (not out.is_dir() or any(out.iterdir())):
            raise UsageError(f"--out {args.out}: exists and isn't an empty directory (a sweep writes a new one)")
    else:
        out = _default_sweep_dir(filename)
    time_limit = args.time_limit or (BATCH_SECONDS if args.batch else QUICK_SECONDS)
    try:
        out.mkdir(parents=True, exist_ok=True)
    except OSError as exc:
        raise UsageError(f"{out}: {exc.strerror or exc}") from None
    quiet = args.quiet or args.json
    interrupted = False
    with progress_line(not quiet and sys.stderr.isatty()) as on_progress:
        jobs = args.jobs or default_jobs()
        sweep = SweepRunner(
            spec,
            out,
            launcher(spec, source, filename, out, time_limit, data.root),
            threading.BoundedSemaphore(jobs),
            {
                "file": filename,
                "code_sha256": hashlib.sha256(source.encode("utf-8")).hexdigest(),
                "jobs": jobs,
                "time_limit": time_limit,
            },
            on_progress,
        )
        try:
            sweep.start()
            while not sweep.ended.wait(0.2):
                pass
        except KeyboardInterrupt:
            interrupted = True
            sweep.stop("Interrupted (Ctrl-C): no more runs started, and the runs still going were stopped.")
        record = sweep.snapshot()
    outcome = result(record, spec, out)
    if args.json:
        print(json.dumps(outcome, ensure_ascii=False, indent=2))
    elif not args.quiet or record["status"] != "completed":
        print(report(outcome, filename))
    if interrupted:
        return 130
    return EXIT_OK if record["status"] == "completed" else EXIT_FAILED


def _cmd_compare(args: argparse.Namespace) -> int:
    from ._compare import MAX_RUNS, NotARun, compare_directories

    if not 2 <= len(args.runs) <= MAX_RUNS:
        raise UsageError(f"give 2 to {MAX_RUNS} run directories, not {len(args.runs)}")
    for path in args.runs:
        if not Path(path).is_dir():
            raise UsageError(f"{path}: not a directory (give the run directories of recordings)")
    try:
        structured, text = compare_directories(args.runs, args.metric, args.points)
    except (NotARun, ValueError) as exc:
        raise UsageError(str(exc)) from None
    if args.json:
        print(json.dumps(structured, ensure_ascii=False, indent=2))
    else:
        print(text)
    return EXIT_OK


def _server(args: argparse.Namespace):
    from ._remote import McpClient, RemoteUsage, server_from, token_from_env

    try:
        token = token_from_env()
        return McpClient(server_from(args.url, token), token)
    except RemoteUsage as exc:
        raise UsageError(str(exc)) from None


def _cmd_push(args: argparse.Namespace) -> int:
    from ._remote import PushOptions, RemoteError, RemoteUsage, clean, find_link, links_path, push

    sim = Path(args.sim)
    if args.publish:
        where = ""
        with contextlib.suppress(RemoteError, RemoteUsage, UsageError):
            link = find_link(links_path(sim), _server(args).base, sim.name)
            if link and isinstance(link.get("url"), str):
                where = f" ({clean(link['url'], 500)})"
        raise UsageError(
            "--publish: an API key can't publish a simulation; a person publishes it, from its page in the web "
            f"app{where}. Push without --publish, then publish it there."
        )
    if args.create and args.simulation_id:
        raise UsageError("--create makes a new simulation; --id pushes to one that exists: give one of them")
    source, filename = _read_source(args.sim)
    info = inspect_source(source, filename)
    if not info.ok:
        problems = [p.to_json() for p in info.problems if p.severity == "error"]
        lines = [f"line {p['line']}: {p['message']}" if p.get("line") else p["message"] for p in problems]
        print(f"chaox push: {filename} doesn't load: " + "; ".join(lines or ["it can't be read"]), file=sys.stderr)
        print(f"(chaox check {args.sim} says more; nothing was pushed)", file=sys.stderr)
        return EXIT_FAILED
    data = _data_dir(args)
    client = _server(args)
    options = PushOptions(
        name=args.name,
        description=args.description,
        workspace=args.workspace,
        simulation_id=args.simulation_id,
        create=args.create,
        new_version=args.new_version,
        force=args.force,
    )
    try:
        done = push(client, sim, source, data.root, options, log=lambda text: print(text, file=sys.stderr))
    except RemoteUsage as exc:
        raise UsageError(str(exc)) from None
    except RemoteError as exc:
        print(f"chaox push: {exc}", file=sys.stderr)
        return EXIT_FAILED
    if args.json:
        print(json.dumps(done, ensure_ascii=False, indent=2))
        return EXIT_OK
    what = "new simulation" if done["created"] else ("unchanged" if done["code"] == "unchanged" else "updated")
    print(
        f"Pushed {filename} to {done['server']}: {clean(done['name'], 200)!r}, simulation {done['simulation_id']}, "
        f"version {done['version']} ({what})."
    )
    files = done["data"]
    parts = [f"put {', '.join(f['name'] for f in files['put'])}"] if files["put"] else []
    if files["unchanged"]:
        parts.append(f"{len(files['unchanged'])} unchanged")
    if files["server_only"]:
        parts.append(f"on the server only (left as they are): {', '.join(files['server_only'])}")
    if parts:
        print("Data files: " + "; ".join(parts) + ".")
    if done["url"]:
        print(clean(done["url"], 500))
    if not done["public"]:
        print("It is private: to share it, publish it from its page in the web app (an API key can't).")
    return EXIT_OK


def _cmd_pull(args: argparse.Namespace) -> int:
    from ._remote import PullOptions, RemoteError, RemoteUsage, check_target_server, clean, parse_target, pull

    try:
        simulation_id, named = parse_target(args.simulation, None)
    except RemoteUsage as exc:
        raise UsageError(str(exc)) from None
    client = _server(args)
    try:
        check_target_server(named, client.base)
    except RemoteUsage as exc:
        raise UsageError(str(exc)) from None
    options = PullOptions(
        version=args.version,
        out=Path(args.out) if args.out else None,
        data=Path(args.data) if args.data else None,
        force=args.force,
    )
    try:
        done = pull(client, simulation_id, options, log=lambda text: print(text, file=sys.stderr))
    except RemoteUsage as exc:
        raise UsageError(str(exc)) from None
    except RemoteError as exc:
        print(f"chaox pull: {exc}", file=sys.stderr)
        return EXIT_FAILED
    if args.json:
        print(json.dumps(done, ensure_ascii=False, indent=2))
        return EXIT_OK
    what = {"new": "written", "updated": "updated", "unchanged": "unchanged"}[done["code"]]
    print(
        f"Pulled {clean(done['name'], 200)!r} (simulation {done['simulation_id']}, version {done['version']}) "
        f"from {done['server']}: {done['file']} {what}."
    )
    files = done["data"]
    parts = []
    if files["written"]:
        parts.append(f"wrote {', '.join(f['name'] for f in files['written'])} to {done['data_dir']}")
    if files["unchanged"]:
        parts.append(f"{len(files['unchanged'])} unchanged")
    if files["local_only"]:
        parts.append(f"only here (left as they are): {', '.join(files['local_only'])}")
    if parts:
        print("Data files: " + "; ".join(parts) + ".")
    print(f"Run it with: chaox run {done['file']}; push changes back with: chaox push {done['file']}")
    return EXIT_OK


def _cmd_params(args: argparse.Namespace) -> int:
    source, filename = _read_source(args.sim)
    info = inspect_source(source, filename)
    out = {
        "params": [spec.to_json(name) for name, spec in info.params.items()],
        "settings": {**DEFAULT_SETTINGS, **info.settings},
        "problems": [p.to_json() for p in info.problems],
    }
    print(json.dumps(out, ensure_ascii=False, indent=2))
    return EXIT_OK if info.ok else EXIT_FAILED


def _cmd_mcp(args: argparse.Namespace) -> int:
    try:
        from .mcp.server import serve
    except ImportError as exc:
        if (exc.name or "").split(".")[0] in ("mcp", "mcp_types", "jsonschema", "anyio", "pydantic"):
            raise UsageError(
                f"needs the mcp extra ({exc.name} is missing): pip install 'chaox[mcp]', "
                "or run it with uvx --from 'chaox[mcp]' chaox mcp"
            ) from None
        raise
    from ._jobs import default_jobs
    from .mcp._tools import Settings

    settings = Settings(
        quick_seconds=args.quick_seconds,
        batch_seconds=args.batch_seconds,
        max_runs=args.max_runs,
        jobs=args.jobs or default_jobs(),
        max_sweep_runs=args.max_sweep_runs,
    )
    serve(Path(args.dir).resolve(), settings)
    return EXIT_OK


def _cmd_watch(args: argparse.Namespace) -> int:
    from ._view import PortError, serve
    from ._watch import KEEP, Watcher

    sim = Path(args.dir)
    if not sim.is_file():
        raise UsageError(f"{args.dir}: no such file (--watch takes a simulation file, such as sim.py)")
    if args.data:
        data: Path | None = Path(args.data)
        if not data.is_dir():
            raise UsageError(f"--data {args.data}: not a directory")
    else:
        data = sim.parent / "data"  # watched, and given to the runs once it exists
    seed = args.seed if args.seed is not None else secrets.randbelow(2**32)

    def params(source: str, filename: str) -> dict[str, Any] | None:
        info = inspect_source(source, filename)
        if not info.ok:
            return None  # the run says what's wrong with the file
        try:
            given = _parse_assignments(args.param, info.params)
        except UsageError as exc:
            raise ValueError(str(exc)) from None
        resolve_values(info.params, given)
        return given or None

    root = Path(args.out) if args.out else Path(".chaox") / "watch" / sim.stem
    try:
        watcher = Watcher(
            sim.resolve(),
            root.resolve(),
            params=params,
            seed=seed,
            steps=args.steps,
            dt=args.dt,
            time_limit=args.time_limit,
            data_dir=data.resolve(),
        )
    except OSError as exc:
        raise UsageError(f"{root}: {exc.strerror or exc}") from None
    print(f"chaox view: watching {sim} (every run with seed {seed}; runs in {root}, the last {KEEP} kept)", flush=True)
    try:
        return serve(root.resolve(), args.port, open_browser=not args.no_browser, watch=watcher)
    except PortError as exc:
        raise UsageError(f"--port {args.port}: {exc}") from None


WATCH_ONLY = ("param", "steps", "dt", "seed", "time_limit", "out", "data")


def _cmd_view(args: argparse.Namespace) -> int:
    from ._view import PortError, serve

    if args.watch:
        return _cmd_watch(args)
    given = [name for name in WATCH_ONLY if getattr(args, name) not in (None, [])]
    if given:
        option = "-p" if given[0] == "param" else "--" + given[0].replace("_", "-")
        raise UsageError(f"{option} goes with --watch SIM.py (a run on each save)")
    root = Path(args.dir)
    if not root.is_dir():
        raise UsageError(f"{args.dir}: not a directory (give a run directory or a directory of runs)")
    try:
        return serve(root.resolve(), args.port, open_browser=not args.no_browser)
    except PortError as exc:
        raise UsageError(f"--port {args.port}: {exc}") from None


def _cmd_guide(args: argparse.Namespace) -> int:
    from . import guide

    sys.stdout.write(guide())
    return EXIT_OK


def _cmd_version(args: argparse.Namespace) -> int:
    versions = runtime_versions()
    print(f"chaox {__version__}")
    print(f"python {versions['python']} ({versions['platform']})")
    installed = ", ".join(f"{k} {v}" for k, v in versions["packages"].items()) or "none"
    print(f"packages: {installed}")
    pinned = pinned_packages()
    if pinned:
        print(
            f"supported (Pyodide {pinned['pyodide']}): " + ", ".join(f"{k} {v}" for k, v in pinned["packages"].items())
        )
    return EXIT_OK


def main(argv: list[str] | None = None) -> int:
    """The chaox command; returns the exit code."""
    parser = _parser()
    try:
        args = parser.parse_args(argv)
    except SystemExit as exc:  # --help, or argparse's own usage errors (code 2)
        return exc.code if isinstance(exc.code, int) else EXIT_USAGE
    try:
        return args.handler(args)
    except UsageError as exc:
        print(f"chaox {args.command}: {exc}", file=sys.stderr)
        return EXIT_USAGE
    except BrokenPipeError:  # e.g. `chaox guide | head`
        devnull = os.open(os.devnull, os.O_WRONLY)
        os.dup2(devnull, sys.stdout.fileno())
        return EXIT_OK
    except KeyboardInterrupt:
        print("interrupted", file=sys.stderr)
        return 130
    except Exception:
        traceback.print_exc()
        print(f"chaox {args.command}: internal error (please report it with the traceback above)", file=sys.stderr)
        return EXIT_INTERNAL
