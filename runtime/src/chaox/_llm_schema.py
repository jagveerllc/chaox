"""The JSON-schema subset cx.llm(schema=...) understands: checking a schema, telling the model about it, parsing
and validating its answer, and the placeholder a check returns.

Supported keywords: ``type`` (one or a list of ``object``, ``array``, ``string``, ``number``, ``integer``,
``boolean``, ``null``), ``enum``, ``const``, ``anyOf``; ``properties``, ``required``, ``additionalProperties``
(a boolean or a schema); ``items``, ``minItems``, ``maxItems``; ``minimum``, ``maximum``, ``exclusiveMinimum``,
``exclusiveMaximum``; ``minLength``, ``maxLength``. Annotations (``title``, ``description``, ``default``,
``examples``, ``format``, ``$schema``, ``$id``, ``$comment``) are allowed and not checked. Anything else is refused,
so a schema never promises more than is checked.
"""

from __future__ import annotations

import json
import math
import re
from collections.abc import Mapping
from typing import Any

__all__ = ["check_schema", "example", "instructions", "native_schema", "parse", "retry_prompt", "validate"]

TYPES = ("object", "array", "string", "number", "integer", "boolean", "null")
VALIDATION = {
    "type",
    "enum",
    "const",
    "anyOf",
    "properties",
    "required",
    "additionalProperties",
    "items",
    "minItems",
    "maxItems",
    "minimum",
    "maximum",
    "exclusiveMinimum",
    "exclusiveMaximum",
    "minLength",
    "maxLength",
}
ANNOTATIONS = {"title", "description", "default", "examples", "format", "$schema", "$id", "$comment"}
MAX_SCHEMA_CHARS = 8_000
MAX_DEPTH = 12


def check_schema(schema: Any, call: str = "cx.llm") -> None:
    """Raise ValueError (TypeError for a non-dict) when schema isn't in the supported subset."""
    if not isinstance(schema, Mapping):
        raise TypeError(f"{call}() schema must be a JSON schema (a dict), got {type(schema).__name__}")
    try:
        text = json.dumps(schema, ensure_ascii=False, allow_nan=False)
    except (TypeError, ValueError) as exc:
        raise ValueError(f"{call}() schema must be plain JSON ({exc})") from None
    if len(text) > MAX_SCHEMA_CHARS:
        raise ValueError(f"{call}() schema is {len(text)} characters as JSON; the limit is {MAX_SCHEMA_CHARS}")
    _check(schema, "$", call, 0)


def _check(schema: Any, path: str, call: str, depth: int) -> None:
    def bad(message: str) -> ValueError:
        return ValueError(f"{call}() schema at {path}: {message}")

    if depth > MAX_DEPTH:
        raise bad("nested too deeply")
    if isinstance(schema, bool):
        return
    if not isinstance(schema, Mapping):
        raise bad(f"expected a schema (a dict), got {type(schema).__name__}")
    for key in schema:
        if key not in VALIDATION and key not in ANNOTATIONS:
            raise bad(
                f"unsupported keyword {key!r} (supported: {', '.join(sorted(VALIDATION))}); "
                "describe the rest in the prompt"
            )
    kind = schema.get("type")
    if kind is not None:
        kinds = kind if isinstance(kind, list) else [kind]
        if not kinds or any(k not in TYPES for k in kinds):
            raise bad(f"type must be one of {', '.join(TYPES)} (or a list of them), got {kind!r}")
    if "enum" in schema and (not isinstance(schema["enum"], list) or not schema["enum"]):
        raise bad("enum must be a non-empty list")
    if "anyOf" in schema:
        if not isinstance(schema["anyOf"], list) or not schema["anyOf"]:
            raise bad("anyOf must be a non-empty list of schemas")
        for i, sub in enumerate(schema["anyOf"]):
            _check(sub, f"{path}.anyOf[{i}]", call, depth + 1)
    if "properties" in schema:
        if not isinstance(schema["properties"], Mapping):
            raise bad("properties must map names to schemas")
        for name, sub in schema["properties"].items():
            _check(sub, f"{path}.{name}", call, depth + 1)
    if "required" in schema and (
        not isinstance(schema["required"], list) or not all(isinstance(n, str) for n in schema["required"])
    ):
        raise bad("required must be a list of property names")
    if "additionalProperties" in schema and not isinstance(schema["additionalProperties"], bool):
        _check(schema["additionalProperties"], f"{path}.additionalProperties", call, depth + 1)
    if "items" in schema:
        _check(schema["items"], f"{path}[]", call, depth + 1)
    for key in ("minItems", "maxItems", "minLength", "maxLength"):
        if key in schema and (isinstance(schema[key], bool) or not isinstance(schema[key], int) or schema[key] < 0):
            raise bad(f"{key} must be a whole number of at least 0")
    for key in ("minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum"):
        if key in schema and (isinstance(schema[key], bool) or not isinstance(schema[key], (int, float))):
            raise bad(f"{key} must be a number")


