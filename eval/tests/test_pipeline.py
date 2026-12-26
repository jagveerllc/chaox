"""The whole eval end to end with the stub provider: both arms, the repair loops, results and report."""

from __future__ import annotations

import json
import re
from pathlib import Path

import pytest

from chaox_eval.cli import main
from chaox_eval.extract import fence
from chaox_eval.providers import GenerationSettings
from chaox_eval.providers.stub import StubProvider
from chaox_eval.runner import run_eval
from chaox_eval.tasks import select_tasks

SETTINGS = GenerationSettings()


def evaluate(arms: dict, tmp_path: Path, tasks: str, script: dict | None = None, repeats: int = 1) -> Path:
    sandbox = next(iter(arms.values())).sandbox
    return run_eval(
        tasks=select_tasks(tasks),
        arms=arms,
        provider=StubProvider(SETTINGS, script=script),
        repeats=repeats,
        retries=2,
        jobs=2,
        out_base=tmp_path,
        sandbox=sandbox,
        progress=lambda _: None,
    )


def trials(out: Path) -> list[dict]:
    return [json.loads(line) for line in (out / "trials.jsonl").read_text().splitlines()]


def attempts(out: Path) -> list[dict]:
    return [json.loads(line) for line in (out / "attempts.jsonl").read_text().splitlines()]


def test_new_arm_with_reference_answers(new_arm, tmp_path: Path) -> None:
    out = evaluate({"new": new_arm}, tmp_path, "bouncing_ball,epidemic_params", repeats=2)
    rows = trials(out)
    assert len(rows) == 4 and all(r["behaves"] and r["behaves_first"] and r["attempts"] == 1 for r in rows)
    assert (out / "prompts" / "new.txt").read_text().startswith(new_arm.guide.rstrip())
    config = json.loads((out / "config.json").read_text())
    assert config["provider"]["provider"] == "stub" and config["arms"]["new"]["chaox_version"]
    assert config["finished_at"] and config["tasks"] == ["bouncing_ball", "epidemic_params"]
    report = (out / "report.md").read_text()
    assert (
        "| Behaves | 4/4 (100%, 51–100) |" in report
        and "## Trials that didn't behave (or were too slow)\n\nNone." in report
    )
    trial_dir = out / "trials" / "epidemic_params" / "new-r1"
    assert {p.name for p in trial_dir.iterdir()} >= {
        "a1.py",
        "transcript.md",
        "a1-default.metrics.csv",
        "a1-slower.metrics.csv",
        "a1-contained.metrics.csv",
    }
    summary = json.loads((out / "summary.json").read_text())
    assert summary["arms"]["new"]["behaves"] == 4


def test_new_arm_repairs_check_and_run_errors(new_arm, tmp_path: Path) -> None:
    script = {
        # An import Chaox doesn't have, then a crash at step 300, then the reference.
        "bouncing_ball/new": [
            fence("import matplotlib\n\ndef setup(sim):\n    pass\n\ndef step(sim, dt):\n    pass"),
            fence(
                "import chaox as cx\n\ndef setup(sim):\n    sim.n = 0\n\ndef step(sim, dt):\n    sim.n += 1\n"
                "    if sim.n == 300:\n        raise ValueError('ball escaped')\n    cx.metric('height', 1.0)"
            ),
            "{reference}",
        ],
        # A syntax error every time: the trial runs out of repairs.
        "random_walk/new": [fence("def setup(sim)\n    pass")],
        # The broken variant runs but misbehaves; behaviour isn't fed back, so one attempt.
        "heat_diffusion/new": ["{broken}"],
    }
    out = evaluate({"new": new_arm}, tmp_path, "bouncing_ball,random_walk,heat_diffusion", script)
    by_task = {r["task"]: r for r in trials(out)}
    ball = by_task["bouncing_ball"]
    assert ball["behaves"] and not ball["runs_first"] and ball["attempts"] == 3
    steps = [a for a in attempts(out) if a["task"] == "bouncing_ball"]
    assert steps[0]["stage"] == "static" and "No module named 'matplotlib'" in steps[0]["static_error"]
    assert steps[1]["stage"] == "run" and "ball escaped" in steps[1]["runs"][0]["error"]
    assert "after 299 completed steps" in steps[1]["feedback"]
    walk = by_task["random_walk"]
    assert not walk["runs"] and walk["attempts"] == 3 and walk["final_stage"] == "static"
    assert "SyntaxError" in walk["reason"]
    heat = by_task["heat_diffusion"]
    assert heat["runs"] and not heat["behaves"] and heat["attempts"] == 1 and "not conserved" in heat["reason"]
    transcript = (out / "trials" / "bouncing_ball" / "new-r1" / "transcript.md").read_text()
    assert "## Attempt 1: feedback" in transcript and "## Attempt 3: behaviour check passed" in transcript


