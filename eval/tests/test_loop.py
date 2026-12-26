"""The repair loop's logic, with a fake arm and a scripted provider (no subprocesses)."""

from __future__ import annotations

from pathlib import Path
from typing import Any

from chaox_eval.arms.base import Arm, RunResult, StaticResult
from chaox_eval.checks import Check
from chaox_eval.extract import fence
from chaox_eval.loop import TrialFiles, run_trial
from chaox_eval.outputs import RunOutputs, series_from_rows
from chaox_eval.providers import Completion, GenerationSettings, Message, Provider, ProviderError, RequestContext
from chaox_eval.recording import MetricRow
from chaox_eval.report import paired, render, score, summarize, wilson
from chaox_eval.sandbox import Sandbox
from chaox_eval.tasks import RunSpec, Task


def check(c: Check) -> None:
    c.at_least(c.metric("x"), 0.0)


TASK = Task("demo", "Demo", "easy", "Make x.", 10, 1.0, ("x",), check)
TWO_RUNS = Task(
    "demo2", "Demo 2", "easy", "Make x.", 10, 1.0, ("x",), check, runs=(RunSpec("default"), RunSpec("other", {"k": 1}))
)


class FakeArm(Arm):
    """Code containing VALID passes the static check; CRASH fails the run; NEG emits negative values."""

    name = "fake"

    def __init__(self, *, runtime_feedback: bool = True, no_code_feedback: bool = True):
        super().__init__(Sandbox(isolation="none"), 10)
        self.feed_runtime = runtime_feedback
        self.feed_no_code = no_code_feedback
        self.checked: list[str] = []

    def prepare(self) -> None:
        pass

    def system_prompt(self) -> str:
        return "SYSTEM"

    def static_check(self, code: str, workdir: Path) -> StaticResult:
        self.checked.append(code)
        return StaticResult(True) if "VALID" in code else StaticResult(False, f"bad code: {code}")

    def run(self, code: str, task: Task, spec: RunSpec, workdir: Path) -> RunResult:
        if "LEAK" in code:
            return RunResult(spec.name, False, "failed", 0.1, 3, "KeyError: sk-secret-123 at step 3")
        if "TIMEOUT" in code:
            return RunResult(spec.name, False, "timeout", 120.0, None, "didn't finish", sim_seconds=120.0)
        if "CRASH" in code or (spec.name == "other" and "OTHERFAIL" in code):
            return RunResult(spec.name, False, "failed", 0.1, 3, "ZeroDivisionError at step 3")
        sign = -1.0 if "NEG" in code else 1.0
        rows = [MetricRow(i, float(i), "x", sign * i) for i in range(11)]
        ignored = list(spec.params) if "UNDECLARED" in code else []
        return RunResult(
            spec.name,
            True,
            "completed",
            0.1,
            10,
            outputs=RunOutputs(10, 1.0, series_from_rows(rows)),
            sim_seconds=90.0 if "SLOW" in code else 2.0,
            ignored_params=ignored,
        )

    def static_feedback(self, error: str) -> str:
        return f"FIX: {error}"

    def runtime_feedback(self, task: Task, result: RunResult) -> str | None:
        return f"RUNFIX: {result.error}" if self.feed_runtime else None

    def no_code_feedback(self) -> str | None:
        return "SEND CODE" if self.feed_no_code else None

    def describe(self) -> dict[str, Any]:
        return {}


class Scripted(Provider):
    name = "scripted"

    def __init__(self, replies: list[str | Exception]):
        super().__init__("scripted-1", GenerationSettings())
        self.replies = replies
        self.calls: list[list[Message]] = []

    def complete(self, system: str, messages: list[Message], *, context: RequestContext) -> Completion:
        self.calls.append(list(messages))
        reply = self.replies[min(context.attempt, len(self.replies)) - 1]
        if isinstance(reply, Exception):
            raise reply
        return Completion(reply, "scripted-1", 100, 10, "end_turn", 0.5)


def code(text: str) -> str:
    return f"Sure.\n{fence(text)}\n"


def trial(arm: FakeArm, replies: list, tmp_path: Path, task: Task = TASK, retries: int = 2, **kwargs: Any):
    provider = Scripted(replies)
    redact = kwargs.pop("redact", lambda text: text)
    result = run_trial(
        task,
        arm,
        provider,
        repeat=1,
        retries=retries,
        workdir=tmp_path / "work",
        files=TrialFiles(tmp_path / "files", redact),
        redact=redact,
        **kwargs,
    )
    return result, provider


def test_first_attempt_success(tmp_path: Path) -> None:
    result, provider = trial(FakeArm(), [code("VALID")], tmp_path)
    assert result.runs and result.behaves and result.runs_first and result.behaves_first
    assert len(result.attempts) == 1 and result.final.stage == "check"
    assert (result.input_tokens, result.output_tokens) == (100, 10)
    assert provider.calls == [[Message("user", "Make x.")]]
    assert (tmp_path / "files" / "a1.py").read_text() == "VALID\n"
    assert (tmp_path / "files" / "a1-default.metrics.csv").exists()
    assert "behaviour check passed" in (tmp_path / "files" / "transcript.md").read_text()


