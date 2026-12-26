"""Read a simulation's parameters, settings and imports from its source, without running it."""

from __future__ import annotations

import ast
import difflib
import sys
from dataclasses import dataclass, field
from typing import Any

from ._params import ParamError, ParamSpec, boolean, choice, integer, number, spec_from_value

__all__ = [
    "SUPPORTED_PACKAGES",
    "Problem",
    "SourceInfo",
    "compile_problem",
    "inspect_source",
    "inspect_tree",
    "too_deep",
]

# Third-party packages every Chaox runtime has, browser and server alike. Anything else imported (outside the
# standard library) works on a laptop with the package installed, but not in Chaox.
SUPPORTED_PACKAGES = frozenset({"chaox", "numpy", "scipy", "pandas", "networkx", "simpy", "mesa"})


def packages_hint(name: str) -> str:
    """What to import instead of a package Chaox doesn't have."""
    packages = sorted(SUPPORTED_PACKAGES - {"chaox"})
    close = difflib.get_close_matches(name.lower(), packages, n=1, cutoff=0.7)
    start = f"Did you mean '{close[0]}'? " if close else ""
    return f"{start}Simulations can use {', '.join(packages)} and Python's standard library."


_SPEC_BUILDERS = {"number": number, "integer": integer, "boolean": boolean, "choice": choice}


@dataclass
class Problem:
    """Something wrong with a simulation's source. ``severity`` is ``error`` or ``warning``."""

    message: str
    line: int | None = None
    severity: str = "error"
    phase: str = "load"

    def to_json(self) -> dict[str, Any]:
        return {"severity": self.severity, "message": self.message, "line": self.line, "phase": self.phase}


@dataclass
class SourceInfo:
    """What inspect_source() found: declared params and settings, top-level functions, imports, the data files it
    reads and problems.

    ``data`` maps each name the file passes to ``cx.data()`` as a literal (``cx.data("cities.csv")``) to the line
    of its first call, in the order of those lines; names that are computed aren't known without running it.
    """

    params: dict[str, ParamSpec] = field(default_factory=dict)
    settings: dict[str, Any] = field(default_factory=dict)
    functions: set[str] = field(default_factory=set)
    imports: set[str] = field(default_factory=set)
    problems: list[Problem] = field(default_factory=list)
    data: dict[str, int] = field(default_factory=dict)

    @property
    def ok(self) -> bool:
        return not any(p.severity == "error" for p in self.problems)


class _Aliases:
    """How the source refers to chaox: ``import chaox as cx`` gives module alias cx; ``from chaox import number``."""

    def __init__(self) -> None:
        self.modules: set[str] = set()
        self.names: dict[str, str] = {}

    def target(self, func: ast.expr) -> str | None:
        if isinstance(func, ast.Attribute) and isinstance(func.value, ast.Name) and func.value.id in self.modules:
            return func.attr
        if isinstance(func, ast.Name):
            return self.names.get(func.id)
        return None


def _walk_module_level(tree: ast.Module):
    """Every node outside function and class bodies (module level, including inside if/with/try blocks)."""
    stack: list[ast.AST] = list(reversed(tree.body))
    while stack:
        node = stack.pop()
        yield node
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef, ast.Lambda)):
            continue
        stack.extend(reversed(list(ast.iter_child_nodes(node))))


def _literal(node: ast.expr, what: str) -> Any:
    try:
        return ast.literal_eval(node)
    except (ValueError, TypeError, SyntaxError, MemoryError, RecursionError):
        raise ParamError(f"{what} must be a literal value (a number, text, True/False or a list of them)") from None


def _spec_from_node(name: str, node: ast.expr, aliases: _Aliases) -> ParamSpec:
    if isinstance(node, ast.Call):
        builder = aliases.target(node.func)
        if builder not in _SPEC_BUILDERS:
            raise ParamError(
                f"parameter {name!r} must be a literal or cx.number()/integer()/boolean()/choice() "
                "with literal arguments"
            )
        if any(isinstance(a, ast.Starred) for a in node.args) or any(k.arg is None for k in node.keywords):
            raise ParamError(f"parameter {name!r}: *args and **kwargs aren't allowed in cx.{builder}()")
        args = [_literal(a, f"parameter {name!r}") for a in node.args]
        kwargs = {k.arg: _literal(k.value, f"parameter {name!r}") for k in node.keywords}
        try:
            spec = _SPEC_BUILDERS[builder](*args, **kwargs)
        except TypeError as exc:
            raise ParamError(f"parameter {name!r}: {exc}") from None
        return spec_from_value(name, spec)  # checks the name, as the runtime does
    return spec_from_value(name, _literal(node, f"parameter {name!r}"))


def _names_read_after_setup(tree: ast.Module) -> set[str]:
    """Every name read as ``x.name`` or ``x["name"]`` outside setup(): more than the parameters, never fewer."""
    found: set[str] = set()
    for top in tree.body:
        if isinstance(top, ast.FunctionDef) and top.name == "setup":
            continue
        for node in ast.walk(top):
            if isinstance(node, ast.Attribute):
                found.add(node.attr)
            elif isinstance(node, ast.Subscript) and isinstance(node.slice, ast.Constant):
                found.add(str(node.slice.value))
    return found


def _data_names(calls: list[ast.Call], aliases: _Aliases) -> dict[str, int]:
    """The literal names of cx.data() calls, each with the line of its first call, by line."""
    found: dict[str, int] = {}
    for call in calls:
        if aliases.target(call.func) != "data":
            continue
        arg = call.args[0] if call.args else next((k.value for k in call.keywords if k.arg == "name"), None)
        literal = isinstance(arg, ast.Constant) and isinstance(arg.value, str)
        if literal and (arg.value not in found or call.lineno < found[arg.value]):
            found[arg.value] = call.lineno
    return dict(sorted(found.items(), key=lambda item: (item[1], item[0])))