def instructions(system: str | None, schema: Mapping[str, Any]) -> str:
    """The system text with the schema's instructions after it."""
    rule = "Answer with only a JSON value that matches this JSON schema: no other text, no code fences.\n" + json.dumps(
        schema, ensure_ascii=False, sort_keys=True, separators=(",", ":")
    )
    return f"{system}\n\n{rule}" if system else rule


# Annotations a provider's schema dialect may not know; the system text keeps them.
NATIVE_DROPPED = {"default", "examples", "format", "$schema", "$id", "$comment"}


def native_schema(schema: Mapping[str, Any]) -> dict[str, Any] | None:
    """The schema as providers that enforce one themselves (structured output) take it, or None when it is one they
    would change: only an object with named properties at the top, and every object in it with named properties and
    no other ones (``additionalProperties`` absent or false; providers forbid other properties, so an open object or a
    map would come back empty). Boolean schemas are left to the prompt too. Annotations other than ``title`` and
    ``description`` are dropped. The answer is still checked against the whole schema, so whatever a provider leaves
    unenforced (bounds, lengths) is checked as before."""
    if not isinstance(schema, Mapping) or schema.get("type") != "object":
        return None
    if any(key in schema for key in ("anyOf", "enum", "const")):
        return None
    return _native(schema)


def _native(schema: Any) -> dict[str, Any] | None:
    if not isinstance(schema, Mapping):
        return None  # true or false: no provider dialect agrees on them
    kind = schema.get("type")
    kinds = kind if isinstance(kind, list) else [kind]
    closed = bool(schema.get("properties")) and schema.get("additionalProperties", False) is False
    if ("object" in kinds or "properties" in schema) and not closed:
        return None
    out: dict[str, Any] = {}
    for key, value in schema.items():
        if key in NATIVE_DROPPED:
            continue
        if key == "properties":
            properties = {}
            for name, sub in value.items():
                native = _native(sub)
                if native is None:
                    return None
                properties[name] = native
            out[key] = properties
        elif key == "items":
            native = _native(value)
            if native is None:
                return None
            out[key] = native
        elif key == "anyOf":
            options = [_native(sub) for sub in value]
            if any(option is None for option in options):
                return None
            out[key] = options
        else:
            out[key] = json.loads(json.dumps(value))  # a copy that's plain JSON
    return out


def retry_prompt(prompt: str, answer: str, reason: str) -> str:
    """The prompt again, with what was wrong with the first answer."""
    shown = answer if len(answer) <= 2000 else answer[:2000] + "…"
    return (
        f"{prompt}\n\nYour previous answer was:\n{shown}\n\nIt isn't valid: {reason}. "
        "Answer again with only the JSON value."
    )


_FENCE = re.compile(r"^```[a-zA-Z0-9_-]*\s*\n(.*?)\n?```\s*$", re.S)


def _no_constants(name: str) -> Any:
    raise ValueError(f"{name} isn't JSON")


def _loads(text: str) -> Any:
    return json.loads(text, parse_constant=_no_constants)


def parse(text: str, schema: Mapping[str, Any]) -> tuple[bool, Any]:
    """(True, value) when text holds JSON that matches schema, else (False, the reason). Code fences around the
    JSON, and prose before or after one object or array, are tolerated."""
    stripped = text.strip()
    fence = _FENCE.match(stripped)
    if fence:
        stripped = fence.group(1).strip()
    try:
        value = _loads(stripped)
    except ValueError:
        value = _embedded(stripped)
        if value is _MISSING:
            return False, "the answer is not JSON"
    problem = validate(value, schema)
    if problem is not None:
        return False, problem
    return True, value


_MISSING = object()


def _embedded(text: str) -> Any:
    """The first JSON object or array inside text, or _MISSING."""
    for opening in ("{", "["):
        start = text.find(opening)
        while start != -1:
            try:
                value, _ = json.JSONDecoder(parse_constant=_no_constants).raw_decode(text, start)
                return value
            except ValueError:
                start = text.find(opening, start + 1)
    return _MISSING


def _type_of(value: Any) -> str:
    if value is None:
        return "null"
    if isinstance(value, bool):
        return "boolean"
    if isinstance(value, int):
        return "integer"
    if isinstance(value, float):
        return "integer" if value.is_integer() else "number"
    if isinstance(value, str):
        return "string"
    if isinstance(value, list):
        return "array"
    if isinstance(value, dict):
        return "object"
    return type(value).__name__


def _short(value: Any) -> str:
    text = json.dumps(value, ensure_ascii=False)
    return text if len(text) <= 60 else text[:59] + "…"


