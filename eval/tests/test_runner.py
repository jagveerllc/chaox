"""The runner: results files, Ctrl-C (no new model calls, commands killed, a partial report), and stopping when the
provider's quota is used up."""

from __future__ import annotations

import json
import os
import signal
import threading
import time
from pathlib import Path
from typing import Any

from chaox_eval.arms.base import Arm, RunResult, StaticResult
from chaox_eval.checks import Check
from chaox_eval.extract import fence
from chaox_eval.outputs import RunOutputs, series_from_rows
from chaox_eval.providers import (
    Completion,
    GenerationSettings,
    Message,
    Provider,
    ProviderError,
    QuotaExhausted,
    RequestContext,
)
from chaox_eval.providers.openai import OpenAIProvider
from chaox_eval.recording import MetricRow
from chaox_eval.runner import run_eval
from chaox_eval.sandbox import Sandbox
from chaox_eval.tasks import Task


def _check(c: Check) -> None:
    c.at_least(c.metric("x"), 0.0)


TASKS = [Task(f"t{i}", f"T{i}", "easy", "Make x.", 10, 1.0, ("x",), _check) for i in range(4)]


class QuickArm(Arm):
    name = "fake"

    def __init__(self) -> None:
        super().__init__(Sandbox(isolation="none"), 10)

    def prepare(self) -> None:
        pass

    def system_prompt(self) -> str:
        return "SYSTEM"

    def static_check(self, code: str, workdir: Path) -> StaticResult:
        return StaticResult(True)

    def run(self, code: str, task: Task, spec: Any, workdir: Path) -> RunResult:
        rows = [MetricRow(i, float(i), "x", float(i)) for i in range(11)]
        return RunResult(
            spec.name, True, "completed", 0.1, 10, outputs=RunOutputs(10, 1.0, series_from_rows(rows)), sim_seconds=0.1
        )

    def static_feedback(self, error: str) -> str:
        return error

    def runtime_feedback(self, task: Task, result: RunResult) -> str | None:
        return None

    def no_code_feedback(self) -> str | None:
        return None

    def describe(self) -> dict[str, Any]:
        return {}


class Slow(Provider):
    name = "slow"

    def __init__(self, seconds: float):
        super().__init__("slow-1", GenerationSettings())
        self.seconds = seconds
        self.calls: list[float] = []

    def complete(self, system: str, messages: list[Message], *, context: RequestContext) -> Completion:
        self.calls.append(time.monotonic())
        time.sleep(self.seconds)
        return Completion(fence("x = 1"), "slow-1", 10, 10, "end_turn", self.seconds)


def test_results_files(tmp_path: Path) -> None:
    provider = Slow(0.0)
    arm = QuickArm()
    out = run_eval(
        tasks=TASKS[:2],
        arms={"fake": arm},
        provider=provider,
        repeats=2,
        retries=1,
        jobs=2,
        out_base=tmp_path,
        sandbox=arm.sandbox,
        slow_after=5,
        progress=lambda _: None,
    )
    config = json.loads((out / "config.json").read_text())
    assert config["slow_after"] == 5 and config["run_timeouts"] == {"fake": 10} and not config.get("interrupted")
    assert len((out / "trials.jsonl").read_text().splitlines()) == 4
    trial = json.loads((out / "trials.jsonl").read_text().splitlines()[0])
    assert trial["behaves"] and trial["steps_per_second"] == 100.0 and trial["run_seconds"] == 0.1
    assert "| Behaves | 4/4 (100%, 51–100) |" in (out / "report.md").read_text()


