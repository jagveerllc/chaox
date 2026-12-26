"""What ``get_guide`` and ``search_examples`` serve: the package's guide and examples."""

from __future__ import annotations

import ast
import base64
import re
from dataclasses import dataclass, field
from functools import cache
from importlib.resources import files
from pathlib import Path

from .. import guide as full_guide
from .._inspect import SUPPORTED_PACKAGES, inspect_source

__all__ = ["Example", "examples", "guide_section", "imported_packages", "search_examples"]

# An example's data file comes with its content up to this size (larger ones by name and size only).
MAX_EXAMPLE_DATA_BYTES = 256 * 1024


def guide_section(heading: str | None) -> str:
    """The whole guide (``None``), or one ``## heading`` section of it up to the next one."""
    text = full_guide()
    if heading is None:
        return text
    match = re.search(rf"^## {re.escape(heading)}[ \t]*\n.*?(?=^## |\Z)", text, re.M | re.S)
    if match is None:
        raise LookupError(f"the guide has no section {heading!r}")
    return match.group(0).rstrip() + "\n"


@dataclass(frozen=True)
class Example:
    id: str
    title: str
    description: str
    packages: list[str]
    code: str
    data_files: list[dict] = field(default_factory=list)

    def to_json(self) -> dict:
        return {
            "id": self.id,
            "title": self.title,
            "description": self.description,
            "packages": self.packages,
            "code": self.code,
            "data_files": [dict(f) for f in self.data_files],
        }


def _examples_dir() -> Path:
    # Installed: chaox/examples (the wheel ships them). A source checkout: runtime/examples.
    packaged = Path(str(files("chaox").joinpath("examples")))
    if packaged.is_dir():
        return packaged
    return Path(__file__).resolve().parents[3] / "examples"


def _packages(tree: ast.AST) -> list[str]:
    imported = set()
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            imported.update(alias.name.split(".")[0] for alias in node.names)
        elif isinstance(node, ast.ImportFrom) and node.module and node.level == 0:
            imported.add(node.module.split(".")[0])
    return sorted(imported & (SUPPORTED_PACKAGES - {"chaox"}))


def imported_packages(code: str) -> list[str]:
    """The supported packages (C7) the code imports anywhere, sorted; none when it can't be parsed."""
    try:
        return _packages(ast.parse(code))
    except (SyntaxError, ValueError, RecursionError, MemoryError):
        return []


def _data_file(path: Path) -> dict | None:
    """A data file as search_examples gives it: name, size, and its content as text (UTF-8 without NUL bytes) or
    base64, when it is at most MAX_EXAMPLE_DATA_BYTES. None when there is no such plain file."""
    if path.is_symlink() or not path.is_file():
        return None
    data = path.read_bytes()
    entry: dict = {"name": path.name, "size": len(data)}
    if len(data) <= MAX_EXAMPLE_DATA_BYTES:
        try:
            text = data.decode("utf-8")
        except UnicodeDecodeError:
            text = None
        if text is not None and "\0" not in text:
            entry["text"] = text
        else:
            entry["base64"] = base64.b64encode(data).decode("ascii")
    return entry


def _example(path: Path) -> Example | None:
    code = path.read_text(encoding="utf-8")
    try:
        tree = ast.parse(code)
    except SyntaxError:
        return None
    doc = ast.get_docstring(tree) or path.stem
    title, _, description = doc.partition("\n")
    # The files it reads with a literal cx.data("name"), from data/ next to it (where chaox run looks), in order.
    names = sorted(inspect_source(code, path.name).data.items(), key=lambda item: (item[1], item[0]))
    files = [f for f in (_data_file(path.parent / "data" / name) for name, _ in names) if f is not None]
    return Example(path.stem, title.strip(), " ".join(description.split()), _packages(tree), code, files)


@cache
def examples() -> tuple[Example, ...]:
    """Every example, by title."""
    found = (_example(path) for path in sorted(_examples_dir().glob("*.py")))
    return tuple(sorted((e for e in found if e is not None), key=lambda e: e.title.lower()))


def search_examples(query: str | None, limit: int) -> list[Example]:
    """Examples matching the query's words (in the title, the description or the code), best first."""
    words = re.findall(r"\w+", (query or "").lower())
    if not words:
        return list(examples()[:limit])
    scored = []
    for example in examples():
        title, description, code = example.title.lower(), example.description.lower(), example.code.lower()
        score = 0
        for word in words:
            if word in title or word == example.id:
                score += 5
            if word in description:
                score += 3
            if word in example.packages:
                score += 3
            if word in code:
                score += 1
        if score:
            scored.append((-score, example.title.lower(), example))
    return [example for *_, example in sorted(scored)[:limit]]