def _check_settings(kwargs: dict[str, Any]) -> dict[str, Any]:
    from ._declare import validate_settings

    return validate_settings(**kwargs)


def inspect_source(source: str, filename: str = "sim.py") -> SourceInfo:
    """Parameters, settings, top-level functions and imports of a simulation, plus anything wrong with them.

    Parameter values must be literals so that this works without running the code; the runtime refuses the
    same sources this reports errors for.
    """
    try:
        tree = ast.parse(source, filename=filename)
    except _REFUSED as exc:
        return SourceInfo(problems=[_refused(exc)])
    return inspect_tree(tree)


def compile_problem(source: str, filename: str = "sim.py") -> Problem | None:
    """Why Python can't compile the file, or None when it can. Some errors only show up here, e.g. ``return`` outside
    a function. Compiling runs none of it."""
    try:
        compile(source, filename, "exec", dont_inherit=True)
    except _REFUSED as exc:
        return _refused(exc)
    return None


# What Python's parser and compiler raise: bad syntax, and their own limits (nesting thousands of levels deep).
_REFUSED = (SyntaxError, ValueError, MemoryError, RecursionError)


def _refused(exc: BaseException) -> Problem:
    if isinstance(exc, SyntaxError):
        return Problem(f"{type(exc).__name__}: {exc.msg}", exc.lineno)
    return Problem(too_deep(exc) if isinstance(exc, (MemoryError, RecursionError)) else f"{type(exc).__name__}: {exc}")


def too_deep(exc: BaseException) -> str:
    """The message for a file that Python's parser or compiler gives up on (MemoryError or RecursionError)."""
    return f"{type(exc).__name__}: the file is nested too deeply for Python to read ({exc})"


def inspect_tree(tree: ast.Module) -> SourceInfo:
    """inspect_source() for an already parsed module."""
    info = SourceInfo()
    aliases = _Aliases()
    for node in _walk_module_level(tree):
        if isinstance(node, ast.Import):
            for alias in node.names:
                info.imports.add(alias.name.split(".")[0])
                if alias.name == "chaox":
                    aliases.modules.add(alias.asname or "chaox")
        elif isinstance(node, ast.ImportFrom) and node.module and node.level == 0:
            info.imports.add(node.module.split(".")[0])
            if node.module == "chaox":
                for alias in node.names:
                    if alias.name == "*":
                        aliases.names.update((name, name) for name in ("params", "settings", "data", *_SPEC_BUILDERS))
                    else:
                        aliases.names[alias.asname or alias.name] = alias.name
    # cx.data() is called from functions too, which may import chaox themselves.
    data_aliases = _Aliases()
    data_aliases.modules, data_aliases.names = set(aliases.modules), dict(aliases.names)
    calls: list[ast.Call] = []
    for node in ast.walk(tree):
        # Imports inside functions count too: they fail just the same where the package is missing.
        if isinstance(node, ast.Import):
            info.imports.update(a.name.split(".")[0] for a in node.names)
            data_aliases.modules.update(a.asname or "chaox" for a in node.names if a.name == "chaox")
        elif isinstance(node, ast.ImportFrom) and node.module and node.level == 0:
            info.imports.add(node.module.split(".")[0])
            if node.module == "chaox":
                data_aliases.names.update((a.asname or a.name, a.name) for a in node.names if a.name == "data")
        elif isinstance(node, ast.Call):
            calls.append(node)
    info.data = _data_names(calls, data_aliases)

    for name in sorted(info.imports):
        if name not in SUPPORTED_PACKAGES and name not in sys.stdlib_module_names:
            message = f"'{name}' isn't available in Chaox. {packages_hint(name)}"
            info.problems.append(Problem(message, severity="warning"))

    seen: dict[str, int] = {}
    for node in _walk_module_level(tree):
        if not isinstance(node, ast.Call):
            continue
        target = aliases.target(node.func)
        if target not in ("params", "settings"):
            continue
        line = node.lineno
        if target in seen:
            info.problems.append(
                Problem(f"cx.{target}() is called more than once (first on line {seen[target]})", line)
            )
            continue
        seen[target] = line
        if node.args or any(k.arg is None for k in node.keywords):
            info.problems.append(Problem(f"cx.{target}() takes keyword arguments only, e.g. cx.{target}(n=100)", line))
            continue
        try:
            if target == "params":
                for keyword in node.keywords:
                    assert keyword.arg is not None
                    info.params[keyword.arg] = _spec_from_node(keyword.arg, keyword.value, aliases)
            else:
                kwargs = {k.arg: _literal(k.value, f"settings {k.arg}") for k in node.keywords if k.arg}
                info.settings = _check_settings(kwargs)
        except (ParamError, TypeError, ValueError) as exc:
            info.problems.append(Problem(str(exc), line))

    read = _names_read_after_setup(tree) if any(spec.live for spec in info.params.values()) else set()
    for name, spec in info.params.items():
        if spec.live and name not in read:
            message = f"{name} is declared with live=True, but only setup() reads it: changing it does nothing"
            info.problems.append(Problem(f"{message}. Read sim.params.{name} in step().", seen["params"], "warning"))

    for node in tree.body:
        if isinstance(node, ast.FunctionDef):
            info.functions.add(node.name)
        elif isinstance(node, ast.AsyncFunctionDef):
            info.problems.append(Problem(f"{node.name}() must not be async", node.lineno))
    for required in ("setup", "step"):
        if required not in info.functions:
            info.problems.append(
                Problem(f"define {required}(sim{', dt' if required == 'step' else ''}) at the top level")
            )
    return info
