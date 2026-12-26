"""The new arm: the chaox guide as the system prompt; ``chaox check`` and ``chaox run`` (CONTRACTS.md C5, C6).

Its repair loop feeds back what the planned agent loop will see: check problems, and errors from the run
itself (an exception at step 300, a run too slow for the time limit).
"""

from __future__ import annotations

import ast
import hashlib
import json
import os
import shutil
import subprocess
import sys
from functools import partial
from pathlib import Path
from typing import Any

from ..outputs import from_recording
from ..recording import RecordingError, read_recording
from ..sandbox import Sandbox, python_roots
from ..tasks import RunSpec, Task
from .base import Arm, ArmUnavailable, RunResult, StaticResult

# CONTRACTS.md C7: what Chaox provides besides the standard library.
SUPPORTED_PACKAGES = frozenset({"chaox", "numpy", "scipy", "pandas", "networkx", "simpy", "mesa"})

# The guide is written for any agent; the eval asks for its answer in a form it can extract.
OUTPUT_NOTE = (
    "\n\n---\n\nWrite the simulation the user asks for as one complete sim.py that uses this API. "
    "Reply with the whole file in a single ```python code block."
)
REPLY_WITH_CODE = "Reply with the complete corrected sim.py in one ```python code block."


def chaox_command() -> list[str]:
    """``CHAOX_EVAL_CHAOX`` (a command line), else the ``chaox`` next to this Python, else on PATH."""
    configured = os.environ.get("CHAOX_EVAL_CHAOX", "").split()
    if configured:
        return configured
    beside = Path(sys.executable).parent / "chaox"
    if beside.exists():
        return [str(beside)]
    found = shutil.which("chaox")
    if found:
        return [found]
    raise ArmUnavailable("no `chaox` command: run the eval with `uv run` from eval/, or set CHAOX_EVAL_CHAOX")


_IMPORT_GUARDS = frozenset({"ImportError", "ModuleNotFoundError", "Exception", "BaseException"})


def _guards_imports(handler: ast.ExceptHandler) -> bool:
    if handler.type is None:
        return True
    types = handler.type.elts if isinstance(handler.type, ast.Tuple) else [handler.type]
    return any(isinstance(t, ast.Name) and t.id in _IMPORT_GUARDS for t in types)


def unsupported_imports(code: str) -> list[tuple[str, int]]:
    """Unguarded imports of modules Chaox doesn't have, as ``(module, line)``.

    An import inside ``try`` with an ``except ImportError`` (or broader) is optional and works in Chaox too,
    so it isn't listed. Empty if the code doesn't parse (``chaox check`` reports that).
    """
    try:
        tree = ast.parse(code)
    except SyntaxError:
        return []
    found: list[tuple[str, int]] = []

    def visit(node: ast.AST, guarded: bool) -> None:
        if isinstance(node, ast.Try | ast.TryStar):
            body_guarded = guarded or any(_guards_imports(h) for h in node.handlers)
            for statement in node.body:
                visit(statement, body_guarded)
            for other in [*node.handlers, *node.orelse, *node.finalbody]:
                visit(other, guarded)
            return
        if not guarded:
            names: list[str] = []
            if isinstance(node, ast.Import):
                names = [alias.name for alias in node.names]
            elif isinstance(node, ast.ImportFrom) and node.level == 0 and node.module:
                names = [node.module]
            for name in names:
                top = name.split(".")[0]
                if top not in SUPPORTED_PACKAGES and top not in sys.stdlib_module_names:
                    found.append((top, node.lineno))  # type: ignore[attr-defined]
        for child in ast.iter_child_nodes(node):
            visit(child, guarded)

    visit(tree, False)
    return found


def format_problems(problems: list[dict[str, Any]]) -> str:
    """Check problems as the agent would read them: errors with their traceback (or line), then warnings."""
    errors, warnings = [], []
    for p in problems:
        phase = f" ({p['phase']})" if p.get("phase") else ""
        if p.get("severity", "error") == "error":
            if p.get("traceback"):
                errors.append(f"error{phase}: {str(p['traceback']).rstrip()}")
            else:
                where = f"line {p['line']}: " if p.get("line") else ""
                source = f"\n    {p['source_line']}" if p.get("source_line") else ""
                errors.append(f"error{phase}: {where}{p.get('message', 'error')}{source}")
        else:
            warnings.append(f"warning: {p.get('message', '')}")
    return "\n".join(errors + warnings) or "chaox check reported a problem without a message"


