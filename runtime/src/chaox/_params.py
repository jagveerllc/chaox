"""Parameter specs: what a simulation exposes as sliders, run options and sweep axes."""

from __future__ import annotations

import json
import math
from collections.abc import Iterator, Mapping
from dataclasses import dataclass
from typing import Any

import numpy as np

__all__ = [
    "ParamError",
    "ParamSpec",
    "ParamValues",
    "boolean",
    "choice",
    "integer",
    "number",
    "spec_from_value",
]

MAX_NAME_LENGTH = 64
MAX_OPTIONS = 100


class ParamError(ValueError):
    """A parameter is declared wrongly, or a run gave it a value it doesn't accept."""


def _is_real(value: Any) -> bool:
    return isinstance(value, (int, float)) and not isinstance(value, bool)


def _show(value: Any) -> str:
    """repr() for messages: short, and safe for integers too long to print."""
    try:
        text = repr(value)
    except ValueError:  # an int with more digits than Python converts to text
        return "a number with thousands of digits"
    return text if len(text) <= 80 else text[:77] + "..."


def has_surrogates(text: str) -> bool:
    """True for text with lone surrogates (such as U+DC80), which isn't valid Unicode and can't be stored."""
    try:
        text.encode("utf-8")
    except UnicodeEncodeError:
        return True
    return False


def _finite(value: Any, what: str) -> float:
    if not _is_real(value):
        raise ParamError(f"{what} must be a number, got {_show(value)}")
    try:
        finite = math.isfinite(value)
    except OverflowError:
        finite = False
    if not finite:
        raise ParamError(f"{what} must be a finite number, got {_show(value)}")
    return value


@dataclass(frozen=True)
class ParamSpec:
    """One declared parameter. Build it with number(), integer(), boolean() or choice()."""

    kind: str
    default: Any
    min: float | None = None
    max: float | None = None
    step: float | None = None
    options: tuple[Any, ...] | None = None
    help: str | None = None
    unit: str | None = None
    live: bool = False

    def coerce(self, value: Any, name: str = "parameter") -> Any:
        """Check a value for this parameter and return it in the parameter's type."""
        if isinstance(value, np.generic):  # numpy scalars (np.int64, np.float32, np.bool_, np.str_)
            value = value.item()
        if self.kind == "boolean":
            if not isinstance(value, bool):
                raise ParamError(f"{name} must be true or false, got {_show(value)}")
            return value
        if self.kind == "choice":
            for option in self.options or ():
                if option == value and type(option) is type(value):
                    return option
            raise ParamError(f"{name} must be one of {list(self.options or ())!r}, got {_show(value)}")
        if self.kind == "integer":
            if isinstance(value, float) and math.isfinite(value) and value.is_integer():
                value = int(value)
            if not isinstance(value, int) or isinstance(value, bool):
                raise ParamError(f"{name} must be a whole number, got {_show(value)}")
        else:
            value = float(_finite(value, name))
        if self.min is not None and value < self.min:
            raise ParamError(f"{name} must be at least {self.min}, got {_show(value)}")
        if self.max is not None and value > self.max:
            raise ParamError(f"{name} must be at most {self.max}, got {_show(value)}")
        return value

    def parse(self, text: str, name: str = "parameter") -> Any:
        """Parse a command-line value (``n=500``, ``wrap=true``, ``mode=fast``) for this parameter."""
        text = text.strip()
        if self.kind == "boolean":
            lowered = text.lower()
            if lowered in ("true", "1", "yes", "on"):
                return True
            if lowered in ("false", "0", "no", "off"):
                return False
            raise ParamError(f"{name} must be true or false, got {text!r}")
        if self.kind == "choice":
            for option in self.options or ():
                if str(option) == text:
                    return option
            try:
                return self.coerce(json.loads(text), name)
            except (ValueError, ParamError):
                raise ParamError(f"{name} must be one of {list(self.options or ())!r}, got {text!r}") from None
        try:
            number_value = float(text)
        except ValueError:
            raise ParamError(f"{name} must be a number, got {text!r}") from None
        return self.coerce(number_value, name)

    def to_json(self, name: str) -> dict[str, Any]:
        """The parameter as JSON for player forms, run APIs and MCP input schemas."""
        out: dict[str, Any] = {"name": name, "kind": self.kind, "default": self.default}
        for key in ("min", "max", "step", "help", "unit"):
            value = getattr(self, key)
            if value is not None:
                out[key] = value
        if self.options is not None:
            out["options"] = list(self.options)
        if self.live:
            out["live"] = True
        return out


