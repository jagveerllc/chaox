"""Checks shared/mcp/tools.json, the Chaox MCP tool contract (C12):

    uv run --project shared/mcp python shared/mcp/validate.py           # check
    uv run --project shared/mcp python shared/mcp/validate.py --write   # copy $defs into each tool, reformat

- Every inputSchema and outputSchema is a valid JSON Schema (2020-12 and draft-07: clients validate with
  either), keeps to the subset both dialects read the same way (no $schema, no prefixItems, no $ref with
  sibling keywords), and has type "object" at the root. Input schemas have no $ref at all: models read them.
  Strict validators (Ajv with strict: true) accept them too: a type list is only ever [T, "null"] (anyOf
  otherwise), and every required name is among the same schema's properties.
- Each outputSchema accepts the tool's result or the ToolError shape, and carries its own copy of the
  top-level $defs it uses (clients see one tool's schema at a time). --write regenerates those copies.
- The tool set, the annotations, the player tools' _meta and the error codes are C12's, C15's and C16's: the tools
  that run code (check_simulation, run_simulation, sweep) are not read-only and open-world, and leave
  destructiveHint to its default, because clients approve read-only tools without asking; the tools that replace or
  delete a data file (put_data_file, delete_data_file) or stop a sweep (cancel_sweep) are destructive and
  idempotent. The guide topics name headings of runtime/src/chaox/guide.md.
- fixtures/<tool>.json: valid_inputs validate, invalid_inputs don't, outputs (results and errors) validate.
- The file is formatted as --write writes it (two-space JSON, keys in place).

Exits 1 and lists the problems if there are any.
"""

from __future__ import annotations

import copy
import json
import re
import sys
from pathlib import Path
from typing import Any

from jsonschema import Draft7Validator, Draft202012Validator

HERE = Path(__file__).resolve().parent
TOOLS = HERE / "tools.json"
FIXTURES = HERE / "fixtures"
GUIDE = HERE.parents[1] / "runtime" / "src" / "chaox" / "guide.md"

TOOL_NAMES = {
    "get_guide",
    "search_examples",
    "check_simulation",
    "run_simulation",
    "get_run",
    "get_run_data",
    "compare_runs",
    "inspect_metric",
    "save_simulation",
    "list_simulations",
    "get_simulation",
    "sweep",
    "get_sweep",
    "cancel_sweep",
    "put_data_file",
    "get_data_file",
    "delete_data_file",
}
RUNS_CODE = {"check_simulation", "run_simulation", "sweep"}
# They replace or delete a data file, or stop a sweep: destructive, and the same call twice has the same effect.
DESTRUCTIVE = {"put_data_file", "delete_data_file", "cancel_sweep"}
DESTRUCTIVE_HINTS = {"readOnlyHint": False, "destructiveHint": True, "idempotentHint": True, "openWorldHint": False}
READ_ONLY = TOOL_NAMES - RUNS_CODE - DESTRUCTIVE - {"save_simulation"}
PLAYER_TOOLS = {"run_simulation", "get_run"}
PLAYER_URI = "ui://chaox/player"
ERROR_CODES = [
    "invalid-input",
    "not-found",
    "forbidden",
    "feature-not-included",
    "limit-reached",
    "usage-limit",
    "unavailable",
    "too-large",
    "simulation-error",
]
TOP_KEYS = {"$comment", "version", "instructions", "guide", "resources", "tools", "$defs"}
TOOL_KEYS = {"name", "title", "description", "inputSchema", "outputSchema", "annotations"}
MAX_DESCRIPTION = 1200
DIALECTS = (Draft202012Validator, Draft7Validator)


def format_json(doc: Any) -> str:
    return json.dumps(doc, indent=2, ensure_ascii=False) + "\n"


def walk(node: Any, path: str = ""):
    """(path, dict) for every object in a schema."""
    if isinstance(node, dict):
        yield path, node
        for key, value in node.items():
            yield from walk(value, f"{path}/{key}")
    elif isinstance(node, list):
        for i, value in enumerate(node):
            yield from walk(value, f"{path}/{i}")


def local_refs(schema: Any) -> set[str]:
    names = set()
    for _, node in walk(schema):
        ref = node.get("$ref")
        if isinstance(ref, str) and ref.startswith("#/$defs/"):
            names.add(ref.removeprefix("#/$defs/"))
    return names


def needed_defs(schema: dict, defs: dict) -> list[str]:
    """The top-level $defs a schema uses, directly or through other $defs, sorted."""
    seen: set[str] = set()
    todo = local_refs({k: v for k, v in schema.items() if k != "$defs"})
    while todo:
        name = todo.pop()
        if name in seen or name not in defs:
            continue
        seen.add(name)
        todo |= local_refs(defs[name])
    return sorted(seen)