def parse_json_output(stdout: str) -> Any:
    """``--json`` output: one JSON document, printed on one line or several."""
    text = stdout.strip()
    if not text:
        return None
    try:
        return json.loads(text)
    except json.JSONDecodeError:
        start = text.find("{")
        try:
            return json.loads(text[start:]) if start >= 0 else None
        except json.JSONDecodeError:
            return None


def format_error(error: dict[str, Any]) -> str:
    """A C1 SimulationError as the agent would read it."""
    if error.get("traceback"):
        text = str(error["traceback"]).rstrip()
    else:
        where = f"line {error['line']}: " if error.get("line") else ""
        text = f"{where}{error.get('message', 'error')}"
        if error.get("source_line"):
            text += f"\n    {error['source_line']}"
    phase = error.get("phase")
    if phase in ("step", "done") and error.get("step") is not None:
        return f"Error in {phase}() after {error['step']} completed steps:\n{text}"
    return f"Error in {phase}:\n{text}" if phase else text


def _sha(text: str) -> str:
    return hashlib.sha256(text.encode()).hexdigest()


class NewArm(Arm):
    name = "new"

    def __init__(
        self, sandbox: Sandbox, run_timeout: float, *, guide_path: Path | None = None, check_timeout: float = 60.0
    ):
        super().__init__(sandbox, run_timeout)
        self.guide_path = guide_path
        self.check_timeout = check_timeout
        self.chaox: list[str] = []
        self.version = ""
        self.guide = ""

    def prepare(self) -> None:
        self.chaox = chaox_command()
        if os.sep in self.chaox[0]:
            self.sandbox.allow_read(*python_roots(self.chaox[0]))
        try:
            version = subprocess.run([*self.chaox, "version"], capture_output=True, text=True, timeout=60)
            if version.returncode != 0:
                raise ArmUnavailable(f"`chaox version` failed: {version.stderr.strip()[:500]}")
            self.version = version.stdout.strip()
            if self.guide_path is not None:
                self.guide = self.guide_path.read_text(encoding="utf-8")
            else:
                guide = subprocess.run([*self.chaox, "guide"], capture_output=True, text=True, timeout=60)
                if guide.returncode != 0:
                    raise ArmUnavailable(f"`chaox guide` failed: {guide.stderr.strip()[:500]}")
                self.guide = guide.stdout
        except (OSError, subprocess.SubprocessError) as e:
            raise ArmUnavailable(f"can't run {' '.join(self.chaox)}: {e}") from e
        if not self.guide.strip():
            raise ArmUnavailable("the chaox guide is empty")

    def system_prompt(self) -> str:
        return self.guide.rstrip() + OUTPUT_NOTE

    def static_check(self, code: str, workdir: Path) -> StaticResult:
        missing = unsupported_imports(code)
        if missing:
            module, line = missing[0]
            return StaticResult(
                False,
                f"line {line}: ModuleNotFoundError: No module named '{module}'. Chaox provides "
                "numpy, scipy, pandas, networkx, simpy, mesa and the Python standard library.",
            )
        cwd = workdir / "sandbox"
        cwd.mkdir(parents=True, exist_ok=True)
        (cwd / "sim.py").write_text(code, encoding="utf-8")
        proc = self.sandbox.run(
            [*self.chaox, "check", "sim.py", "--json"],
            cwd=cwd,
            timeout=self.check_timeout,
            io_dir=workdir,
            label="check",
        )
        if proc.timed_out:
            return StaticResult(
                False,
                f"chaox check didn't finish in {self.check_timeout:g} s: loading the file, "
                "setup() and one step() must be quick",
                proc.seconds,
            )
        result = parse_json_output(proc.stdout)
        if not isinstance(result, dict) or "ok" not in result:
            return StaticResult(
                False,
                f"chaox check failed (exit {proc.returncode}): {proc.stderr.strip()[-2000:]}",
                proc.seconds,
                {"tool_error": True},
            )
        if result["ok"]:
            return StaticResult(True, None, proc.seconds, {"check": _summary_of_check(result)})
        return StaticResult(
            False, format_problems(result.get("problems") or []), proc.seconds, {"check": _summary_of_check(result)}
        )

    def declared_params(self, cwd: Path, workdir: Path) -> set[str] | None:
        """The parameters ``sim.py`` declares (``chaox params``), or None if that can't be read."""
        proc = self.sandbox.run(
            [*self.chaox, "params", "sim.py"], cwd=cwd, timeout=self.check_timeout, io_dir=workdir, label="params"
        )
        info = parse_json_output(proc.stdout)
        if not proc.ok or not isinstance(info, dict) or not isinstance(info.get("params"), list):
            return None
        return {str(p.get("name")) for p in info["params"] if isinstance(p, dict)}

    def run(self, code: str, task: Task, spec: RunSpec, workdir: Path) -> RunResult:
        cwd = workdir / "sandbox"
        cwd.mkdir(parents=True, exist_ok=True)
        (cwd / "sim.py").write_text(code, encoding="utf-8")
        cmd = [
            *self.chaox, "run", "sim.py",
            "--steps", str(task.steps),
            "--dt", repr(task.dt),
            "--seed", str(spec.seed),
            "--out", "out",
            "--json",
            "--quiet",
            "--time-limit", f"{self.run_timeout:g}",
        ]  # fmt: skip
        params = dict(spec.params)
        ignored: list[str] = []
        if params:
            # A parameter the code doesn't declare is left out, as the old engine ignores it: the run goes
            # ahead on the code's own values, and the trial fails its behaviour check saying so.
            declared = self.declared_params(cwd, workdir)
            if declared is not None:
                ignored = [name for name in params if name not in declared]
                params = {k: v for k, v in params.items() if k in declared}
        if params:
            (cwd / "params.json").write_text(json.dumps(params), encoding="utf-8")
            cmd += ["--params-json", "params.json"]
        proc = self.sandbox.run(cmd, cwd=cwd, timeout=self.run_timeout + 60, io_dir=workdir, label=f"run-{spec.name}")
        result = partial(RunResult, spec.name, seconds=proc.seconds, ignored_params=ignored)
        if proc.timed_out:
            return result(
                ok=False,
                status="timeout",
                sim_seconds=proc.seconds,
                error=f"The run didn't finish within {self.run_timeout:g} s and was stopped.",
            )
        if proc.returncode == 2:
            return result(ok=False, status="failed", error=f"chaox run refused the run: {proc.stderr.strip()[-2000:]}")
        try:
            recording = read_recording(cwd / "out")
        except RecordingError as e:
            return result(
                ok=False,
                status="error",
                error=f"no readable recording (exit {proc.returncode}): {e}; {proc.stderr.strip()[-1500:]}",
            )
        run = recording.run
        status = str(run.get("status"))
        steps_completed = run.get("steps_completed")
        sim_seconds = run.get("duration_seconds") if isinstance(run.get("duration_seconds"), int | float) else None
        result = partial(result, steps_completed=steps_completed, sim_seconds=sim_seconds, artifacts=cwd / "out")
        if (
            status == "completed"
            and steps_completed is not None
            and steps_completed < task.steps
            and not task.early_stop
        ):
            return result(
                ok=False,
                status="stopped_early",
                error=f"The run stopped after {steps_completed} of the {task.steps} requested steps "
                "(done() returned true), but the task asks for every step.",
            )
        if status == "completed":
            return result(ok=True, status=status, outputs=from_recording(recording, task.steps))
        if status == "time_limit":
            error = (
                f"The run hit the {self.run_timeout:g} s time limit after {steps_completed} of {task.steps} "
                "steps. Make step() faster."
            )
        elif isinstance(run.get("error"), dict):
            error = format_error(run["error"])
        else:
            error = f"The run ended with status {status!r} (exit {proc.returncode}). {proc.stderr.strip()[-1500:]}"
        status = status if status in ("failed", "time_limit") else "error"
        return result(ok=False, status=status, error=error)

    def static_feedback(self, error: str) -> str:
        return f"`chaox check` found problems with this code:\n\n```\n{error}\n```\n\n{REPLY_WITH_CODE}"

    def runtime_feedback(self, task: Task, result: RunResult) -> str | None:
        how = f"{task.steps} steps with dt = {task.dt:g}"
        spec = next((s for s in task.runs if s.name == result.run), None)
        if spec is not None and spec.params:
            how += " and parameters " + ", ".join(f"{k}={v}" for k, v in spec.params.items())
        return f"Running it for {how} failed:\n\n```\n{result.error}\n```\n\n{REPLY_WITH_CODE}"

    def no_code_feedback(self) -> str | None:
        return "Your reply has no ```python code block. Reply with the complete sim.py in one ```python code block."

    def describe(self) -> dict[str, Any]:
        return {
            "chaox_command": " ".join(self.chaox),
            "chaox_version": self.version,
            "guide": str(self.guide_path) if self.guide_path else "chaox guide",
            "guide_sha256": _sha(self.guide),
            "system_prompt_sha256": _sha(self.system_prompt()),
            "repair_feedback": "chaox check problems and run errors",
        }


def _summary_of_check(result: dict[str, Any]) -> dict[str, Any]:
    return {key: result.get(key) for key in ("ok", "problems", "params", "settings", "step_seconds")}
