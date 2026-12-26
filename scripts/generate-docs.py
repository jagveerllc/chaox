#!/usr/bin/env python3
"""Generates the docs pages that come from the runtime, and the web app's help for its code, so each has one source of
truth.

    python3 scripts/generate-docs.py           # writes docs/simulations.md, docs/examples.md and the editor's help
    python3 scripts/generate-docs.py --check   # exits 1 if one of them is out of date (CI)

- docs/simulations.md is runtime/src/chaox/guide.md (what `chaox guide` prints and agents read) with the
  docs' front matter. Edit the guide, then run this script.
- docs/examples.md lists runtime/examples/*.py: each example's docstring (its title line and description),
  the supported packages it imports, the channels it emits, its source, and the data files it reads (cx.data), which
  are in runtime/examples/data/.
- spa/chaox/src/app/shared/components/code-editor/chaox-api.json is what the code editor suggests and explains: the
  functions a simulation calls with their parameters and docstrings, the attributes of ``sim`` (the guide's table) and
  the supported packages with their versions (runtime/packages.json).

Standard library only.
"""

from __future__ import annotations

import argparse
import ast
import json
import re
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from example_data import data_files  # noqa: E402

ROOT = Path(__file__).resolve().parents[1]
GUIDE = ROOT / "runtime" / "src" / "chaox" / "guide.md"
EXAMPLES = ROOT / "runtime" / "examples"
DOCS = ROOT / "docs"
RUNTIME = ROOT / "runtime" / "src" / "chaox"
PACKAGE_VERSIONS = ROOT / "runtime" / "packages.json"
EDITOR_HELP = ROOT / "spa" / "chaox" / "src" / "app" / "shared" / "components" / "code-editor" / "chaox-api.json"
# A data file an example reads is shown on the page when it is text of at most this many bytes.
SHOWN_DATA_BYTES = 4096

# The supported packages (runtime/packages.json), as their import names, in the order the docs name them.
PACKAGES = {
    "numpy": "numpy",
    "scipy": "scipy",
    "pandas": "pandas",
    "networkx": "networkx",
    "simpy": "SimPy",
    "mesa": "Mesa",
}
CHANNELS = ["metric", "points", "network", "grid", "shapes", "bars", "histogram", "value", "log"]
# What a simulation calls, by what it is for, as the editor lists it.
FUNCTIONS = {
    "Parameters and settings": ["params", "number", "integer", "boolean", "choice", "settings"],
    "What the player shows": [
        *["points", "network", "grid", "shapes", "bars", "histogram", "metric", "measured", "value", "log"],
    ],
    "Data files and models": ["data", "llm", "llm_batch"],
}


def simulations_page() -> str:
    guide = GUIDE.read_text(encoding="utf-8")
    first, _, body = guide.partition("\n")
    if not first.startswith("# "):
        raise SystemExit(f"{GUIDE.relative_to(ROOT)} must start with a '# ' title line")
    return (
        "---\n"
        'title: "Writing simulations"\n'
        'description: "The chaox Python API: the shape of a simulation file, parameters, settings, the sim object, '
        'channels, patterns and rules."\n'
        "---\n"
        "\n"
        "This page is the guide to the `chaox` API, the same text `chaox guide` prints. "
        "[Channels](channels.md) shows what each channel looks like and how it is recorded, "
        "[Patterns](patterns.md) walks through the common kinds of model, and [Examples](examples.md) has complete "
        "simulations.\n" + body.rstrip("\n") + "\n"
    )


def example_entry(path: Path) -> tuple[str, str, str, list[str], list[str], list[str]]:
    source = path.read_text(encoding="utf-8")
    tree = ast.parse(source)
    doc = ast.get_docstring(tree)
    if not doc:
        raise SystemExit(f"{path.relative_to(ROOT)} has no docstring")
    title, _, description = doc.partition("\n")
    imported = set()
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            imported.update(alias.name.split(".")[0] for alias in node.names)
        elif isinstance(node, ast.ImportFrom) and node.module and node.level == 0:
            imported.add(node.module.split(".")[0])
    packages = [name for module, name in PACKAGES.items() if module in imported]
    channels = [c for c in CHANNELS if re.search(rf"\bcx\.{c}\(", source)]
    data = data_files(tree)
    for name in data:
        if not (path.parent / "data" / name).is_file():
            raise SystemExit(f"{path.relative_to(ROOT)} reads data file {name!r}, which isn't in {EXAMPLES.name}/data/")
    return title.strip(), description.strip(), source, packages, channels, data


def anchor(title: str) -> str:
    """The heading id the docs site (and GitHub) gives a heading of plain text."""
    return re.sub(r"[^\w\- ]", "", title.lower()).replace(" ", "-")


