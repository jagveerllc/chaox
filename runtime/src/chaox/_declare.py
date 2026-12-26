"""cx.params() and cx.settings(): the declarations at the top of a simulation file."""

from __future__ import annotations

import math
from collections.abc import Mapping
from typing import Any

from . import _context
from ._params import ParamError, ParamSpec, ParamValues, spec_from_value

__all__ = ["DEFAULT_SETTINGS", "MAX_STEPS", "Params", "params", "settings", "validate_settings"]

MAX_STEPS = 10_000_000
DEFAULT_SETTINGS: dict[str, Any] = {"steps": 200, "dt": 1.0}


class Params:
    """What ``params = cx.params(...)`` returns.

    ``params.n`` reads the value of the run that loaded the file (the same as ``sim.params.n``), and the
    default outside a run.
    """

    __slots__ = ("_specs", "_values")

    def __init__(self, specs: dict[str, ParamSpec], values: Mapping[str, Any] | None = None):
        object.__setattr__(self, "_specs", specs)
        object.__setattr__(self, "_values", values)

    def __getattr__(self, name: str) -> Any:
        if self._values is not None and name in self._values:
            return self._values[name]
        if name in self._specs:
            return self._specs[name].default
        known = ", ".join(sorted(self._specs)) or "none declared"
        raise AttributeError(f"no parameter named {name!r} (parameters: {known})")

    def __setattr__(self, name: str, value: Any) -> None:
        raise AttributeError("parameters are read-only; keep changing values on sim instead")

    @property
    def specs(self) -> dict[str, ParamSpec]:
        return dict(self._specs)

    def defaults(self) -> ParamValues:
        return ParamValues({name: spec.default for name, spec in self._specs.items()})

    def __repr__(self) -> str:
        return f"Params({', '.join(self._specs)})"


def params(**declared: Any) -> Params:
    """Declare the simulation's parameters at the top of the file.

    Each value is a plain number or boolean, or ``cx.number()``, ``cx.integer()``, ``cx.boolean()`` or
    ``cx.choice()`` with literal arguments:
    ``params = cx.params(n=cx.integer(200, min=10, max=5000), rate=0.3, wrap=True)``.

    Read values in setup and step as ``sim.params.n`` (or ``params.n``).
    """
    specs = {name: spec_from_value(name, value) for name, value in declared.items()}
    session = _context.loading()
    if session is None:
        if _context.running() is not None:
            raise ParamError("call cx.params(...) at the top level of the file, not inside setup() or step()")
        return Params(specs)
    return session._declare_params(specs)


def validate_settings(steps: Any = None, dt: Any = None, record_every: Any = None, **unknown: Any) -> dict[str, Any]:
    if unknown:
        raise ParamError(f"cx.settings() got unknown setting(s) {', '.join(sorted(unknown))} (steps, dt, record_every)")
    out: dict[str, Any] = {}
    if steps is not None:
        if not isinstance(steps, int) or isinstance(steps, bool) or not 1 <= steps <= MAX_STEPS:
            raise ParamError(f"settings steps must be a whole number from 1 to {MAX_STEPS}, got {steps!r}")
        out["steps"] = steps
    if dt is not None:
        if isinstance(dt, bool) or not isinstance(dt, (int, float)) or not math.isfinite(dt) or dt <= 0:
            raise ParamError(f"settings dt must be a positive number, got {dt!r}")
        out["dt"] = float(dt)
    if record_every is not None:
        if not isinstance(record_every, int) or isinstance(record_every, bool) or record_every < 1:
            raise ParamError(f"settings record_every must be a whole number of at least 1, got {record_every!r}")
        out["record_every"] = record_every
    return out


def settings(*, steps: int | None = None, dt: float | None = None, record_every: int | None = None) -> None:
    """Default run settings: ``cx.settings(steps=600, dt=0.1)``. A run can override each of them."""
    values = validate_settings(steps=steps, dt=dt, record_every=record_every)
    session = _context.loading()
    if session is None:
        if _context.running() is not None:
            raise ParamError("call cx.settings(...) at the top level of the file, not inside setup() or step()")
        return
    session._declare_settings(values)