def test_ctrl_c_stops_new_calls_and_writes_a_partial_report(tmp_path: Path) -> None:
    provider = Slow(1.5)
    arm = QuickArm()
    lines: list[str] = []
    timer = threading.Timer(0.5, lambda: os.kill(os.getpid(), signal.SIGINT))
    timer.start()
    out = run_eval(
        tasks=TASKS,
        arms={"fake": arm},
        provider=provider,
        repeats=1,
        retries=1,
        jobs=1,
        out_base=tmp_path,
        sandbox=arm.sandbox,
        progress=lines.append,
    )
    timer.join()
    assert len(provider.calls) == 1, "no model call may start after Ctrl-C"
    config = json.loads((out / "config.json").read_text())
    assert config["interrupted"] is True
    assert "stopped early (partial results)" in (out / "report.md").read_text()
    rows = [json.loads(line) for line in (out / "trials.jsonl").read_text().splitlines()]
    assert len(rows) == 1 and rows[0]["final_stage"] == "interrupted" and not rows[0]["final_scored"]
    assert any("partial report" in line for line in lines)
    assert any(": stopped (" in line for line in lines)


def test_an_interrupted_eval_exits_130(tmp_path: Path, monkeypatch) -> None:
    from chaox_eval import cli, runner

    def interrupted(**_: Any) -> Path:
        out = tmp_path / "run"
        out.mkdir()
        (out / "config.json").write_text(json.dumps({"interrupted": True}))
        return out

    monkeypatch.setattr(runner, "run_eval", interrupted)
    assert cli.main(["--arms", "new", "--tasks", "bouncing_ball", "--out", str(tmp_path)]) == 130


QUOTA = "Gemini API answered 429: You exceeded your current quota ... requests per day limit exceeded"


class Scripted(Provider):
    """Answers each call in turn as its script says: "reply", "quota" (QuotaExhausted) or "rate" (a rate limit that
    outlasted its retries); after the script, ``then``."""

    name = "scripted"

    def __init__(self, script: list[str], then: str = "quota"):
        super().__init__("scripted-1", GenerationSettings())
        self.script = list(script)
        self.then = then
        self.calls = 0
        self._lock = threading.Lock()

    def complete(self, system: str, messages: list[Message], *, context: RequestContext) -> Completion:
        with self._lock:
            self.calls += 1
            outcome = self.script.pop(0) if self.script else self.then
        if outcome == "quota":
            raise QuotaExhausted(QUOTA)
        if outcome == "rate":
            raise ProviderError("Gemini API answered 429: requests per minute (gave up after 5 attempts)")
        return Completion(fence("x = 1"), "scripted-1", 10, 10, "end_turn", 0.0)


def many_tasks(n: int) -> list[Task]:
    return [Task(f"q{i}", f"Q{i}", "easy", "Make x.", 10, 1.0, ("x",), _check) for i in range(n)]


def evaluate(
    tmp_path: Path, provider: Provider, tasks: list[Task], jobs: int = 1, **kwargs: Any
) -> tuple[Path, list[str]]:
    arm = QuickArm()
    lines: list[str] = []
    out = run_eval(
        tasks=tasks,
        arms={"fake": arm},
        provider=provider,
        repeats=1,
        retries=1,
        jobs=jobs,
        out_base=tmp_path,
        sandbox=arm.sandbox,
        progress=lines.append,
        **kwargs,
    )
    return out, lines


def rows(out: Path) -> list[dict[str, Any]]:
    return [json.loads(line) for line in (out / "trials.jsonl").read_text().splitlines()]


def test_quota_errors_in_a_row_stop_the_eval(tmp_path: Path) -> None:
    provider = Scripted([])
    out, lines = evaluate(tmp_path, provider, many_tasks(8))

    assert provider.calls == 3, "no model call starts after the third quota error in a row"
    config = json.loads((out / "config.json").read_text())
    assert config["stopped"] == {"reason": "quota", "quota_errors": 3, "message": QUOTA, "trials_not_run": 5}
    assert "interrupted" not in config and config["max_quota_errors"] == 3
    trials = rows(out)
    assert len(trials) == 3 and all(t["final_stage"] == "provider_error" and not t["final_scored"] for t in trials)
    assert all(t["reason"].startswith("provider quota exhausted: Gemini API answered 429") for t in trials)
    attempts = [json.loads(line) for line in (out / "attempts.jsonl").read_text().splitlines()]
    assert [a["quota_exhausted"] for a in attempts] == [True, True, True]
    report = (out / "report.md").read_text()
    assert "**stopped: the provider's quota is used up (partial results)**" in report
    assert "After 3 quota errors in a row from the provider, no new model calls were made and 5 trial(s)" in report
    assert QUOTA in report
    assert any(line.startswith("chaox-eval: stopping: 3 quota errors in a row from scripted") for line in lines)
    assert sum(": provider quota exhausted (1 attempt(s)" in line for line in lines) == 3


