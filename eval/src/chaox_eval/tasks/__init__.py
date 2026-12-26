"""The eval's tasks: a request as a user would write it, how long to run it, and its behaviour check.

Each module in this package defines ``TASK``. Prompts are the same for both arms and name the metrics (and
parameters) the check reads, so the check finds them whichever API the model used. The harness runs every
task for ``steps`` steps of ``dt``; a task with several ``runs`` (for example different parameter values) is
run once per entry, and its check compares them.
"""

from __future__ import annotations

import importlib
from collections.abc import Callable, Mapping
from dataclasses import dataclass, field
from typing import Any, Literal

from ..checks import Check

Difficulty = Literal["easy", "medium", "hard"]
DIFFICULTIES: tuple[Difficulty, ...] = ("easy", "medium", "hard")


@dataclass(frozen=True)
class RunSpec:
    name: str = "default"
    params: Mapping[str, Any] = field(default_factory=dict)
    seed: int = 1


@dataclass(frozen=True)
class Task:
    id: str
    title: str
    difficulty: Difficulty
    prompt: str
    steps: int
    dt: float
    metrics: tuple[str, ...]
    check: Callable[[Check], None]
    params: tuple[str, ...] = ()
    runs: tuple[RunSpec, ...] = (RunSpec(),)
    early_stop: bool = False  # whether a run may stop before `steps` (with done()) and still count as run
    stochastic: bool = True  # results depend on the seed: the tests check several seeds
    test_seeds: int = 5  # how many (1..n) the reference tests check, for a stochastic task


# In the order the report lists them: easy to hard.
TASK_IDS = (
    "bouncing_ball",
    "random_walk",
    "lotka_volterra",
    "game_of_life",
    "boltzmann_wealth",
    "heat_diffusion",
    "forest_fire",
    "traffic",
    "schelling",
    "boids",
    "opinion_dynamics",
    "sandpile",
    "kuramoto",
    "double_pendulum",
    "epidemic_params",
    "predator_prey",
    "sir_network",
    "mmc_queue",
    "ising",
    "ant_foraging",
)


def all_tasks() -> list[Task]:
    tasks = []
    for task_id in TASK_IDS:
        task = importlib.import_module(f"{__name__}.{task_id}").TASK
        if task.id != task_id:
            raise ValueError(f"task module {task_id} defines TASK with id {task.id!r}")
        tasks.append(task)
    return tasks


def select_tasks(spec: str) -> list[Task]:
    """``all``, a difficulty (``easy``), or task ids, comma-separated and in any mix."""
    tasks = all_tasks()
    by_id = {t.id: t for t in tasks}
    chosen: list[Task] = []
    for item in (part.strip() for part in spec.split(",")):
        if not item:
            continue
        if item == "all":
            picked = tasks
        elif item in DIFFICULTIES:
            picked = [t for t in tasks if t.difficulty == item]
        elif item in by_id:
            picked = [by_id[item]]
        else:
            raise ValueError(f"unknown task {item!r} (tasks: {', '.join(by_id)}; or all, easy, medium, hard)")
        chosen.extend(t for t in picked if t not in chosen)
    if not chosen:
        raise ValueError("no tasks selected")
    return chosen
