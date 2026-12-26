"""One trial: ask the model for a task, check and run what it wrote, and feed errors back (the repair loop).

Each attempt is one model call. Its reply's code blocks are tried in order and the first that passes the
arm's static check is run (the first block that passes wins; if none does, the last one's error is fed
back). A trial ends when the code runs (then the behaviour check scores it), when
the arm has nothing to feed back, or after ``retries`` repairs. Behaviour checks are never fed back: they
are the hidden test.

Everything a trial stores or sends back to the model goes through ``redact`` first, so a key that reached
sandboxed code can't come back out through its output.
"""

from __future__ import annotations

import hashlib
import time
from collections.abc import Callable
from dataclasses import asdict, dataclass, field
from pathlib import Path
from typing import Any

from .arms.base import Arm, RunResult, StaticResult
from .checks import CheckResult, run_check
from .extract import code_blocks, fence
from .providers import Message, Provider, ProviderError, QuotaExhausted, RequestContext
from .tasks import Task

# Stages that say nothing about the model: the trial stops there and that attempt isn't scored.
INFRA_STAGES = ("provider_error", "harness_error", "interrupted")


def _keep(text: str) -> str:
    return text


def scrub(value: Any, redact: Callable[[str], str]) -> Any:
    """``value`` with ``redact`` applied to every string in it."""
    if isinstance(value, str):
        return redact(value)
    if isinstance(value, dict):
        return {k: scrub(v, redact) for k, v in value.items()}
    if isinstance(value, list | tuple):
        return [scrub(v, redact) for v in value]
    return value


@dataclass
class AttemptRecord:
    attempt: int
    stage: str = ""  # provider_error | harness_error | interrupted | no_code | static | run | check
    model: str | None = None
    input_tokens: int | None = None
    output_tokens: int | None = None
    stop_reason: str | None = None
    temperature: float | None = None
    model_seconds: float = 0.0
    usage: dict[str, Any] = field(default_factory=dict)
    code_sha256: str | None = None
    code_blocks: int = 0
    static_error: str | None = None
    static_seconds: float = 0.0
    runs: list[dict[str, Any]] = field(default_factory=list)
    check: dict[str, Any] | None = None
    tool_error: bool = False
    provider_error: str | None = None  # also the traceback of a harness error
    quota_exhausted: bool = False  # the provider error said the quota or credit is used up
    feedback: str | None = None  # the user message sent after this attempt (None: none was sent)
    resent: bool = False  # the next attempt resent this conversation unchanged (no code, no arm feedback)
    too_slow: bool = False  # a run timed out, or took longer than the time budget

    @property
    def scored(self) -> bool:
        return self.stage not in INFRA_STAGES

    @property
    def runs_ok(self) -> bool:
        return self.stage == "check"

    @property
    def behaves(self) -> bool:
        return self.stage == "check" and bool(self.check and self.check.get("passed"))


