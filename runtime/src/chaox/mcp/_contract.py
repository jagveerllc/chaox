"""The MCP tool contract (C12) as the package ships it: chaox/mcp/tools.json, a copy of shared/mcp/tools.json
(runtime/scripts/sync-mcp.py keeps it in sync), and the player page, chaox/mcp/player.html (built from sandbox/)."""

from __future__ import annotations

import json
from functools import cache
from importlib.resources import files
from typing import Any

__all__ = ["contract", "input_problems", "output_problems", "player_html", "tool"]


@cache
def contract() -> dict[str, Any]:
    return json.loads(files(__package__).joinpath("tools.json").read_text(encoding="utf-8"))


def tool(name: str) -> dict[str, Any] | None:
    return next((t for t in contract()["tools"] if t["name"] == name), None)


@cache
def _validator(name: str, schema: str):
    from jsonschema import Draft202012Validator

    return Draft202012Validator(tool(name)[schema])


def _problems(name: str, schema: str, value: Any) -> list[dict[str, str]]:
    problems = []
    for error in sorted(_validator(name, schema).iter_errors(value), key=lambda e: list(e.path)):
        path = ".".join(str(p) for p in error.path)
        problems.append({"path": path, "message": _message(error)[:300]})
    return problems


def _message(error: Any) -> str:
    """jsonschema's message, and for a missing argument that takes one of a few values, the values: a model can fill
    it in ("'what' is a required property: "metrics" or "logs"")."""
    if error.validator == "required" and isinstance(error.instance, dict):
        properties = error.schema.get("properties", {})
        for name in error.validator_value:
            # One error per missing argument; its message names it.
            missing = error.message == f"{name!r} is a required property"
            options = properties.get(name, {}).get("enum") if missing else None
            if options:
                values = [json.dumps(o, ensure_ascii=False) for o in options]
                listed = values[0] if len(values) == 1 else f"{', '.join(values[:-1])} or {values[-1]}"
                return f"{error.message}: {listed}"
    return error.message


def input_problems(name: str, arguments: Any) -> list[dict[str, str]]:
    """What's wrong with a tool's arguments, by the tool's inputSchema: [{path, message}], empty when valid."""
    return _problems(name, "inputSchema", arguments)


def output_problems(name: str, structured: Any) -> list[dict[str, str]]:
    """What doesn't match the tool's outputSchema in a result."""
    return _problems(name, "outputSchema", structured)


@cache
def player_html() -> str:
    return files(__package__).joinpath("player.html").read_text(encoding="utf-8")