def _check_text(value: Any, what: str) -> str | None:
    if value is None:
        return None
    if not isinstance(value, str):
        raise ParamError(f"{what} must be text, got {_show(value)}")
    if has_surrogates(value):
        raise ParamError(f"{what} isn't valid Unicode text (it has a lone surrogate such as \\udc80)")
    return value


def _check_live(value: Any) -> bool:
    if not isinstance(value, bool):
        raise ParamError(f"live must be True or False, got {_show(value)}")
    return value


def _range(kind: str, default: Any, min: Any, max: Any, step: Any) -> tuple[Any, Any, Any]:
    for label, bound in (("min", min), ("max", max), ("step", step)):
        if bound is not None:
            _finite(bound, f"{kind}() {label}")
    if min is not None and max is not None and min > max:
        raise ParamError(f"{kind}() min ({min}) is greater than max ({max})")
    if step is not None and step <= 0:
        raise ParamError(f"{kind}() step must be positive, got {step}")
    if min is not None and default < min:
        raise ParamError(f"{kind}() default {default} is below min {min}")
    if max is not None and default > max:
        raise ParamError(f"{kind}() default {default} is above max {max}")
    return min, max, step


def number(
    default: float,
    *,
    min: float | None = None,
    max: float | None = None,
    step: float | None = None,
    help: str | None = None,
    unit: str | None = None,
    live: bool = False,
) -> ParamSpec:
    """A real-valued parameter, e.g. ``cx.number(0.5, min=0, max=1, help="Infection rate")``.

    ``live=True`` lets people change it while the run goes on: ``sim.params`` has the new value from the next step.
    """
    default = float(_finite(default, "number() default"))
    min, max, step = _range("number", default, min, max, step)
    return ParamSpec(
        "number",
        default,
        None if min is None else float(min),
        None if max is None else float(max),
        None if step is None else float(step),
        help=_check_text(help, "help"),
        unit=_check_text(unit, "unit"),
        live=_check_live(live),
    )


def integer(
    default: int,
    *,
    min: int | None = None,
    max: int | None = None,
    step: int | None = None,
    help: str | None = None,
    unit: str | None = None,
    live: bool = False,
) -> ParamSpec:
    """A whole-number parameter, e.g. ``cx.integer(200, min=10, max=5000, help="Number of agents")``.

    ``live=True`` lets people change it while the run goes on, as with ``cx.number()``.
    """
    for label, value in (("default", default), ("min", min), ("max", max), ("step", step)):
        if value is not None and (not isinstance(value, int) or isinstance(value, bool)):
            raise ParamError(f"integer() {label} must be a whole number, got {value!r}")
    min, max, step = _range("integer", default, min, max, step)
    return ParamSpec(
        "integer",
        default,
        min,
        max,
        step,
        help=_check_text(help, "help"),
        unit=_check_text(unit, "unit"),
        live=_check_live(live),
    )


def boolean(default: bool, *, help: str | None = None, live: bool = False) -> ParamSpec:
    """An on/off parameter, e.g. ``cx.boolean(True, help="Wrap around the edges")``.

    ``live=True`` lets people switch it while the run goes on, as with ``cx.number()``.
    """
    if not isinstance(default, bool):
        raise ParamError(f"boolean() default must be True or False, got {default!r}")
    return ParamSpec("boolean", default, help=_check_text(help, "help"), live=_check_live(live))


