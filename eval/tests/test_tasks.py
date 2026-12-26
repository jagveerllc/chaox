import json
import re
import tomllib

import pytest

from chaox_eval.arms.new import SUPPORTED_PACKAGES
from chaox_eval.paths import EVAL_DIR, REFERENCES_DIR, REPO_DIR
from chaox_eval.tasks import DIFFICULTIES, TASK_IDS, all_tasks, select_tasks

TASKS = all_tasks()


def test_twenty_tasks_from_easy_to_hard() -> None:
    assert len(TASKS) == 20
    assert len({t.id for t in TASKS}) == 20
    for difficulty in DIFFICULTIES:
        assert sum(t.difficulty == difficulty for t in TASKS) >= 4


@pytest.mark.parametrize("task", TASKS, ids=[t.id for t in TASKS])
def test_prompt_names_what_the_check_reads(task) -> None:
    # Both arms see the same prompt; it must name every metric and parameter the check looks up.
    for name in task.metrics + task.params:
        assert f"`{name}`" in task.prompt, f"{task.id}: the prompt doesn't name `{name}`"
    steps = f"{task.steps:,}" if task.steps >= 1000 else str(task.steps)
    assert f"{steps} steps" in task.prompt, f"{task.id}: the prompt doesn't say it runs {steps} steps"
    assert re.search(rf"dt = {task.dt:g}\b", task.prompt), f"{task.id}: the prompt doesn't give dt = {task.dt:g}"
    for spec in task.runs:
        assert set(spec.params) <= set(task.params), f"{task.id}: run {spec.name} sets an unannounced parameter"
    assert len({spec.name for spec in task.runs}) == len(task.runs)
    if len(task.runs) > 1:
        assert task.runs[0].name == "default"


@pytest.mark.parametrize("task", TASKS, ids=[t.id for t in TASKS])
def test_every_task_has_a_reference_and_a_broken_variant(task) -> None:
    good = REFERENCES_DIR / f"{task.id}.py"
    broken = REFERENCES_DIR / "broken" / f"{task.id}.py"
    assert good.exists() and broken.exists()
    # The broken variant says what's wrong with it, first thing.
    assert broken.read_text().startswith('"""Broken: ')


def test_select_tasks() -> None:
    assert [t.id for t in select_tasks("all")] == list(TASK_IDS)
    assert {t.difficulty for t in select_tasks("hard")} == {"hard"}
    assert [t.id for t in select_tasks("ising, bouncing_ball,ising")] == ["ising", "bouncing_ball"]
    mixed = select_tasks("easy,ising")
    assert mixed[-1].id == "ising" and all(t.difficulty == "easy" for t in mixed[:-1])
    with pytest.raises(ValueError, match="unknown task 'nope'"):
        select_tasks("nope")
    with pytest.raises(ValueError, match="no tasks"):
        select_tasks(" , ")


def test_the_supported_packages_match_the_runtime() -> None:
    # Generated code must find exactly what Chaox offers (runtime/packages.json, CONTRACTS.md C7).
    packages = json.loads((REPO_DIR / "runtime" / "packages.json").read_text())["packages"]
    deps = tomllib.loads((EVAL_DIR / "pyproject.toml").read_text())["project"]["dependencies"]
    pinned = dict(dep.split("==") for dep in deps if "==" in dep)
    assert pinned == packages
    assert set(packages) | {"chaox"} == SUPPORTED_PACKAGES


def test_the_sir_prompt_asks_for_exactly_300_vaccinated() -> None:
    # The Bernoulli-vaccination variant is only wrong because the prompt says "exactly".
    (task,) = select_tasks("sir_network")
    assert "vaccinate exactly 300 people (30%)" in task.prompt
