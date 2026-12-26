"""The data files an example reads: shared by generate-docs.py and seed-demos.py, which run without numpy (the
runtime's own inspection, chaox._inspect, needs it)."""

from __future__ import annotations

import ast


def data_files(tree: ast.AST) -> list[str]:
    """The literal names an example reads with cx.data("name"), in order."""
    names: list[str] = []
    for node in ast.walk(tree):
        if (
            isinstance(node, ast.Call)
            and isinstance(node.func, ast.Attribute)
            and node.func.attr == "data"
            and isinstance(node.func.value, ast.Name)
            and node.func.value.id == "cx"
            and node.args
            and isinstance(node.args[0], ast.Constant)
            and isinstance(node.args[0].value, str)
            and node.args[0].value not in names
        ):
            names.append(node.args[0].value)
    return names