def test_static_error_is_fed_back_with_the_code(tmp_path: Path) -> None:
    result, provider = trial(FakeArm(), [code("oops"), code("VALID")], tmp_path)
    assert result.behaves and not result.runs_first and len(result.attempts) == 2
    first = result.attempts[0]
    assert (
        first.stage == "static" and first.static_error == "bad code: oops" and first.feedback == "FIX: bad code: oops"
    )
    assert provider.calls[1] == [
        Message("user", "Make x."),
        Message("assistant", fence("oops")),
        Message("user", "FIX: bad code: oops"),
    ]


def test_first_code_block_that_passes_wins(tmp_path: Path) -> None:
    arm = FakeArm()
    result, _ = trial(arm, [f"{fence('snippet')}\nand the file:\n{fence('VALID full')}"], tmp_path)
    assert result.behaves and arm.checked == ["snippet", "VALID full"]
    assert result.final.code_blocks == 2


def test_when_no_block_passes_the_last_error_is_fed_back(tmp_path: Path) -> None:
    result, provider = trial(FakeArm(), [f"{fence('a')}{fence('b')}", code("VALID")], tmp_path)
    assert result.attempts[0].feedback == "FIX: bad code: b"
    assert provider.calls[1][1] == Message("assistant", fence("b"))


def test_runtime_errors_are_fed_back_when_the_arm_does(tmp_path: Path) -> None:
    result, provider = trial(FakeArm(), [code("VALID CRASH"), code("VALID")], tmp_path)
    assert result.behaves and result.attempts[0].stage == "run"
    assert result.attempts[0].runs == [
        {
            "run": "default",
            "ok": False,
            "status": "failed",
            "seconds": 0.1,
            "sim_seconds": None,
            "steps_completed": 3,
            "steps_per_second": None,
            "ignored_params": [],
            "error": "ZeroDivisionError at step 3",
        }
    ]
    assert provider.calls[1][-1] == Message("user", "RUNFIX: ZeroDivisionError at step 3")


def test_an_arm_that_ignores_runs_stops_after_a_failed_run(tmp_path: Path) -> None:
    result, provider = trial(FakeArm(runtime_feedback=False), [code("VALID CRASH"), code("VALID")], tmp_path)
    assert not result.runs and len(result.attempts) == 1 and len(provider.calls) == 1
    assert result.final.feedback is None
    assert result.reason() == "run default failed: ZeroDivisionError at step 3"


def test_reply_without_code(tmp_path: Path) -> None:
    result, provider = trial(FakeArm(), ["I can't.", code("VALID")], tmp_path)
    assert result.behaves and result.attempts[0].stage == "no_code"
    assert provider.calls[1][-2:] == [Message("assistant", "I can't."), Message("user", "SEND CODE")]
    # Today's builder sends the same conversation again instead.
    result, provider = trial(FakeArm(no_code_feedback=False), ["I can't.", code("VALID")], tmp_path / "b")
    assert result.behaves and result.attempts[0].resent
    assert provider.calls[0] == provider.calls[1]


def test_retries_run_out(tmp_path: Path) -> None:
    result, _ = trial(FakeArm(), [code("a"), code("b"), code("c"), code("VALID")], tmp_path, retries=2)
    assert len(result.attempts) == 3 and not result.runs
    assert result.final.feedback is None  # nothing is sent after the last attempt
    assert result.reason() == "static check: bad code: c"
    result, _ = trial(FakeArm(), [code("a")], tmp_path / "zero", retries=0)
    assert len(result.attempts) == 1


def test_behaviour_failures_are_scored_not_fed_back(tmp_path: Path) -> None:
    result, provider = trial(FakeArm(), [code("VALID NEG"), code("VALID")], tmp_path)
    assert result.runs and not result.behaves and len(provider.calls) == 1
    assert "fell to -10" in result.reason()


def test_every_run_of_a_task_must_succeed(tmp_path: Path) -> None:
    result, _ = trial(FakeArm(), [code("VALID OTHERFAIL"), code("VALID")], tmp_path, task=TWO_RUNS)
    first = result.attempts[0]
    assert first.stage == "run" and [r["run"] for r in first.runs] == ["default", "other"]
    assert result.behaves and len(result.attempts) == 2


def test_a_provider_error_in_a_repair_keeps_the_first_attempt(tmp_path: Path) -> None:
    result, _ = trial(FakeArm(), [code("oops"), ProviderError("Gemini API answered 503")], tmp_path)
    assert result.infra_error and len(result.attempts) == 2
    assert result.first_scored and not result.final_scored and not result.behaves_first
    assert result.reason() == "provider error: Gemini API answered 503"
    ok, _ = trial(FakeArm(), [code("VALID")], tmp_path / "ok")
    lost, _ = trial(FakeArm(), [ProviderError("down")], tmp_path / "lost")
    assert not lost.first_scored
    s = score([result, ok, lost])
    assert (s["trials"], s["scored"], s["behaves"], s["infra_errors"]) == (3, 1, 1, 2)
    assert (s["scored_first"], s["behaves_first"]) == (2, 1)  # the cut-short trial still counts at @1