@dataclass
class TrialResult:
    task: str
    difficulty: str
    arm: str
    repeat: int
    attempts: list[AttemptRecord]
    seconds: float
    slow_after: float = 60.0

    @property
    def final(self) -> AttemptRecord:
        return self.attempts[-1]

    @property
    def runs(self) -> bool:
        return self.final.runs_ok

    @property
    def behaves(self) -> bool:
        return self.final.behaves

    @property
    def runs_first(self) -> bool:
        return self.attempts[0].runs_ok

    @property
    def behaves_first(self) -> bool:
        return self.attempts[0].behaves

    @property
    def infra_error(self) -> bool:
        """The provider or the harness failed (or the eval was stopped) before the trial ended."""
        return not self.final.scored

    @property
    def first_scored(self) -> bool:
        """Whether the first attempt counts: it got a reply, even if a later repair hit a provider error."""
        return self.attempts[0].scored

    @property
    def final_scored(self) -> bool:
        return self.final.scored

    @property
    def too_slow(self) -> bool:
        return self.final.too_slow

    @property
    def behaves_in_budget(self) -> bool:
        return self.behaves and not self.too_slow

    @property
    def run_seconds(self) -> float | None:
        times = [r["sim_seconds"] for r in self.final.runs if r.get("sim_seconds") is not None]
        return round(sum(times), 3) if times else None

    @property
    def steps_per_second(self) -> float | None:
        rates = [r["steps_per_second"] for r in self.final.runs if r.get("steps_per_second")]
        return min(rates) if rates else None

    @property
    def tool_error(self) -> bool:
        return any(a.tool_error for a in self.attempts)

    @property
    def input_tokens(self) -> int:
        return sum(a.input_tokens or 0 for a in self.attempts)

    @property
    def output_tokens(self) -> int:
        return sum(a.output_tokens or 0 for a in self.attempts)

    @property
    def model_seconds(self) -> float:
        return round(sum(a.model_seconds for a in self.attempts), 3)

    def reason(self) -> str:
        """Why the trial didn't behave, in one line (empty if it did)."""
        a = self.final
        if a.behaves:
            return ""
        if a.quota_exhausted:
            return "provider quota exhausted: " + _first_line(" ".join((a.provider_error or "").split()))
        if a.stage in INFRA_STAGES:
            return f"{a.stage.replace('_', ' ')}: {_first_line(a.provider_error)}"
        if a.stage == "no_code":
            return "no code block in the reply" + (f" (stop reason {a.stop_reason})" if a.stop_reason else "")
        if a.stage == "static":
            return f"static check: {_first_line(a.static_error)}"
        if a.stage == "run":
            failed = next((r for r in a.runs if not r["ok"]), {})
            slow = "too slow: " if failed.get("status") in ("timeout", "time_limit") else ""
            return f"{slow}run {failed.get('run', '')} {failed.get('status', '')}: {_first_line(failed.get('error'))}"
        check = a.check or {}
        if check.get("error"):
            return "behaviour check crashed (a harness bug)"
        return "behaviour: " + "; ".join(check.get("failures") or [])

    def summary(self) -> dict[str, Any]:
        return {
            "task": self.task,
            "difficulty": self.difficulty,
            "arm": self.arm,
            "repeat": self.repeat,
            "runs": self.runs,
            "behaves": self.behaves,
            "runs_first": self.runs_first,
            "behaves_first": self.behaves_first,
            "too_slow": self.too_slow,
            "behaves_in_budget": self.behaves_in_budget,
            "first_scored": self.first_scored,
            "final_scored": self.final_scored,
            "attempts": len(self.attempts),
            "final_stage": self.final.stage,
            "infra_error": self.infra_error,
            "tool_error": self.tool_error,
            "input_tokens": self.input_tokens,
            "output_tokens": self.output_tokens,
            "model_seconds": self.model_seconds,
            "run_seconds": self.run_seconds,
            "steps_per_second": self.steps_per_second,
            "seconds": self.seconds,
            "reason": self.reason(),
        }


def _first_line(text: str | None, limit: int = 240) -> str:
    line = (text or "").strip().splitlines()[0] if (text or "").strip() else ""
    return line if len(line) <= limit else line[: limit - 3] + "..."


class TrialFiles:
    """Where a trial keeps what a person reviewing it needs: replies, code, metrics and the transcript."""

    def __init__(self, directory: Path | None, redact: Callable[[str], str] = _keep):
        self.directory = directory
        self.redact = redact
        self.transcript: list[str] = []
        if directory is not None:
            directory.mkdir(parents=True, exist_ok=True)

    def note(self, heading: str, text: str, *, verbatim: bool = False) -> None:
        """Add a section; ``verbatim`` fences text that has its own Markdown (prompts, replies, messages)."""
        text = self.redact(text).rstrip()
        body = f"~~~~~~text\n{text}\n~~~~~~" if verbatim else text
        self.transcript.append(f"## {self.redact(heading)}\n\n{body}\n")

    def write(self, name: str, text: str) -> None:
        if self.directory is not None:
            (self.directory / name).write_text(self.redact(text), encoding="utf-8")

    def metrics(self, attempt: int, results: list[RunResult]) -> None:
        if self.directory is None:
            return
        for result in results:
            if result.outputs is not None:
                path = self.directory / f"a{attempt}-{result.run}.metrics.csv"
                result.outputs.write_metrics_csv(path)
                path.write_text(self.redact(path.read_text(encoding="utf-8")), encoding="utf-8")

    def close(self) -> None:
        self.write("transcript.md", "\n".join(self.transcript))


def _try_blocks(arm: Arm, blocks: list[str], directory: Path) -> tuple[str, StaticResult, float]:
    seconds = 0.0
    result = StaticResult(False, "no code")
    for i, code in enumerate(blocks):
        result = arm.static_check(code, directory / f"check{i}")
        seconds += result.seconds
        if result.ok:
            return code, result, seconds
    return blocks[-1], result, seconds


def _undeclared(results: list[RunResult]) -> list[str]:
    names: list[str] = []
    for r in results:
        names += [n for n in r.ignored_params if n not in names]
    return names