def test_cli(tmp_path: Path, capsys, monkeypatch) -> None:
    monkeypatch.delenv("CHAOX_EVAL_OPENAI_MODEL", raising=False)
    assert main(["--list-tasks", "--tasks", "hard"]) == 0
    listed = capsys.readouterr().out
    assert "ising" in listed and "bouncing_ball" not in listed
    assert main(["--show-prompt", "new"]) == 0
    assert "Reply with the whole file in a single ```python code block." in capsys.readouterr().out
    assert main(["--tasks", "nope"]) == 2
    with pytest.raises(SystemExit):
        main(["--arms", "nonsense"])
    assert main(["--provider", "openai", "--arms", "new", "--tasks", "bouncing_ball"]) == 2  # no model chosen
    assert main(["--arms", "new", "--tasks", "bouncing_ball", "--out", str(tmp_path), "--jobs", "1"]) == 0
    (report,) = tmp_path.glob("*-stub-stub/report.md")
    assert "| Behaves | 1/1 (100%, 21–100) |" in report.read_text()
    assert main(["--references", "--arms", "new", "--tasks", "bouncing_ball"]) == 0
    assert re.search(r"ok   new bouncing_ball +broken +seed 1 +fails", capsys.readouterr().out)


SIR_WITHOUT_PARAMS = """\
import numpy as np
import chaox as cx

cx.settings(steps=800, dt=0.5)


def setup(sim):
    sim.y = np.array([9990.0, 10.0, 0.0])
    show(sim)


def step(sim, dt):
    s, i, r = sim.y
    infection, recovery = 0.3 * s * i / 10000, 0.1 * i
    sim.y = sim.y + dt * np.array([-infection, infection - recovery, recovery])
    show(sim)


def show(sim):
    for name, value in zip(("susceptible", "infected", "recovered"), sim.y):
        cx.metric(name, value)
"""

UNDECLARED = "behaviour: the code doesn't declare the parameter(s) beta"


def test_an_undeclared_parameter_runs_but_misbehaves_in_the_new_arm(new_arm, tmp_path: Path) -> None:
    out = evaluate({"new": new_arm}, tmp_path, "epidemic_params", {"epidemic_params/new": [fence(SIR_WITHOUT_PARAMS)]})
    (row,) = trials(out)
    assert row["runs"] and not row["behaves"] and row["attempts"] == 1
    assert row["reason"].startswith(UNDECLARED)
    (attempt,) = attempts(out)
    assert all(r["ignored_params"] == (["beta"] if r["run"] != "default" else []) for r in attempt["runs"])


def test_stopping_early_is_not_running_every_step(new_arm, tmp_path: Path) -> None:
    stops_early = (
        "import chaox as cx\n\ndef setup(sim):\n    pass\n\ndef step(sim, dt):\n    cx.metric('height', 1.0)\n\n"
        "def done(sim):\n    return sim.step >= 10\n"
    )
    out = evaluate(
        {"new": new_arm}, tmp_path, "bouncing_ball", {"bouncing_ball/new": [fence(stops_early), "{reference}"]}
    )
    (row,) = trials(out)
    first = attempts(out)[0]
    assert first["stage"] == "run" and first["runs"][0]["status"] == "stopped_early"
    assert "stopped after 10 of the 500 requested steps" in first["feedback"]
    assert row["behaves"] and row["attempts"] == 2


def test_cli_refuses_real_providers_without_isolation(capsys, monkeypatch) -> None:
    monkeypatch.setenv("GEMINI_API_KEY", "gm-test-key")
    assert main(["--provider", "gemini", "--no-os-sandbox", "--arms", "new", "--tasks", "bouncing_ball"]) == 2
    assert "no OS isolation" in capsys.readouterr().err


def test_key_command() -> None:
    from chaox_eval.cli import read_key
    from chaox_eval.providers import ProviderError

    assert read_key("printf gm-from-command") == "gm-from-command"
    with pytest.raises(ProviderError, match="exited 1"):
        read_key("false")
    with pytest.raises(ProviderError, match="failed"):
        read_key("/nonexistent/key-tool --print")
