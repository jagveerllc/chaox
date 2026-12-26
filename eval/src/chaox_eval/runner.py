"""Runs tasks × arms × repeats in parallel and writes ``results/<timestamp>-<provider>-<model>/``.

Results:

- ``config.json``: settings, provider (model, temperature, max tokens; never keys), arms (tool versions, prompt
  hashes), sandbox
- ``prompts/<arm>.txt``: the exact system prompts
- ``attempts.jsonl``: one line per model call; ``trials.jsonl``: one line per trial
- ``trials/<task>/<arm>-r<repeat>/``: transcript, the code of each attempt, the metrics of runs that passed
- ``summary.json`` and ``report.md``

A run stops early on Ctrl-C (``interrupted``), or when the provider says the quota or credit is used up
``max_quota_errors`` times in a row (``stopped``): then no new model call starts, trials in progress end at their next
call, and trials that haven't started are skipped.
"""

from __future__ import annotations

import json
import os
import re
import shutil
import tempfile
import threading
import traceback
from collections.abc import Callable
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

from . import __version__
from .arms.base import Arm
from .loop import AttemptRecord, TrialFiles, TrialResult, attempt_json, run_trial, scrub
from .providers import MAX_QUOTA_ERRORS, Provider, ProviderError, QuotaExhausted
from .report import render, summarize
from .sandbox import Sandbox
from .tasks import Task


class QuotaWatch:
    """Counts the provider's quota errors in a row, over all trials (a reply resets the count; other provider errors,
    such as rate limits that outlasted their retries, leave it), and sets ``stop`` at ``limit`` (0: never)."""

    def __init__(self, limit: int, stop: threading.Event):
        self.limit = limit
        self.stop = stop
        self.in_a_row = 0
        self.last: str | None = None  # the last quota error's message (redacted by the provider)
        self.tripped = False
        self._lock = threading.Lock()

    def __call__(self, error: ProviderError | None) -> None:
        with self._lock:
            if self.tripped:
                return  # what stopped the eval stays as it was
            if error is None:
                self.in_a_row = 0
            elif isinstance(error, QuotaExhausted):
                self.in_a_row += 1
                self.last = str(error)
                if self.limit and self.in_a_row >= self.limit and not self.tripped:
                    self.tripped = True
                    self.stop.set()


def _one_line(text: str | None, limit: int = 400) -> str:
    """text on one line (an error's JSON body included), cut to limit."""
    line = " ".join((text or "").split())
    return line if len(line) <= limit else line[: limit - 3] + "..."


def _slug(text: str) -> str:
    return re.sub(r"[^A-Za-z0-9.]+", "-", text).strip("-") or "model"


def results_directory(base: Path, provider: Provider) -> Path:
    stamp = datetime.now(UTC).strftime("%Y%m%d-%H%M%S")
    path = base / f"{stamp}-{provider.name}-{_slug(provider.model)}"
    n = 1
    while path.exists():
        n += 1
        path = base / f"{stamp}-{provider.name}-{_slug(provider.model)}-{n}"
    path.mkdir(parents=True)
    return path


def _write_report(
    out: Path, config: dict[str, Any], trials: list[TrialResult], tasks: list[Task], arms: dict[str, Arm]
) -> None:
    order = {t.id: i for i, t in enumerate(tasks)}
    arm_order = {name: i for i, name in enumerate(arms)}
    ordered = sorted(trials, key=lambda t: (order[t.task], arm_order[t.arm], t.repeat))
    summary = summarize(ordered, list(arms))
    (out / "config.json").write_text(json.dumps(config, indent=2, default=str), encoding="utf-8")
    (out / "summary.json").write_text(json.dumps(summary, indent=2), encoding="utf-8")
    (out / "report.md").write_text(render(config, ordered, summary), encoding="utf-8")