def test_stopping_the_eval_ends_trials_without_scoring_them(tmp_path: Path) -> None:
    calls = []

    def stop() -> bool:
        calls.append(1)
        return len(calls) > 1  # stop after the first model call

    result, provider = trial(FakeArm(), [code("oops"), code("VALID")], tmp_path, should_stop=stop)
    assert len(provider.calls) == 1 and result.final.stage == "interrupted" and not result.final_scored


def test_runs_over_the_time_budget_are_too_slow(tmp_path: Path) -> None:
    slow, _ = trial(FakeArm(), [code("VALID SLOW")], tmp_path, slow_after=60.0)
    assert slow.behaves and slow.too_slow and not slow.behaves_in_budget
    assert slow.run_seconds == 90.0 and slow.steps_per_second == round(10 / 90.0, 1)
    fast, _ = trial(FakeArm(), [code("VALID")], tmp_path / "fast", slow_after=60.0)
    assert fast.behaves_in_budget and not fast.too_slow
    timed_out, _ = trial(FakeArm(runtime_feedback=False), [code("VALID TIMEOUT")], tmp_path / "t")
    assert timed_out.too_slow and not timed_out.runs
    assert timed_out.reason().startswith("too slow: run default timeout")


def test_an_undeclared_parameter_runs_but_fails_its_check(tmp_path: Path) -> None:
    result, _ = trial(FakeArm(), [code("VALID UNDECLARED")], tmp_path, task=TWO_RUNS)
    assert result.runs and not result.behaves
    assert result.reason().startswith("behaviour: the code doesn't declare the parameter(s) k")


def test_everything_stored_or_fed_back_is_redacted(tmp_path: Path) -> None:
    def redact(text: str) -> str:
        return text.replace("sk-secret-123", "[redacted]")

    result, provider = trial(FakeArm(), [code("VALID LEAK"), code("VALID")], tmp_path, redact=redact)
    assert "sk-secret-123" not in str(provider.calls[1])
    assert "sk-secret-123" not in str(result.attempts[0].runs) and "[redacted]" in str(result.attempts[0].runs)
    for path in (tmp_path / "files").iterdir():
        assert "sk-secret-123" not in path.read_text()


def test_report_lists_scores_and_failures(tmp_path: Path) -> None:
    good, _ = trial(FakeArm(), [code("VALID")], tmp_path / "g")
    bad, _ = trial(FakeArm(), [code("VALID NEG")], tmp_path / "b")
    bad.repeat = 2
    trials = [good, bad]
    summary = summarize(trials, ["fake"])
    assert summary["arms"]["fake"]["runs"] == 2 and summary["arms"]["fake"]["behaves"] == 1
    config = {
        "slow_after": 60,
        "provider": {"provider": "scripted", "model": "scripted-1"},
        "started_at": "now",
        "tasks": ["demo"],
        "repeats": 2,
        "retries": 2,
    }
    text = render(config, trials, summary)
    assert "| Behaves | 1/2 (50%, 9–91) |" in text
    assert "| demo | fake | 2 | 1 |" in text and "trials/demo/fake-r2/transcript.md" in text


def test_wilson_intervals() -> None:
    assert wilson(0, 0) == (0.0, 1.0)
    lo, hi = wilson(1, 2)
    assert round(lo, 3) == 0.095 and round(hi, 3) == 0.905
    lo, hi = wilson(20, 20)
    assert round(lo, 3) == 0.839 and hi == 1.0
    lo, hi = wilson(0, 10)
    assert lo == 0.0 and round(hi, 3) == 0.278


def test_paired_comparison_by_task(tmp_path: Path) -> None:
    def make(task: str, arm: str, behaves: bool, n: int) -> list:
        out = []
        for r in range(n):
            t, _ = trial(FakeArm(), [code("VALID" if behaves else "VALID NEG")], tmp_path / f"{task}{arm}{r}")
            t.task, t.arm, t.repeat = task, arm, r
            out.append(t)
        return out

    trials = make("a", "old", False, 2) + make("a", "new", True, 2) + make("b", "old", True, 2)
    trials += make("b", "new", True, 2) + make("c", "old", False, 1) + make("c", "new", True, 1)
    result = paired(trials, "old", "new", "behaves")
    assert result["by_task"] == {"a": 1.0, "b": 0.0, "c": 1.0}
    assert round(result["mean"], 3) == 0.667 and result["sign"] == {"better": 2, "worse": 0, "ties": 1, "p": 0.5}
    assert result["ci95"][0] < result["mean"] < result["ci95"][1]
    text = render(
        {
            "slow_after": 60,
            "provider": {"provider": "s", "model": "m"},
            "started_at": "now",
            "tasks": ["a", "b", "c"],
            "repeats": 2,
            "retries": 2,
        },
        trials,
        summarize(trials, ["old", "new"]),
    )
    assert "## Paired by task (new − old)" in text and "| Behaves | 3 | +67 pp |" in text
    assert "the number to quote" in text and "treat every trial as independent" in text
