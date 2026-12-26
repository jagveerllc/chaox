#!/usr/bin/env python3
"""Checks the repository's Markdown:

    python3 scripts/check-docs.py

- Every relative link and image in docs/, in every README and in CLAUDE.md, CONTRIBUTING.md and SECURITY.md
  points at a file that exists and, for a Markdown file, at a heading that exists (`#anchor`, GitHub's ids).
- docs/ follows the product site's rules (the site imports it): every page starts with front matter with a
  `title` and a `description`, and optionally `sidebar` (`label`, `hidden`; the site orders pages itself) and
  `pagefind`, and no `# Title` line of its own; no heading skips a level, for people who use a screen reader; there is
  no raw HTML outside code; no list item starts in the middle of a line; links between docs pages are relative; and links don't leave docs/ (the site shows them as
  plain text).

Exits 1 and lists the problems if there are any. Standard library only.
"""

from __future__ import annotations

import os
import re
import sys
from pathlib import Path
from urllib.parse import unquote

ROOT = Path(__file__).resolve().parents[1]
TOP_LEVEL = {"CLAUDE.md", "CONTRIBUTING.md", "SECURITY.md"}
FRONT_MATTER_KEYS = {"title", "description", "sidebar", "pagefind"}
REQUIRED_KEYS = {"title", "description"}
SIDEBAR_KEYS = {"label", "hidden"}

GENERATED = {"node_modules", "dist", "vendor", "bin", "obj", "build"}

FENCE = re.compile(r"^\s*(```|~~~)")
INLINE_CODE = re.compile(r"(`+)(?:(?!\1).)+?\1")
LINK = re.compile(r"!?\[(?:[^\[\]]|\[[^\]]*\])*\]\(\s*<?([^)\s>]+)>?(?:\s+\"[^\"]*\")?\s*\)")
REFERENCE = re.compile(r"^\s{0,3}\[[^\]]+\]:\s+<?(\S+?)>?(?:\s|$)")
HEADING = re.compile(r"^(#{1,6})\s+(.*?)\s*#*\s*$")
HTML_TAG = re.compile(r"<(?:[A-Za-z][A-Za-z0-9-]*(?:\s[^<>]*)?/?|/[A-Za-z][A-Za-z0-9-]*\s*|!--.*?)>")
RUN_ON_ITEM = re.compile(r"\S - \*\*")
AUTOLINK = re.compile(r"<(?:https?://|mailto:)[^<>\s]+>")


def markdown_files() -> list[Path]:
    files = []
    for folder, folders, names in os.walk(ROOT):
        folders[:] = [name for name in folders if not name.startswith(".") and name not in GENERATED]
        for path in (Path(folder, name) for name in names if name.endswith(".md")):
            relative = path.relative_to(ROOT).as_posix()
            if relative.startswith("docs/") or path.name == "README.md" or relative in TOP_LEVEL:
                files.append(path)
    return sorted(files)


def prose_lines(text: str):
    """(line number, line) outside fenced code blocks and front matter, with inline code blanked out."""
    lines = text.split("\n")
    start = 0
    if lines and lines[0] == "---":
        end = next((i for i in range(1, len(lines)) if lines[i] == "---"), None)
        if end is not None:
            start = end + 1
    fence = None
    for number, line in enumerate(lines[start:], start + 1):
        match = FENCE.match(line)
        if match:
            fence = None if fence == match.group(1) else (fence or match.group(1))
            continue
        if fence:
            continue
        yield number, INLINE_CODE.sub(lambda m: " " * len(m.group(0)), line)


def slug(heading: str) -> str:
    """GitHub's (and github-slugger's) id for a heading."""
    text = re.sub(r"!?\[([^\]]*)\]\([^)]*\)", r"\1", heading)  # links keep their text
    text = re.sub(r"<[^>]+>", "", text).replace("`", "")
    text = re.sub(r"(\*\*|__|\*)", "", text)
    return re.sub(r"[^\w\- ]", "", text.lower()).replace(" ", "-")


_anchors: dict[Path, set[str]] = {}