def run_eval(
    *,
    tasks: list[Task],
    arms: dict[str, Arm],
    provider: Provider,
    repeats: int,
    retries: int,
    jobs: int,
    out_base: Path,
    sandbox: Sandbox,
    slow_after: float = 60.0,
    keep_workdirs: bool = False,
    extra_config: dict[str, Any] | None = None,
    progress: Callable[[str], None] = print,
    max_quota_errors: int = MAX_QUOTA_ERRORS,
) -> Path:
    """Run every trial; on Ctrl-C, stop paying for more: no new model calls, running commands killed, a partial
    report written (and written again once the calls already in flight have returned). After ``max_quota_errors``
    quota errors in a row (0: never), stop too: no new model calls, trials not yet started skipped, and
    ``config["stopped"]`` says why."""
    out = results_directory(out_base, provider)
    redact = provider.redact
    (out / "prompts").mkdir()
    for name, arm in arms.items():
        (out / "prompts" / f"{name}.txt").write_text(arm.system_prompt(), encoding="utf-8")
    config: dict[str, Any] = {
        "harness": __version__,
        "started_at": datetime.now(UTC).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "provider": provider.describe(),
        "arms": {name: arm.describe() for name, arm in arms.items()},
        "tasks": [t.id for t in tasks],
        "repeats": repeats,
        "retries": retries,
        "jobs": jobs,
        "slow_after": slow_after,
        "max_quota_errors": max_quota_errors,
        "run_timeouts": {name: arm.run_timeout for name, arm in arms.items()},
        "sandbox": sandbox.describe(),
        **(extra_config or {}),
    }
    (out / "config.json").write_text(json.dumps(config, indent=2, default=str), encoding="utf-8")

    jobs_list = [(task, arm_name, r) for task in tasks for arm_name in arms for r in range(1, repeats + 1)]
    lock = threading.Lock()
    stop = threading.Event()
    quota = QuotaWatch(max_quota_errors, stop)
    trials: list[TrialResult] = []

    def one(task: Task, arm_name: str, repeat: int) -> TrialResult | None:
        if quota.tripped:
            return None  # stopped for the provider's quota before this trial started: it isn't run
        workdir = Path(tempfile.mkdtemp(prefix="chaox-eval-"))
        files = TrialFiles(out / "trials" / task.id / f"{arm_name}-r{repeat}", redact)
        try:
            return run_trial(
                task,
                arms[arm_name],
                provider,
                repeat=repeat,
                retries=retries,
                workdir=workdir,
                files=files,
                slow_after=slow_after,
                should_stop=stop.is_set,
                redact=redact,
                on_call=quota,
            )
        except Exception:
            record = AttemptRecord(1, stage="harness_error", provider_error=redact(traceback.format_exc(limit=8)))
            files.note("Harness error", record.provider_error or "")
            files.close()
            return TrialResult(task.id, task.difficulty, arm_name, repeat, [record], 0.0, slow_after)
        finally:
            if keep_workdirs:
                progress(f"  kept {workdir}")
            else:
                shutil.rmtree(workdir, ignore_errors=True)

    def record(trial: TrialResult) -> None:
        with lock:
            trials.append(trial)
            with (out / "attempts.jsonl").open("a", encoding="utf-8") as f:
                for attempt in trial.attempts:
                    f.write(json.dumps(attempt_json(trial, attempt, redact), default=str) + "\n")
            with (out / "trials.jsonl").open("a", encoding="utf-8") as f:
                f.write(json.dumps(scrub(trial.summary(), redact), default=str) + "\n")
            done = len(trials)
        if trial.final.stage == "interrupted":
            mark = "stopped"
        elif trial.final.quota_exhausted:
            mark = "provider quota exhausted"
        else:
            mark = "behaves" if trial.behaves else "runs" if trial.runs else "fails"
        if trial.too_slow:
            mark += ", too slow"
        progress(
            f"[{done}/{len(jobs_list)}] {trial.task} {trial.arm} r{trial.repeat}: {mark} "
            f"({len(trial.attempts)} attempt(s), {trial.seconds:.0f} s)"
        )

    announced = False

    def quota_stop() -> None:
        nonlocal announced
        if quota.tripped and not announced:
            announced = True
            progress(
                f"chaox-eval: stopping: {quota.in_a_row} quota errors in a row from {provider.name} (the quota or "
                f"credit is used up): {_one_line(quota.last)}. No new model calls start; trials that haven't "
                "started are skipped."
            )

    pool = ThreadPoolExecutor(max_workers=max(1, jobs))
    futures = [pool.submit(one, *job) for job in jobs_list]
    try:
        for future in as_completed(futures):
            trial = future.result()
            if trial is not None:
                record(trial)
            quota_stop()
    except KeyboardInterrupt:
        stop.set()
        sandbox.kill_all()
        pool.shutdown(wait=False, cancel_futures=True)
        config["interrupted"] = True
        _write_report(out, config, trials, tasks, arms)
        running = [f for f in futures if not f.done()]
        progress(
            f"chaox-eval: stopped; partial report in {out / 'report.md'}. Waiting for {len(running)} model "
            "call(s) already in flight (no new ones start); Ctrl-C again to quit now."
        )
        try:
            for future in as_completed(running):
                if not future.cancelled() and (trial := future.result()) is not None:
                    record(trial)
        except KeyboardInterrupt:
            os._exit(130)
    finally:
        pool.shutdown(wait=True, cancel_futures=True)
    config["provider"] = provider.describe()  # e.g. a temperature the API refused and the adapter dropped
    if quota.tripped:
        config["stopped"] = {
            "reason": "quota",
            "quota_errors": quota.in_a_row,
            "message": redact(_one_line(quota.last)),
            "trials_not_run": len(jobs_list) - len(trials),
        }
    config["finished_at"] = datetime.now(UTC).strftime("%Y-%m-%dT%H:%M:%SZ")
    _write_report(out, config, trials, tasks, arms)
    return out
