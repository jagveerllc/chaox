"""What an arm does: the system prompt, a static check of the code, a run, and the repair messages."""

from __future__ import annotations

from abc import ABC, abstractmethod
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from ..outputs import RunOutputs
from ..sandbox import Sandbox
from ..tasks import RunSpec, Task


class ArmUnavailable(RuntimeError):
    """The arm's tools aren't there (no chaox); the message says what to do."""


@dataclass
class StaticResult:
    ok: bool
    error: str | None = None
    seconds: float = 0.0
    details: dict[str, Any] = field(default_factory=dict)


@dataclass
class RunResult:
    run: str
    ok: bool  # ran every requested step without an error, within the arm's timeout (README, "Scoring")
    status: str  # completed | failed | time_limit | timeout | stopped_early | error (the tooling broke)
    seconds: float  # the whole command, start to end
    steps_completed: int | None = None
    error: str | None = None
    outputs: RunOutputs | None = None
    artifacts: Path | None = None
    sim_seconds: float | None = None  # the simulation itself (run.json)
    ignored_params: list[str] = field(default_factory=list)  # parameters the run set but the code doesn't declare

    @property
    def timed_out(self) -> bool:
        return self.status in ("timeout", "time_limit")

    @property
    def steps_per_second(self) -> float | None:
        if not self.steps_completed or not self.sim_seconds:
            return None
        return round(self.steps_completed / self.sim_seconds, 1)

    def to_json(self) -> dict[str, Any]:
        return {
            "run": self.run,
            "ok": self.ok,
            "status": self.status,
            "seconds": self.seconds,
            "sim_seconds": self.sim_seconds,
            "steps_completed": self.steps_completed,
            "steps_per_second": self.steps_per_second,
            "ignored_params": self.ignored_params,
            "error": self.error,
        }


class Arm(ABC):
    name: str

    def __init__(self, sandbox: Sandbox, run_timeout: float):
        self.sandbox = sandbox
        self.run_timeout = run_timeout

    @abstractmethod
    def prepare(self) -> None:
        """Check (and where cheap, build) the tools; raise ArmUnavailable if the arm can't run."""

    @abstractmethod
    def system_prompt(self) -> str: ...

    @abstractmethod
    def static_check(self, code: str, workdir: Path) -> StaticResult:
        """A static check such as ``chaox check``, before anything runs for long."""

    @abstractmethod
    def run(self, code: str, task: Task, spec: RunSpec, workdir: Path) -> RunResult: ...

    @abstractmethod
    def static_feedback(self, error: str) -> str:
        """The user message the repair loop sends after a failed static check."""

    @abstractmethod
    def runtime_feedback(self, task: Task, result: RunResult) -> str | None:
        """The repair message after a failed run, or None if this arm's loop doesn't look at runs."""

    @abstractmethod
    def no_code_feedback(self) -> str | None:
        """The repair message for a reply without code, or None to send the same conversation again."""

    @abstractmethod
    def describe(self) -> dict[str, Any]:
        """Versions and settings for the results' config.json (no secrets)."""