def with_defs(tool: dict, defs: dict) -> dict:
    """The tool with its outputSchema's $defs regenerated from the top-level ones (at the end of the schema)."""
    out = copy.deepcopy(tool)
    schema = {k: v for k, v in out["outputSchema"].items() if k != "$defs"}
    names = needed_defs(schema, defs)
    if names:
        schema["$defs"] = {name: copy.deepcopy(defs[name]) for name in names}
    out["outputSchema"] = schema
    return out


def check_schema(problems: list[str], where: str, schema: Any, *, is_input: bool) -> None:
    if not isinstance(schema, dict) or schema.get("type") != "object":
        problems.append(f'{where}: the root must be an object schema ("type": "object")')
        return
    for dialect in DIALECTS:
        try:
            dialect.check_schema(schema)
        except Exception as exc:  # jsonschema.SchemaError
            problems.append(f"{where}: not a valid {dialect.__name__} schema: {exc}")
    for path, node in walk(schema):
        if "$schema" in node:
            problems.append(f"{where}{path}: no $schema (clients validate with their own dialect)")
        if "prefixItems" in node:
            problems.append(f"{where}{path}: prefixItems is 2020-12 only; use items with minItems/maxItems")
        if "$ref" in node:
            if is_input:
                problems.append(f"{where}{path}: input schemas don't use $ref (models read them inline)")
            elif set(node) - {"$ref", "description"}:
                problems.append(f"{where}{path}: $ref with sibling keywords is read differently by draft-07")
            elif not str(node["$ref"]).startswith("#/$defs/"):
                problems.append(f"{where}{path}: only local #/$defs/ references")
        kinds = node.get("type")
        if isinstance(kinds, list) and len([k for k in kinds if k != "null"]) > 1:
            problems.append(f'{where}{path}: a type list other than [T, "null"]; strict validators need anyOf')
        missing = [n for n in node.get("required", []) if n not in node.get("properties", {})]
        if missing:
            problems.append(f"{where}{path}: required {missing} not among this schema's properties (strict validators)")


def check_tools(doc: dict, problems: list[str]) -> None:
    extra = set(doc) - TOP_KEYS
    if extra:
        problems.append(f"tools.json: unknown top-level keys {sorted(extra)}")
    defs = doc.get("$defs", {})
    tools = doc.get("tools", [])
    names = [t.get("name") for t in tools]
    if len(set(names)) != len(names):
        problems.append("tools.json: duplicate tool names")
    if set(names) != TOOL_NAMES:
        problems.append(
            f"tools.json: the tools must be C12's, C15's and C16's: missing {sorted(TOOL_NAMES - set(names))}, "
            f"extra {sorted(set(names) - TOOL_NAMES)}"
        )
    codes = defs.get("ToolError", {}).get("properties", {}).get("error", {}).get("properties", {}).get("code", {})
    if codes.get("enum") != ERROR_CODES:
        problems.append(f"$defs/ToolError: the error codes must be C12's: {ERROR_CODES}")

    for tool in tools:
        name = tool.get("name", "?")
        where = f"tools/{name}"
        missing = TOOL_KEYS - set(tool)
        if missing:
            problems.append(f"{where}: missing {sorted(missing)}")
            continue
        if set(tool) - TOOL_KEYS - {"_meta"}:
            problems.append(f"{where}: unknown keys {sorted(set(tool) - TOOL_KEYS - {'_meta'})}")
        if not re.fullmatch(r"[a-z][a-z0-9_]{0,63}", name):
            problems.append(f"{where}: names are snake_case")
        if not 40 <= len(tool["description"]) <= MAX_DESCRIPTION:
            problems.append(f"{where}: the description should be 40 to {MAX_DESCRIPTION} characters")
        check_schema(problems, f"{where}/inputSchema", tool["inputSchema"], is_input=True)
        if tool["inputSchema"].get("additionalProperties") is not False:
            problems.append(f"{where}/inputSchema: set additionalProperties false (unknown arguments are errors)")
        output = tool["outputSchema"]
        check_schema(problems, f"{where}/outputSchema", output, is_input=False)
        alternatives = output.get("anyOf", [])
        if {"$ref": "#/$defs/ToolError"} not in alternatives or len(alternatives) != 2:
            problems.append(f'{where}/outputSchema: "anyOf" must be [the result, {{"$ref": "#/$defs/ToolError"}}]')
        unknown = local_refs(output) - set(defs) - set(output.get("$defs", {}))
        if unknown:
            problems.append(f"{where}/outputSchema: unknown $defs {sorted(unknown)}")
        if output.get("$defs") != with_defs(tool, defs)["outputSchema"].get("$defs"):
            problems.append(f"{where}/outputSchema: $defs differ from the top-level ones (run validate.py --write)")
        hints = tool["annotations"]
        if name in RUNS_CODE:
            if hints != {"readOnlyHint": False, "openWorldHint": True}:
                problems.append(
                    f"{where}/annotations: a tool that runs code is readOnlyHint false, openWorldHint "
                    "true, and leaves destructiveHint to its default (true)"
                )
        elif name in DESTRUCTIVE:
            if hints != DESTRUCTIVE_HINTS:
                problems.append(
                    f"{where}/annotations: a tool that replaces or deletes a data file, or stops a sweep, is "
                    "readOnlyHint false, destructiveHint true, idempotentHint true and openWorldHint false"
                )
        elif hints.get("readOnlyHint") is not (name in READ_ONLY) or hints.get("destructiveHint") is not False:
            problems.append(f"{where}/annotations: readOnlyHint must be {name in READ_ONLY}, destructiveHint false")
        meta = tool.get("_meta", {})
        player = {"ui": {"resourceUri": PLAYER_URI}, "ui/resourceUri": PLAYER_URI}
        if (name in PLAYER_TOOLS and meta != player) or (name not in PLAYER_TOOLS and "_meta" in tool):
            problems.append(f"{where}: only {sorted(PLAYER_TOOLS)} have _meta, {player} (the flat key for older hosts)")


