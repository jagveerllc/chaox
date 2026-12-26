"""Every behaviour check against known-good and known-bad solutions, run for real through the arms.

Stochastic tasks are checked over seeds 1-5: a check must separate the reference from each broken variant
whatever the seed. (The thresholds are calibrated over 20 or more seeds; see the comments in each task.)
"""

from __future__ import annotations

import shutil
import tempfile
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import pytest

from chaox_eval.references import ReferenceResult, reference_files, seeds_for, verify
from chaox_eval.tasks import all_tasks

TASKS = all_tasks()
VARIANTS = [(t, kind) for t in TASKS for kind in reference_files(t, "new") if kind != "good"]


def _verify_all(arm, items: list[tuple]) -> dict[tuple, ReferenceResult]:
    def one(item):
        task, kind, seed = item
        workdir = Path(tempfile.mkdtemp(prefix="chaox-eval-test-"))
        try:
            code = reference_files(task, arm.name)[kind].read_text()
            return (task.id, kind, seed), verify(task, arm, kind, code, workdir, seed)
        finally:
            shutil.rmtree(workdir, ignore_errors=True)

    with ThreadPoolExecutor(max_workers=6) as pool:
        return dict(pool.map(one, items))


@pytest.fixture(scope="module")
def new_results(new_arm):
    items = [(t, kind, seed) for t in TASKS for kind in reference_files(t, "new") for seed in seeds_for(t)]
    return _verify_all(new_arm, items)


@pytest.mark.parametrize("task", TASKS, ids=[t.id for t in TASKS])
def test_reference_passes_for_every_seed(task, new_results) -> None:
    for seed in seeds_for(task):
        result = new_results[(task.id, "good", seed)]
        assert result.runs and result.passed, f"seed {seed}: {result.detail}"


@pytest.mark.parametrize(("task", "kind"), VARIANTS, ids=[f"{t.id}:{k}" for t, k in VARIANTS])
def test_broken_variant_runs_but_fails_the_check_for_every_seed(task, kind, new_results) -> None:
    for seed in seeds_for(task):
        result = new_results[(task.id, kind, seed)]
        assert result.runs, f"seed {seed}: the variant should run (only its behaviour is wrong): {result.detail}"
        assert not result.passed, f"seed {seed}: the check didn't catch the broken variant"
        assert "check crashed" not in result.detail


def test_every_task_has_a_broken_variant() -> None:
    assert {t.id for t, _ in VARIANTS} == {t.id for t in TASKS}
    assert len(VARIANTS) >= 30  # the second variants: requirements a plausible model might break