def anchors(path: Path) -> set[str]:
    if path not in _anchors:
        seen: dict[str, int] = {}
        found = set()
        text = path.read_text(encoding="utf-8")
        lines = text.split("\n")
        fence = None
        for line in lines:
            match = FENCE.match(line)
            if match:
                fence = None if fence == match.group(1) else (fence or match.group(1))
                continue
            heading = None if fence else HEADING.match(line)
            if heading:
                base = slug(heading.group(2))
                n = seen.get(base, 0)
                seen[base] = n + 1
                found.add(base if n == 0 else f"{base}-{n}")
        _anchors[path] = found
    return _anchors[path]


def check_front_matter(path: Path, text: str, problems: list[str]) -> None:
    if not text.startswith("---\n"):
        problems.append(f"{rel(path)}: no front matter (the docs site needs a title and a description)")
        return
    end = text.find("\n---\n", 4)
    if end < 0:
        problems.append(f"{rel(path)}: front matter isn't closed")
        return
    if any(line.startswith("# ") for _, line in prose_lines(text)):
        problems.append(f"{rel(path)}: a '# Title' line (the docs site shows the front matter's title)")
    keys = {line.split(":")[0] for line in text[4:end].split("\n") if line.strip() and not line[0].isspace()}
    for key in sorted(REQUIRED_KEYS - keys):
        problems.append(f"{rel(path)}: front matter has no {key}")
    block = None
    for line in text[4:end].split("\n"):
        if not line.strip():
            continue
        if line.startswith((" ", "\t")):
            key = line.strip().split(":")[0]
            if block != "sidebar" or key not in SIDEBAR_KEYS:
                problems.append(f"{rel(path)}: front matter key {block}.{key} isn't one the docs site keeps")
            continue
        key = line.split(":")[0]
        block = key
        if key not in FRONT_MATTER_KEYS:
            problems.append(f"{rel(path)}: front matter key {key!r} isn't one the docs site keeps")


def rel(path: Path) -> str:
    return str(path.relative_to(ROOT))


def check(path: Path, problems: list[str]) -> None:
    text = path.read_text(encoding="utf-8")
    in_docs = rel(path).startswith("docs/")
    if in_docs:
        check_front_matter(path, text, problems)
    level = 1  # the page's title
    for number, line in prose_lines(text):
        where = f"{rel(path)}:{number}"
        if in_docs:
            heading = HEADING.match(line)
            if heading:
                if len(heading.group(1)) > level + 1:
                    problems.append(f"{where}: a heading of level {len(heading.group(1))} follows one of level {level}")
                level = len(heading.group(1))
            for tag in HTML_TAG.finditer(AUTOLINK.sub("", line)):
                problems.append(f"{where}: raw HTML {tag.group(0)!r} (the docs site shows it as text)")
            if RUN_ON_ITEM.search(line):
                problems.append(f"{where}: a list item starts in the middle of a line; put it on a line of its own")
        targets = [m.group(1) for m in LINK.finditer(line)]
        ref = REFERENCE.match(line)
        if ref:
            targets.append(ref.group(1))
        for target in targets:
            if re.match(r"^[a-z][a-z0-9+.-]*:", target, re.I):
                if in_docs and re.search(r"github\.com/[^/]+/chaox/(blob|tree)/[^/]+/docs/", target):
                    problems.append(f"{where}: link to another docs page by URL; use a relative link: {target}")
                continue
            if target.startswith("/"):
                problems.append(f"{where}: absolute link {target}; use a relative one")
                continue
            file_part, _, fragment = target.partition("#")
            dest = (path.parent / unquote(file_part)).resolve() if file_part else path
            if not dest.exists():
                problems.append(f"{where}: {target}: {file_part} doesn't exist")
                continue
            docs_dir = (ROOT / "docs").resolve()
            if in_docs and docs_dir not in dest.parents and dest != docs_dir:
                problems.append(f"{where}: {target} leaves docs/ (the docs site shows it as text); link a docs page")
                continue
            if fragment and dest.suffix == ".md" and unquote(fragment) not in anchors(dest):
                problems.append(f"{where}: {target}: no heading #{fragment} in {rel(dest)}")


def main() -> int:
    problems: list[str] = []
    files = markdown_files()
    for path in files:
        check(path, problems)
    for problem in problems:
        print(problem)
    print(f"{len(files)} files checked, {len(problems)} problem(s)", file=sys.stderr)
    return 1 if problems else 0


if __name__ == "__main__":
    sys.exit(main())