def check_guide(doc: dict, problems: list[str]) -> None:
    topics = doc.get("guide", {}).get("topics", {})
    guide_tool = next((t for t in doc.get("tools", []) if t.get("name") == "get_guide"), None)
    if guide_tool:
        enum = guide_tool["inputSchema"]["properties"]["topic"]["enum"]
        if enum != ["overview", *topics]:
            problems.append("get_guide: the topic enum must be overview plus guide.topics")
    if not GUIDE.exists():
        return
    headings = re.findall(r"^## (.+?)\s*$", GUIDE.read_text(encoding="utf-8"), re.M)
    for topic, heading in topics.items():
        if heading not in headings:
            problems.append(f"guide.topics.{topic}: {GUIDE.name} has no heading '## {heading}'")


def check_resources(doc: dict, problems: list[str]) -> None:
    uris = [r.get("uri") for r in doc.get("resources", [])]
    if PLAYER_URI not in uris:
        problems.append(f"resources: {PLAYER_URI} is missing")
    for resource in doc.get("resources", []):
        if not {"uri", "name", "mimeType"} <= set(resource):
            problems.append(f"resources/{resource.get('uri')}: uri, name and mimeType are required")


def valid(schema: dict, instance: Any) -> list[str]:
    """Errors from both dialects (they must agree)."""
    errors = []
    for dialect in DIALECTS:
        found = sorted(dialect(schema).iter_errors(instance), key=lambda e: list(e.path))
        errors += [f"{dialect.__name__}: {e.message} at {'/'.join(map(str, e.path)) or '(root)'}" for e in found]
    return errors


def check_fixtures(doc: dict, problems: list[str]) -> None:
    for tool in doc.get("tools", []):
        name = tool["name"]
        path = FIXTURES / f"{name}.json"
        if not path.exists():
            problems.append(f"fixtures/{name}.json is missing")
            continue
        fixture = json.loads(path.read_text(encoding="utf-8"))
        for key in ("valid_inputs", "invalid_inputs", "outputs"):
            if not fixture.get(key):
                problems.append(f"fixtures/{name}.json: {key} is empty")
        for i, value in enumerate(fixture.get("valid_inputs", [])):
            for error in valid(tool["inputSchema"], value):
                problems.append(f"fixtures/{name}.json valid_inputs[{i}]: {error}")
        for i, value in enumerate(fixture.get("invalid_inputs", [])):
            # Both dialects must reject it.
            for dialect in DIALECTS:
                if dialect(tool["inputSchema"]).is_valid(value):
                    problems.append(f"fixtures/{name}.json invalid_inputs[{i}] validates under {dialect.__name__}")
        outputs = fixture.get("outputs", [])
        for i, value in enumerate(outputs):
            for error in valid(tool["outputSchema"], value):
                problems.append(f"fixtures/{name}.json outputs[{i}]: {error}")
        if not any(isinstance(v, dict) and set(v) == {"error"} for v in outputs):
            problems.append(f"fixtures/{name}.json: outputs need a tool error example")


def main(argv: list[str]) -> int:
    write = "--write" in argv
    text = TOOLS.read_text(encoding="utf-8")
    doc = json.loads(text)
    if write:
        doc["tools"] = [with_defs(tool, doc["$defs"]) for tool in doc["tools"]]
        text = format_json(doc)
        TOOLS.write_text(text, encoding="utf-8")
    problems: list[str] = []
    if text != format_json(doc):
        problems.append("tools.json: not formatted as validate.py --write writes it")
    check_tools(doc, problems)
    check_guide(doc, problems)
    check_resources(doc, problems)
    check_fixtures(doc, problems)
    for problem in problems:
        print(problem, file=sys.stderr)
    if problems:
        print(f"{len(problems)} problem(s)", file=sys.stderr)
        return 1
    print(f"tools.json: {len(doc['tools'])} tools, {len(doc['$defs'])} $defs, fixtures valid")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