def examples_page() -> str:
    entries = sorted(((p, *example_entry(p)) for p in EXAMPLES.glob("*.py")), key=lambda e: e[1].lower())
    out = [
        "---",
        'title: "Examples"',
        'description: "Complete example simulations in plain Python: flocking, epidemics on networks, queues with '
        'SimPy, Mesa, ODEs with scipy, cellular automata and more."',
        "---",
        "",
        "Every example is a complete simulation, from the `chaox` package's `runtime/examples/`. To run one in the browser, "
        "choose **New simulation**, then **Example**. Or save it as a file and run it on your own machine:",
        "",
        "```bash",
        "# Use Python 3.12 or newer for Mesa.",
        "pip install chaox numpy scipy pandas networkx simpy mesa",
        "chaox run boids.py --steps 300 --seed 1",
        "```",
        "",
        "Each one is also checked in the runtime's tests, in CPython and in the browser runtime (Pyodide). An example "
        "that reads data files with `cx.data` has them in `runtime/examples/data/`, shown with it: add them in the "
        "editor's Files tab, or put them in a `data/` directory next to the file for `chaox run`.",
        "",
        "| Example | Packages | Channels |",
        "|---|---|---|",
    ]
    for _, title, _, _, packages, channels, _ in entries:
        out.append(
            f"| [{title}](#{anchor(title)}) | {', '.join(packages) or 'none'} | "
            f"{', '.join(f'`{c}`' for c in channels)} |"
        )
    for path, title, description, source, packages, channels, data in entries:
        out += [
            "",
            f"## {title}",
            "",
            description,
            "",
            f"`{path.name}` · packages: {', '.join(packages) or 'none'} · channels: "
            f"{', '.join(f'`{c}`' for c in channels)}"
            + (f" · data files: {', '.join(f'`{name}`' for name in data)}" if data else ""),
            "",
            "```python",
            source.rstrip("\n"),
            "```",
        ]
        for name in data:
            out += ["", *data_block(path.parent / "data" / name)]
    return "\n".join(out) + "\n"


def data_block(path: Path) -> list[str]:
    """A data file as the page shows it: its text when it is small, else its name and size."""
    raw = path.read_bytes()
    try:
        text = raw.decode("utf-8")
    except UnicodeDecodeError:
        text = None
    if text is None or len(raw) > SHOWN_DATA_BYTES or "```" in text:
        return [f"`data/{path.name}` ({len(raw):,} bytes) is in `runtime/examples/data/`."]
    language = {".csv": "csv", ".json": "json", ".geojson": "json"}.get(path.suffix.lower(), "text")
    return [f"`data/{path.name}`:", "", f"```{language}", text.rstrip("\n"), "```"]


def api_function(node: ast.FunctionDef, group: str) -> dict:
    """A function as the editor explains it: each parameter with its default, and the docstring's paragraphs."""
    args = node.args
    positional = [*args.posonlyargs, *args.args]
    defaults = [None] * (len(positional) - len(args.defaults)) + list(args.defaults)
    params = [
        {"name": arg.arg, **({} if default is None else {"default": ast.unparse(default)})}
        for arg, default in [*zip(positional, defaults), *zip(args.kwonlyargs, args.kw_defaults)]
    ]
    if args.kwarg:
        params.append({"name": f"**{args.kwarg.arg}"})
    doc = (ast.get_docstring(node) or "").replace("``", "`")
    return {
        "name": node.name,
        "group": group,
        "params": params,
        "doc": [" ".join(paragraph.split()) for paragraph in doc.split("\n\n")],
    }


def editor_help() -> str:
    # The functions as `chaox` exports them: another module may have a private helper of the same name.
    functions = {
        node.name: node
        for exported in ast.parse((RUNTIME / "__init__.py").read_text(encoding="utf-8")).body
        if isinstance(exported, ast.ImportFrom) and exported.level == 1
        for node in ast.parse((RUNTIME / f"{exported.module}.py").read_text(encoding="utf-8")).body
        if isinstance(node, ast.FunctionDef) and node.name in {alias.name for alias in exported.names}
    }
    guide = GUIDE.read_text(encoding="utf-8")
    versions = json.loads(PACKAGE_VERSIONS.read_text(encoding="utf-8"))["packages"]
    api = {
        "functions": [
            api_function(functions[name], group) for group, names in FUNCTIONS.items() for name in names
        ],
        "sim": [
            {"name": name, "doc": doc.replace("**", "")}
            for name, doc in re.findall(r"^\| `sim\.(\w+)` \| (.+) \|$", guide, re.MULTILINE)
        ],
        "packages": [
            {"module": module, "name": name, "version": versions[module]} for module, name in PACKAGES.items()
        ],
    }
    return json.dumps(api, indent=2, ensure_ascii=False) + "\n"


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument("--check", action="store_true", help="fail if a generated file is out of date")
    args = parser.parse_args()
    stale = []
    for path, text in (
        (DOCS / "simulations.md", simulations_page()),
        (DOCS / "examples.md", examples_page()),
        (EDITOR_HELP, editor_help()),
    ):
        name = path.relative_to(ROOT)
        if args.check:
            if not path.exists() or path.read_text(encoding="utf-8") != text:
                stale.append(name)
        else:
            path.write_text(text, encoding="utf-8")
            print(f"wrote {name}")
    if stale:
        print(
            f"out of date: {', '.join(map(str, stale))}; run python3 scripts/generate-docs.py",
            file=sys.stderr,
        )
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
