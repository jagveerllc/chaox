"""Checks the behaviour checks: each task's reference solution must pass, and its broken variants must run and fail.

- ``references/<task>.py``: a correct solution in the chaox API (new arm)
- ``references/broken/<task>.py`` and ``references/broken/<task>-<what>.py``: the same with a plausible
  modelling bug or a broken requirement the check must catch (new arm)

Stochastic tasks are verified over several seeds: a check has to separate the reference from each broken
variant whatever the seed, not just for the one a test happens to use.
"""

from __future__ import annotations

import dataclasses
import shutil
import tempfile
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
from pathlib import Path

from .arms.base import Arm
from .checks import run_check
from .paths import REFERENCES_DIR
from .tasks import Task


@dataclass
class ReferenceResult:
    task: str
    arm: str
    kind: str  # good | broken | broken-<what>
    seed: int
    runs: bool
    passed: bool
    detail: str

    @property
    def as_expected(self) -> bool:
        return self.runs and (self.passed if self.kind == "good" else not self.passed)


def reference_files(task: Task, arm: str, references: Path = REFERENCES_DIR) -> dict[str, Path]:
    if arm != "new":
        return {}
    found = {}
    if (references / f"{task.id}.py").exists():
        found["good"] = references / f"{task.id}.py"
    for path in sorted((references / "broken").glob(f"{task.id}*.py")):
        if path.stem == task.id:
            found["broken"] = path
        elif path.stem.startswith(task.id + "-"):
            found["broken" + path.stem[len(task.id) :]] = path
    return found


def seeds_for(task: Task, seeds: tuple[int, ...] | None = None) -> tuple[int, ...]:
    """The seeds to verify a task with: ``seeds`` (default 1..task.test_seeds), or the first alone if the task
    doesn't depend on its seed."""
    chosen = seeds if seeds is not None else tuple(range(1, task.test_seeds + 1))
    return chosen if task.stochastic else chosen[:1]


def verify(task: Task, arm: Arm, kind: str, code: str, workdir: Path, seed: int = 1) -> ReferenceResult:
    static = arm.static_check(code, workdir / "check")
    if not static.ok:
        return ReferenceResult(task.id, arm.name, kind, seed, False, False, f"static check: {static.error}")
    outputs = {}
    for spec in task.runs:
        result = arm.run(code, task, dataclasses.replace(spec, seed=seed), workdir / f"run-{spec.name}")
        if not result.ok or result.outputs is None:
            return ReferenceResult(
                task.id, arm.name, kind, seed, False, False, f"run {spec.name} {result.status}: {result.error}"
            )
        outputs[spec.name] = result.outputs
    check = run_check(task.check, outputs)
    detail = check.error or "; ".join(check.failures) or "all expectations held"
    return ReferenceResult(task.id, arm.name, kind, seed, True, check.passed, detail)


def verify_all(
    tasks: list[Task], arm: Arm, references: Path = REFERENCES_DIR, seeds: tuple[int, ...] = (1,), jobs: int = 4
) -> list[ReferenceResult]:
    """Every reference of every task, for each seed (one for deterministic tasks), ``jobs`` at a time."""
    work = [
        (task, kind, path, seed)
        for task in tasks
        for kind, path in reference_files(task, arm.name, references).items()
        for seed in seeds_for(task, seeds)
    ]

    def one(item: tuple[Task, str, Path, int]) -> ReferenceResult:
        task, kind, path, seed = item
        workdir = Path(tempfile.mkdtemp(prefix="chaox-eval-ref-"))
        try:
            return verify(task, arm, kind, path.read_text(encoding="utf-8"), workdir, seed)
        finally:
            shutil.rmtree(workdir, ignore_errors=True)

    with ThreadPoolExecutor(max_workers=max(1, jobs)) as pool:
        return list(pool.map(one, work))