def validate(value: Any, schema: Any, path: str = "$") -> str | None:
    """None when value matches schema (the supported subset), else what is wrong and where."""
    if schema is True:
        return None
    if schema is False:
        return f"{path}: no value is allowed here"
    if "anyOf" in schema:
        reasons = [validate(value, sub, path) for sub in schema["anyOf"]]
        if all(r is not None for r in reasons):
            return reasons[0]
    kind = schema.get("type")
    if kind is not None:
        kinds = kind if isinstance(kind, list) else [kind]
        actual = _type_of(value)
        if actual not in kinds and not (actual == "integer" and "number" in kinds):
            return f"{path}: expected {' or '.join(kinds)}, got {actual} {_short(value)}"
    if "const" in schema and value != schema["const"]:
        return f"{path}: expected {_short(schema['const'])}, got {_short(value)}"
    if "enum" in schema and not any(_same(value, option) for option in schema["enum"]):
        return f"{path}: {_short(value)} is not one of {_short(schema['enum'])}"
    if isinstance(value, (int, float)) and not isinstance(value, bool):
        if not math.isfinite(value):
            return f"{path}: {value} isn't a finite number"
        if "minimum" in schema and value < schema["minimum"]:
            return f"{path}: {value} is less than the minimum {schema['minimum']}"
        if "maximum" in schema and value > schema["maximum"]:
            return f"{path}: {value} is more than the maximum {schema['maximum']}"
        if "exclusiveMinimum" in schema and value <= schema["exclusiveMinimum"]:
            return f"{path}: {value} must be more than {schema['exclusiveMinimum']}"
        if "exclusiveMaximum" in schema and value >= schema["exclusiveMaximum"]:
            return f"{path}: {value} must be less than {schema['exclusiveMaximum']}"
    if isinstance(value, str):
        if "minLength" in schema and len(value) < schema["minLength"]:
            return f"{path}: text shorter than {schema['minLength']} characters"
        if "maxLength" in schema and len(value) > schema["maxLength"]:
            return f"{path}: text longer than {schema['maxLength']} characters"
    if isinstance(value, list):
        if "minItems" in schema and len(value) < schema["minItems"]:
            return f"{path}: fewer than {schema['minItems']} items"
        if "maxItems" in schema and len(value) > schema["maxItems"]:
            return f"{path}: more than {schema['maxItems']} items"
        if "items" in schema:
            for i, item in enumerate(value):
                problem = validate(item, schema["items"], f"{path}[{i}]")
                if problem is not None:
                    return problem
    if isinstance(value, dict):
        properties = schema.get("properties") or {}
        for name in schema.get("required") or []:
            if name not in value:
                return f"{path}: missing {name!r}"
        extra = schema.get("additionalProperties", True)
        for name, item in value.items():
            if name not in properties and extra is False:
                return f"{path}: unexpected {name!r}"
            problem = validate(item, properties.get(name, extra), f"{path}.{name}")
            if problem is not None:
                return problem
    return None


def _number(value: Any) -> bool:
    return isinstance(value, (int, float)) and not isinstance(value, bool)


def _same(value: Any, option: Any) -> bool:
    """JSON equality: numbers by value (1 and 1.0 are the same), everything else by type and value."""
    if _number(value) and _number(option):
        return value == option
    return type(value) is type(option) and value == option


def example(schema: Any) -> Any:
    """The simplest value schema allows (what a check returns instead of calling a model)."""
    if not isinstance(schema, Mapping):
        return None
    if "const" in schema:
        return schema["const"]
    if schema.get("enum"):
        return schema["enum"][0]
    if schema.get("anyOf"):
        return example(schema["anyOf"][0])
    kind = schema.get("type")
    if isinstance(kind, list):
        kind = next((k for k in kind if k != "null"), kind[0] if kind else None)
    if kind is None:
        kind = "object" if "properties" in schema else "array" if "items" in schema else "string"
    if kind == "object":
        properties = schema.get("properties") or {}
        return {name: example(properties.get(name, {})) for name in schema.get("required") or []}
    if kind == "array":
        return [example(schema.get("items", {})) for _ in range(int(schema.get("minItems") or 0))]
    if kind in ("number", "integer"):
        low = schema.get("minimum", schema.get("exclusiveMinimum"))
        if low is None:
            high = schema.get("maximum", schema.get("exclusiveMaximum"))
            value: float = 0 if high is None or high > 0 else high - (1 if "exclusiveMaximum" in schema else 0)
        else:
            value = low + (1 if "minimum" not in schema else 0)
        return math.ceil(value) if kind == "integer" else value
    if kind == "boolean":
        return False
    if kind == "null":
        return None
    return "x" * int(schema.get("minLength") or 0)
