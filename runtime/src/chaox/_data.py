"""cx.data() and cx.data_files(): the data files a simulation reads (C16).

A host gives a run its data directory (``data_dir``): the simulation's files, flat and read-only by contract. The
runtime lists the regular files in it whose names follow the rule, without following symbolic links, once, when
the session is made; ``cx.data(name)`` returns one of them as a path, and recordings list each with its size and
sha256 (run.json's ``data``). The files themselves stay where they are.
"""

from __future__ import annotations

import hashlib
import os
import re
import stat
from pathlib import Path
from typing import Any

from . import _context

__all__ = ["DataDir", "data", "data_files", "valid_name"]

_NAME = re.compile(r"[A-Za-z0-9][A-Za-z0-9._-]{0,99}")
NAME_RULE = "names are flat: letters, digits, '.', '_' and '-', not ending in '.'"
_CHUNK = 1024 * 1024


def valid_name(name: Any) -> bool:
    """A data file name: ``^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$``, not ending in ``.`` (so no directories, no ``..``)."""
    return isinstance(name, str) and _NAME.fullmatch(name) is not None and not name.endswith(".")


def _file_digest(path: Path) -> tuple[int, str] | None:
    """(size, sha256) of a regular file, opened without following a symbolic link; None when it isn't one."""
    try:
        # Not through a link, and never waiting on a FIFO put there after the listing.
        flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0) | getattr(os, "O_BINARY", 0)
        fd = os.open(path, flags)
    except OSError:
        return None
    with os.fdopen(fd, "rb") as handle:
        if not stat.S_ISREG(os.fstat(handle.fileno()).st_mode):
            return None
        digest, size = hashlib.sha256(), 0
        while chunk := handle.read(_CHUNK):
            digest.update(chunk)
            size += len(chunk)
    return size, digest.hexdigest()


class DataDir:
    """A run's data files: ``root`` (absolute, or None when the run has none) and ``names``, sorted.

    Made from ``data_dir`` as a host passes it to Session, cx.run or cx.check: None (no files) or an existing
    directory (ValueError otherwise). Entries that aren't regular files (symbolic links, directories) or whose
    names don't follow the rule are left out.
    """

    __slots__ = ("_manifest", "names", "root")

    def __init__(self, directory: str | os.PathLike[str] | None):
        self._manifest: list[dict[str, Any]] | None = None
        if directory is None:
            self.root: Path | None = None
            self.names: list[str] = []
            return
        if not isinstance(directory, (str, os.PathLike)):
            raise TypeError(f"data_dir must be a directory's path or None, got {type(directory).__name__}")
        root = Path(directory)
        if not root.is_dir():
            raise ValueError(f"data_dir {str(root)!r} is not a directory")
        names = []
        with os.scandir(root) as entries:
            for entry in entries:
                if valid_name(entry.name) and entry.is_file(follow_symlinks=False):
                    names.append(entry.name)
        self.root = root.absolute()
        self.names = sorted(names)

    @classmethod
    def of(cls, value: DataDir | str | os.PathLike[str] | None) -> DataDir:
        return value if isinstance(value, DataDir) else cls(value)

    def path(self, name: Any) -> Path:
        """The file's path; FileNotFoundError (marked as a missing data file) for any other name."""
        if not isinstance(name, str):
            raise TypeError(f"cx.data() takes a file name (text), got {type(name).__name__}")
        if self.root is not None and name in self.names:
            return self.root / name
        raise missing(name, self.names)

    def manifest(self) -> list[dict[str, Any]]:
        """``[{"name", "size", "sha256"}]`` for run.json's ``data``, read once (a file that has gone is left out)."""
        if self._manifest is None:
            files = []
            for name in self.names:
                assert self.root is not None
                found = _file_digest(self.root / name)
                if found is not None:
                    files.append({"name": name, "size": found[0], "sha256": found[1]})
            self._manifest = files
        return [dict(entry) for entry in self._manifest]


def missing(name: str, names: list[str]) -> FileNotFoundError:
    """The error cx.data raises for a file the simulation doesn't have. Its ``chaox_data_file`` attribute (the
    name) lets the runtime tell it apart from other errors: the SimulationError it becomes gets ``data_file``."""
    if names:
        listed = ", ".join(names[:50]) + (f" and {len(names) - 50} more" if len(names) > 50 else "")
        have = f"this simulation's data files are {listed}"
    else:
        have = "this simulation has no data files"
    shown = name if len(name) <= 200 else name[:199] + "…"
    rule = "" if valid_name(name) else f" ({NAME_RULE})"
    error = FileNotFoundError(f"no data file named {shown!r}{rule}; {have}")
    error.chaox_data_file = shown  # type: ignore[attr-defined]
    return error


def _current() -> DataDir | None:
    session = _context.loading() or _context.running()
    return None if session is None else session._data


def data(name: str) -> Path:
    """The path of one of the simulation's data files, e.g. ``pd.read_csv(cx.data("cities.csv"))``.

    Works at the top level of the file and in setup, step, done and summary. A name the simulation doesn't have
    raises FileNotFoundError, which lists the files it has (``cx.data_files()``). The files are read-only.
    """
    files = _current()
    if files is None:
        if not isinstance(name, str):
            raise TypeError(f"cx.data() takes a file name (text), got {type(name).__name__}")
        error = FileNotFoundError(
            f"no data file named {name[:200]!r}: data files are there only while Chaox runs a simulation "
            "(chaox run sim.py reads them from data/ next to sim.py)"
        )
        error.chaox_data_file = name[:200]  # type: ignore[attr-defined]
        raise error
    return files.path(name)


def data_files() -> list[str]:
    """The names of the simulation's data files, sorted; [] when it has none."""
    files = _current()
    return [] if files is None else list(files.names)
