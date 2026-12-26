"""``chaox-eval``: run the eval, list its tasks, show an arm's system prompt, or verify the reference solutions."""

from __future__ import annotations

import argparse
import json
import shlex
import subprocess
import sys
from pathlib import Path

from .arms import ARM_NAMES, Arm, ArmUnavailable
from .paths import RESULTS_DIR
from .providers import MAX_QUOTA_ERRORS, PROVIDERS, GenerationSettings, ProviderError, default_model, make_provider
from .sandbox import Sandbox
from .tasks import Task, select_tasks


def _temperature(text: str) -> float | None:
    if text.lower() in ("none", "default", ""):
        return None
    value = float(text)
    if not 0.0 <= value <= 2.0:
        raise argparse.ArgumentTypeError("temperature must be between 0 and 2, or none")
    return value


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(
        prog="chaox-eval",
        description="How reliably do models write working Chaox simulations with the chaox Python API? "
        "Runs behaviour-checked tasks through a model and a repair loop.",
    )
    p.add_argument("--arms", default="new", help="comma-separated arms (default and only arm: new)")
    p.add_argument("--provider", default="stub", choices=PROVIDERS, help="default: stub (canned answers, no key)")
    p.add_argument("--model", help="model id (default: CHAOX_EVAL_<PROVIDER>_MODEL or the provider's default)")
    p.add_argument(
        "--key-command",
        metavar="CMD",
        help="a command that prints the provider's API key (run without a shell), e.g. "
        '"security find-generic-password -s chaox-eval-gemini -w"; keeps the key out of every '
        "process environment",
    )
    p.add_argument("--tasks", default="all", help="all, easy, medium, hard, or task ids, comma-separated")
    p.add_argument("--repeats", type=int, default=1, help="trials per task and arm (default: 1)")
    p.add_argument(
        "--retries",
        type=int,
        default=3,
        help="repairs after the first attempt (default 3)",
    )
    p.add_argument(
        "--temperature",
        type=_temperature,
        default=0.4,
        help="sampling temperature, or none (default 0.4). Not sent where the "
        "API refuses one (Anthropic, OpenAI reasoning models); results record that",
    )
    p.add_argument(
        "--max-tokens",
        type=int,
        default=32768,
        help="output token limit per call (default 32768)",
    )
    p.add_argument(
        "--effort",
        choices=("low", "medium", "high", "xhigh", "max"),
        help="how much the model thinks (anthropic, openai)",
    )
    p.add_argument("--jobs", type=int, default=4, help="trials in parallel (default: 4)")
    p.add_argument(
        "--max-quota-errors",
        type=int,
        default=MAX_QUOTA_ERRORS,
        metavar="N",
        help="stop the eval after N errors in a row saying the provider's quota or credit is used up "
        f"(default: {MAX_QUOTA_ERRORS}; 0: never). Rate limits are retried with backoff instead",
    )
    p.add_argument(
        "--new-run-timeout",
        type=float,
        default=120.0,
        help="seconds a run of the new arm may take before it is stopped (default: 120)",
    )
    p.add_argument(
        "--slow-after", type=float, default=60.0, help="a run that takes longer is reported as too slow (default: 60)"
    )
    p.add_argument("--out", type=Path, default=RESULTS_DIR, help="results directory (default: eval/results)")
    p.add_argument("--guide", type=Path, help="system prompt file for the new arm (default: `chaox guide`)")
    p.add_argument("--stub-script", type=Path, help="JSON replies for the stub provider ({'task/arm': [...]})")
    p.add_argument(
        "--no-os-sandbox",
        action="store_true",
        help="don't use sandbox-exec/unshare around generated code (still subprocesses with limits)",
    )
    p.add_argument(
        "--allow-unisolated",
        action="store_true",
        help="run a real provider even without OS isolation (generated code could then read other "
        "processes' environments and reach the network)",
    )
    p.add_argument("--keep-workdirs", action="store_true", help="keep each trial's working directory")
    actions = p.add_mutually_exclusive_group()
    actions.add_argument("--list-tasks", action="store_true", help="list the tasks and exit")
    actions.add_argument("--show-prompt", choices=ARM_NAMES, help="print an arm's system prompt and exit")
    actions.add_argument(
        "--references", action="store_true", help="run the reference solutions through the arms and checks, and exit"
    )
    p.add_argument(
        "--seeds", type=int, default=1, help="with --references: seeds 1..N for stochastic tasks (default: 1)"
    )
    return p


def make_arm(name: str, args: argparse.Namespace, sandbox: Sandbox) -> Arm:
    from .arms.new import NewArm

    return NewArm(sandbox, args.new_run_timeout, guide_path=args.guide)


def _arm_names(text: str) -> list[str]:
    names = [n.strip() for n in text.split(",") if n.strip()]
    unknown = [n for n in names if n not in ARM_NAMES]
    if unknown or not names:
        raise SystemExit(f"chaox-eval: --arms takes {', '.join(ARM_NAMES)}; got {text!r}")
    return list(dict.fromkeys(names))


def _list(tasks: list[Task]) -> None:
    for t in tasks:
        runs = f"{len(t.runs)} runs" if len(t.runs) > 1 else ""
        print(f"{t.id:<18} {t.difficulty:<7} {t.steps:>5} steps × dt {t.dt:<6g} {runs:<7} {t.title}")


