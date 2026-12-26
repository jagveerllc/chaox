"""Writing the files Chaox keeps: whole or not at all, and never through a symbolic link in its own directories."""

from __future__ import annotations

import contextlib
import json
import os
import secrets
from pathlib import Path
from typing import Any

__all__ = ["LinkRefused", "refuse_links", "write_bytes", "write_json", "write_text"]


class LinkRefused(PermissionError):
    """A path in a directory of Chaox's own is a symbolic link, which it doesn't follow."""


def refuse_links(base: Path, *parts: str) -> Path:
    """``base/parts...``, refusing (LinkRefused) when ``base`` or any part that exists is a symbolic link."""
    path = base
    for part in ("", *parts):
        path = path / part if part else path
        if path.is_symlink():
            raise LinkRefused(f"{path} is a symbolic link")
    return path


def write_bytes(path: Path, data: bytes, read_only: bool = False) -> None:
    """Writes atomically: a reader sees the old file or the new one. A link at ``path`` is replaced, not followed."""
    temp = path.with_name(f".{path.name}.{secrets.token_hex(4)}.tmp")
    try:
        with open(temp, "xb") as handle:
            handle.write(data)
        if read_only:
            os.chmod(temp, 0o444)
        os.replace(temp, path)
    except BaseException:
        with contextlib.suppress(OSError):
            temp.unlink()
        raise


def write_text(path: Path, text: str) -> None:
    write_bytes(path, text.encode("utf-8"))


def write_json(path: Path, value: Any) -> None:
    write_text(path, json.dumps(value, ensure_ascii=False, indent=2) + "\n")