def run_trial(
    task: Task,
    arm: Arm,
    provider: Provider,
    *,
    repeat: int,
    retries: int,
    workdir: Path,
    files: TrialFiles | None = None,
    slow_after: float = 60.0,
    should_stop: Callable[[], bool] = lambda: False,
    redact: Callable[[str], str] = _keep,
    on_call: Callable[[ProviderError | None], None] = lambda _: None,
) -> TrialResult:
    """One trial; ``on_call`` hears how each model call ended: None for a reply, else the provider's error."""
    files = files or TrialFiles(None, redact)
    start = time.monotonic()
    system = arm.system_prompt()
    messages = [Message("user", task.prompt)]
    files.note("Prompt", task.prompt, verbatim=True)
    attempts: list[AttemptRecord] = []
    for k in range(1, retries + 2):
        record = AttemptRecord(k)
        attempts.append(record)
        if should_stop():
            record.stage, record.provider_error = "interrupted", "the eval was stopped"
            break
        try:
            completion = provider.complete(system, messages, context=RequestContext(task.id, arm.name, repeat, k))
        except ProviderError as e:
            record.stage, record.provider_error = "provider_error", redact(str(e))
            record.quota_exhausted = isinstance(e, QuotaExhausted)
            files.note(f"Attempt {k}: provider error", str(e))
            on_call(e)
            break
        on_call(None)
        record.model, record.stop_reason, record.temperature = (
            completion.model,
            completion.stop_reason,
            completion.temperature,
        )
        record.input_tokens, record.output_tokens = completion.input_tokens, completion.output_tokens
        record.model_seconds, record.usage = completion.seconds, completion.usage
        files.note(
            f"Attempt {k}: reply ({completion.model}, stop {completion.stop_reason})", completion.text, verbatim=True
        )

        blocks = code_blocks(completion.text)
        record.code_blocks = len(blocks)
        finished = False
        if not blocks:
            record.stage = "no_code"
            feedback = arm.no_code_feedback()
            if feedback is None:
                record.resent = True
                continue
            next_messages = [*messages, Message("assistant", completion.text), Message("user", feedback)]
        else:
            code, static, record.static_seconds = _try_blocks(arm, blocks, workdir / f"a{k}")
            record.code_sha256 = hashlib.sha256(code.encode()).hexdigest()
            files.write(f"a{k}.py", code + "\n")
            if not static.ok and should_stop():
                record.stage, record.provider_error = "interrupted", "the eval was stopped"
                break
            if not static.ok:
                record.stage, record.static_error = "static", redact(static.error or "")
                record.tool_error = bool(static.details.get("tool_error"))
                feedback = arm.static_feedback(record.static_error)
            else:
                results: list[RunResult] = []
                for spec in task.runs:
                    if should_stop():
                        break
                    results.append(arm.run(code, task, spec, workdir / f"a{k}" / f"run-{spec.name}"))
                    if not results[-1].ok:
                        break
                for r in results:
                    r.error = redact(r.error) if r.error else r.error
                record.runs = [r.to_json() for r in results]
                record.too_slow = any(
                    r.timed_out or (r.sim_seconds is not None and r.sim_seconds > slow_after) for r in results
                )
                if should_stop() and (len(results) < len(task.runs) or not all(r.ok for r in results)):
                    record.stage, record.provider_error = "interrupted", "the eval was stopped"
                    break
                if all(r.ok for r in results):
                    record.stage = "check"
                    outputs = {r.run: r.outputs for r in results if r.outputs is not None}
                    check: CheckResult = run_check(task.check, outputs)
                    missing = _undeclared(results)
                    if missing:
                        # Scored the same in both arms: the runs went ahead on the code's own values.
                        check.failures.insert(
                            0,
                            f"the code doesn't declare the parameter(s) {', '.join(missing)}, "
                            "so the runs that set them used the code's own values",
                        )
                        check.passed = False
                    record.check = scrub(check.to_json(), redact)
                    files.metrics(k, results)
                    files.note(
                        f"Attempt {k}: behaviour check {'passed' if check.passed else 'failed'}",
                        "\n".join(f"- {f}" for f in check.failures) or "All expectations held.",
                    )
                    finished = True
                    feedback = None
                else:
                    record.stage = "run"
                    record.tool_error = results[-1].status == "error"
                    feedback = arm.runtime_feedback(task, results[-1])
                    files.note(f"Attempt {k}: run failed", results[-1].error or results[-1].status, verbatim=True)
                    finished = feedback is None
            feedback = redact(feedback) if feedback else feedback
            next_messages = [*messages, Message("assistant", fence(code)), Message("user", feedback or "")]
        if finished or k == retries + 1:
            break
        record.feedback = feedback
        files.note(f"Attempt {k}: feedback", feedback or "", verbatim=True)
        messages = next_messages
    files.close()
    elapsed = round(time.monotonic() - start, 3)
    return TrialResult(task.id, task.difficulty, arm.name, repeat, attempts, elapsed, slow_after)


def attempt_json(trial: TrialResult, record: AttemptRecord, redact: Callable[[str], str] = _keep) -> dict[str, Any]:
    out = {"task": trial.task, "arm": trial.arm, "repeat": trial.repeat, **asdict(record)}
    out["runs_ok"] = record.runs_ok
    out["behaves"] = record.behaves
    return scrub(out, redact)