def read_key(command: str) -> str:
    """Run ``--key-command`` (no shell) and return what it prints, never showing it."""
    try:
        proc = subprocess.run(shlex.split(command), capture_output=True, text=True, timeout=60)
    except (OSError, subprocess.SubprocessError, ValueError) as e:
        raise ProviderError(f"--key-command failed: {type(e).__name__}") from None
    if proc.returncode != 0 or not proc.stdout.strip():
        raise ProviderError(f"--key-command exited {proc.returncode} without printing a key")
    return proc.stdout.strip()


def main(argv: list[str] | None = None) -> int:
    args = build_parser().parse_args(argv)
    try:
        tasks = select_tasks(args.tasks)
    except ValueError as e:
        print(f"chaox-eval: {e}", file=sys.stderr)
        return 2
    if args.list_tasks:
        _list(tasks)
        return 0
    if args.repeats < 1 or args.retries < 0 or args.jobs < 1 or args.max_quota_errors < 0:
        print(
            "chaox-eval: --repeats and --jobs must be at least 1, --retries and --max-quota-errors at least 0",
            file=sys.stderr,
        )
        return 2

    sandbox = Sandbox(isolation="none" if args.no_os_sandbox else None)
    try:
        return _main(args, tasks, sandbox)
    finally:
        sandbox.close()


def _main(args: argparse.Namespace, tasks: list[Task], sandbox: Sandbox) -> int:
    arm_names = [args.show_prompt] if args.show_prompt else _arm_names(args.arms)
    real = args.provider != "stub" and not (args.show_prompt or args.references)
    if real and sandbox.isolation == "none" and not args.allow_unisolated:
        print(
            "chaox-eval: no OS isolation for generated code here (sandbox-exec on macOS, unprivileged user "
            "namespaces on Linux), so a model's code could read other processes' environments and reach the "
            "network. Run in a throwaway VM or container and pass --allow-unisolated.",
            file=sys.stderr,
        )
        return 2
    arms: dict[str, Arm] = {}
    for name in arm_names:
        arm = make_arm(name, args, sandbox)
        try:
            arm.prepare()
        except ArmUnavailable as e:
            print(f"chaox-eval: the {name} arm can't run: {e}", file=sys.stderr)
            return 2
        arms[name] = arm

    if args.show_prompt:
        print(arms[args.show_prompt].system_prompt())
        return 0
    if args.references:
        return _references(tasks, arms, tuple(range(1, max(1, args.seeds) + 1)), args.jobs)

    settings = GenerationSettings(temperature=args.temperature, max_tokens=args.max_tokens, effort=args.effort)
    try:
        key = read_key(args.key_command) if args.key_command else None
        provider = make_provider(
            args.provider,
            args.model or default_model(args.provider),
            settings,
            stub_script=args.stub_script,
            api_key=key,
        )
    except (ProviderError, OSError, ValueError) as e:
        print(f"chaox-eval: {e}", file=sys.stderr)
        return 2
    from .runner import run_eval

    print(
        f"chaox-eval: {len(tasks)} task(s) × {len(arms)} arm(s) × {args.repeats} repeat(s) with "
        f"{provider.name} {provider.model}; sandbox: {sandbox.describe()}"
    )
    if provider.temperature_note:
        print(f"chaox-eval: temperature {provider.temperature_note}")
    out = run_eval(
        tasks=tasks,
        arms=arms,
        provider=provider,
        repeats=args.repeats,
        retries=args.retries,
        jobs=args.jobs,
        out_base=args.out,
        sandbox=sandbox,
        slow_after=args.slow_after,
        keep_workdirs=args.keep_workdirs,
        max_quota_errors=args.max_quota_errors,
    )
    print(f"chaox-eval: report {out / 'report.md'}")
    config = json.loads((out / "config.json").read_text(encoding="utf-8"))
    if config.get("interrupted"):
        return 130  # stopped with Ctrl-C, as a shell reports SIGINT
    stopped = config.get("stopped")
    if stopped:
        print(
            f"chaox-eval: stopped after {stopped['quota_errors']} quota errors in a row: the provider's quota or "
            f"credit is used up ({stopped['trials_not_run']} trial(s) not run). Add quota or credit, or wait for a "
            f"daily quota to reset, then run again. The last error: {stopped['message']}",
            file=sys.stderr,
        )
        return 3
    return 0


def _references(tasks: list[Task], arms: dict[str, Arm], seeds: tuple[int, ...], jobs: int) -> int:
    from .references import verify_all

    failures = 0
    for arm in arms.values():
        for r in verify_all(tasks, arm, seeds=seeds, jobs=jobs):
            ok = r.as_expected
            failures += not ok
            verdict = "ok  " if ok else "FAIL"
            outcome = ("passes" if r.passed else "fails") if r.runs else "doesn't run"
            print(f"{verdict} {r.arm:<3} {r.task:<18} {r.kind:<22} seed {r.seed:<2} {outcome}: {r.detail}")
    if failures:
        print(f"chaox-eval: {failures} reference result(s) not as expected", file=sys.stderr)
    return 1 if failures else 0


if __name__ == "__main__":
    raise SystemExit(main())