def choice(
    default: Any, options: list[Any] | tuple[Any, ...], *, help: str | None = None, live: bool = False
) -> ParamSpec:
    """One of a fixed list, e.g. ``cx.choice("random", ["random", "grid", "ring"])``.

    ``live=True`` lets people choose another while the run goes on, as with ``cx.number()``.
    """
    if not isinstance(options, (list, tuple)) or not options:
        raise ParamError("choice() options must be a non-empty list")
    if len(options) > MAX_OPTIONS:
        raise ParamError(f"choice() takes at most {MAX_OPTIONS} options")
    for option in options:
        if not isinstance(option, (str, int, float, bool)) or (isinstance(option, float) and not math.isfinite(option)):
            raise ParamError(f"choice() options must be text, numbers or booleans, got {_show(option)}")
        if isinstance(option, str) and has_surrogates(option):
            raise ParamError("choice() options must be valid Unicode text (one has a lone surrogate)")
    if not any(option == default and type(option) is type(default) for option in options):
        raise ParamError(f"choice() default {default!r} is not one of the options {list(options)!r}")
    return ParamSpec("choice", default, options=tuple(options), help=_check_text(help, "help"), live=_check_live(live))


def spec_from_value(name: str, value: Any) -> ParamSpec:
    """Turn what was passed to params(name=...) into a spec: a spec, or a plain bool, int or float."""
    if not isinstance(name, str) or not name.isidentifier() or name.startswith("_") or len(name) > MAX_NAME_LENGTH:
        raise ParamError(f"parameter name {name!r} must be a Python identifier not starting with _")
    if isinstance(value, ParamSpec):
        return value
    if isinstance(value, bool):
        return boolean(value)
    if isinstance(value, int):
        return integer(value)
    if isinstance(value, float):
        return number(value)
    if isinstance(value, str):
        raise ParamError(f"parameter {name!r}: use cx.choice({value!r}, [...]) for a text parameter")
    raise ParamError(
        f"parameter {name!r} must be a number, a boolean or cx.number()/integer()/boolean()/choice(), got {value!r}"
    )


class ParamValues(Mapping[str, Any]):
    """The parameter values of one run: ``sim.params.n`` or ``sim.params["n"]``."""

    __slots__ = ("_values",)

    def __init__(self, values: Mapping[str, Any]):
        object.__setattr__(self, "_values", dict(values))

    def __getattr__(self, name: str) -> Any:
        try:
            return self._values[name]
        except KeyError:
            known = ", ".join(sorted(self._values)) or "none declared"
            raise AttributeError(f"no parameter named {name!r} (parameters: {known})") from None

    def __setattr__(self, name: str, value: Any) -> None:
        raise AttributeError("parameters are read-only during a run; keep changing values on sim instead")

    def __getitem__(self, name: str) -> Any:
        return self._values[name]

    def __iter__(self) -> Iterator[str]:
        return iter(self._values)

    def __len__(self) -> int:
        return len(self._values)

    def __repr__(self) -> str:
        return f"ParamValues({self._values!r})"

    def _change(self, values: Mapping[str, Any]) -> None:
        """New values of live parameters, from the session."""
        self._values.update(values)


def resolve_values(specs: Mapping[str, ParamSpec], given: Mapping[str, Any] | None) -> dict[str, Any]:
    """Defaults overlaid with a run's values; unknown names and bad values raise ParamError."""
    given = dict(given or {})
    unknown = sorted(set(given) - set(specs))
    if unknown:
        known = ", ".join(sorted(specs)) or "none declared"
        raise ParamError(f"unknown parameter(s) {', '.join(unknown)} (parameters: {known})")
    return {name: spec.coerce(given[name], name) if name in given else spec.default for name, spec in specs.items()}