def test_only_quota_errors_with_no_reply_between_count(tmp_path: Path) -> None:
    # A reply starts the count again; a rate limit that outlasted its retries neither counts nor resets it.
    provider = Scripted(["quota", "quota", "reply", "quota", "rate", "quota", "reply", "quota", "quota"], then="reply")
    out, _ = evaluate(tmp_path, provider, many_tasks(10))
    assert provider.calls == 10 and "stopped" not in json.loads((out / "config.json").read_text())
    assert sum(t["behaves"] for t in rows(out)) == 3

    stopping = Scripted(["quota", "rate", "quota", "quota"], then="reply")
    out, _ = evaluate(tmp_path, stopping, many_tasks(6))
    assert stopping.calls == 4
    assert json.loads((out / "config.json").read_text())["stopped"]["trials_not_run"] == 2


def test_parallel_trials_stop_too_and_the_limit_can_be_turned_off(tmp_path: Path) -> None:
    provider = Scripted([])
    out, _ = evaluate(tmp_path, provider, many_tasks(40), jobs=4)
    assert 3 <= provider.calls <= 3 + 3, "at most the calls already started when the third error came"
    stopped = json.loads((out / "config.json").read_text())["stopped"]
    assert stopped["trials_not_run"] == 40 - len(rows(out)) and stopped["trials_not_run"] >= 34

    endless = Scripted([])
    out, _ = evaluate(tmp_path, endless, many_tasks(5), max_quota_errors=0)
    assert endless.calls == 5 and "stopped" not in json.loads((out / "config.json").read_text())


def test_an_openai_quota_error_stops_the_eval_without_retries(tmp_path: Path, fake_api, monkeypatch) -> None:
    monkeypatch.setenv("OPENAI_API_KEY", "sk-oa-test-key")
    quota = {"error": {"message": "You exceeded your current quota (key sk-oa-test-key)", "code": "insufficient_quota"}}
    for _ in range(3):
        fake_api.reply(429, quota)
    provider = OpenAIProvider("m", GenerationSettings(), base_url=fake_api.url, sleep=lambda _: None)

    out, _ = evaluate(tmp_path, provider, many_tasks(6))

    assert len(fake_api.requests) == 3
    stopped = json.loads((out / "config.json").read_text())["stopped"]
    assert stopped["trials_not_run"] == 3 and "insufficient_quota" in stopped["message"]
    assert "sk-oa-test-key" not in (out / "report.md").read_text() + (out / "trials.jsonl").read_text()


def test_an_eval_stopped_for_quota_exits_3_and_says_why(tmp_path: Path, monkeypatch, capsys) -> None:
    from chaox_eval import cli, runner

    def stopped(**kwargs: Any) -> Path:
        assert kwargs["max_quota_errors"] == 5
        out = tmp_path / "run"
        out.mkdir()
        config = {"stopped": {"reason": "quota", "quota_errors": 5, "message": QUOTA, "trials_not_run": 7}}
        (out / "config.json").write_text(json.dumps(config))
        return out

    monkeypatch.setattr(runner, "run_eval", stopped)
    args = ["--arms", "new", "--tasks", "bouncing_ball", "--out", str(tmp_path), "--max-quota-errors", "5"]
    assert cli.main(args) == 3
    err = capsys.readouterr().err
    assert "stopped after 5 quota errors in a row" in err and "7 trial(s) not run" in err and QUOTA in err
    assert cli.main(["--max-quota-errors", "-1"]) == 2


def test_generation_defaults_are_todays() -> None:
    settings = GenerationSettings()
    assert (settings.temperature, settings.max_tokens) == (0.4, 32768)
