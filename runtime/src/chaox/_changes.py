"""Changes of live parameters while a run goes on: which values, and from which step on."""

from __future__ import annotations

from collections.abc import Mapping, Sequence
from typing import Any

from ._declare import MAX_STEPS
from ._params import ParamError, ParamSpec, _show

__all__ = ["MAX_CHANGES", "check_change", "check_changes"]

MAX_CHANGES = 1000
"""The most steps of a run that may have changes."""


def check_change(specs: Mapping[str, ParamSpec], values: Any, where: str = "a change") -> dict[str, Any]:
    """The new values of live parameters, each checked as when a run starts."""
    if not isinstance(values, Mapping) or not values:
        raise ParamError(f"{where} needs parameters and their new values, such as {{'density': 0.6}}")
    checked: dict[str, Any] = {}
    for name, value in values.items():
        spec = specs.get(name)
        if spec is None:
            known = ", ".join(sorted(specs)) or "none declared"
            raise ParamError(f"{where}: unknown parameter {_show(name)} (parameters: {known})")
        if not spec.live:
            live = ", ".join(sorted(n for n, s in specs.items() if s.live)) or "none"
            raise ParamError(
                f"{where}: {name} can't change while a run goes on, because it isn't declared with live=True "
                f"(live parameters: {live})"
            )
        try:
            checked[name] = spec.coerce(value, name)
        except ParamError as exc:
            raise ParamError(f"{where}: {exc}") from None
    return checked


def check_changes(specs: Mapping[str, ParamSpec], changes: Any) -> dict[int, dict[str, Any]]:
    """The changes planned for a run, by step: ``[{"step": 120, "params": {"density": 0.6}}]``."""
    if changes is None:
        return {}
    if isinstance(changes, (str, bytes, Mapping)) or not isinstance(changes, Sequence):
        raise ParamError("changes must be a list such as [{'step': 120, 'params': {'density': 0.6}}]")
    planned: dict[int, dict[str, Any]] = {}
    for change in changes:
        if not isinstance(change, Mapping) or set(change) != {"step", "params"}:
            raise ParamError(f"each change needs a step and params, got {_show(change)}")
        step = change["step"]
        if isinstance(step, bool) or not isinstance(step, int) or not 1 <= step <= MAX_STEPS:
            raise ParamError(f"a change's step must be a whole number from 1 to {MAX_STEPS}, got {_show(step)}")
        planned.setdefault(step, {}).update(check_change(specs, change["params"], f"the change at step {step}"))
    if len(planned) > MAX_CHANGES:
        raise ParamError(f"a run can change at {MAX_CHANGES} steps at most, got {len(planned)}")
    return dict(sorted(planned.items()))
