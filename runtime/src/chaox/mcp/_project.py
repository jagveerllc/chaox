"""The project directory (default ``./.chaox``): runs and saved simulations, as files.

```text
.chaox/runs/<run id>/            a recording (C4), as `chaox run` writes it, plus mcp.json (how the server ran it)
.chaox/sweeps/<sweep id>/        sweep.json (spec, status, its runs and their numbers), results.csv, points.csv
.chaox/simulations/<id>/         meta.json, sim.py (the current version), README.md, versions/<n>/sim.py,
                                 data/ (the current version's data files), versions/<n>/data/ (a locked version's)
```

`chaox run` writes to the same runs directory, so `get_run` reads those runs too. Runs write into their own
directories (user code runs there), so nothing below `runs/` or `simulations/` is read or written through a
symbolic link: a link there could point anywhere on the machine.

Data files (C16) belong to versions: the current version's are in ``data/``, and locking a version (a save with
``new_version``) copies them to ``versions/<n>/data/``, so the next version starts with the same files and the
locked one keeps its own. A run of a version gets its directory as ``data_dir``. Files are written read-only
(mode 0444) and replaced atomically, so a run reading a file sees the old one or the new one.
"""

from __future__ import annotations

import codecs
import hashlib
import os
import re
import secrets
import stat
import threading
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

from .._data import valid_name
from .._files import LinkRefused, refuse_links, write_bytes, write_json, write_text
from .._results import read_json
from .._values import now
from ._content import imported_packages

__all__ = [
    "MAX_NOTES",
    "DataLimit",
    "NotFound",
    "Project",
    "normalize_notes",
    "read_file",
    "text_head",
]

RUN_ID = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$")
SIMULATION_ID = re.compile(r"^[a-z0-9][a-z0-9-]{0,127}$")
MAX_FILE_BYTES = 1024 * 1024  # a simulation's code (256 KB) or readme (100 KB), with room
MAX_NOTES = 2000  # characters of a version's notes, as on a Chaox server


def normalize_notes(notes: str | None) -> str | None:
    """Version notes as a Chaox server stores them: line endings as \\n, other control characters but tabs removed,
    stripped, and None when nothing is left. More than MAX_NOTES characters is a ValueError."""
    if notes is None:
        return None
    text = notes.replace("\r\n", "\n").replace("\r", "\n")
    text = "".join(c for c in text if c in "\n\t" or not _is_control(c)).strip()
    if len(text) > MAX_NOTES:
        raise ValueError(f"notes may be at most {MAX_NOTES} characters.")
    return text or None


def _is_control(c: str) -> bool:
    # .NET's char.IsControl: C0, DEL and C1.
    return ord(c) < 0x20 or 0x7F <= ord(c) <= 0x9F


class NotFound(LookupError):
    """No such run, simulation or version."""


class DataLimit(Exception):
    """A version would have more data files, or more bytes of them, than the server allows."""

    def __init__(self, message: str, limit: str, maximum: int):
        super().__init__(message)
        self.limit = limit
        self.maximum = maximum


# A data file's preview (get_simulation): its first lines, at most this many bytes.
PREVIEW_LINES = 20
PREVIEW_BYTES = 2048
# Not through a link, and never waiting on a FIFO that took a file's place.
_READ_FLAGS = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0)


def text_head(data: bytes, cut: bool) -> str | None:
    """``data`` (the start of a file) as text: when it is UTF-8 without a NUL byte. ``cut`` says the file goes
    on, so a character cut short at the end is dropped. None for anything else (a binary file)."""
    if b"\x00" in data:
        return None
    try:
        return codecs.getincrementaldecoder("utf-8")().decode(data, final=not cut)
    except UnicodeDecodeError:
        return None


def _preview(text: str) -> str:
    """The first PREVIEW_LINES lines of text (lines end at \\n, which is kept)."""
    end = -1
    for _ in range(PREVIEW_LINES):
        end = text.find("\n", end + 1)
        if end < 0:
            return text
    return text[: end + 1]


def _read_head(path: Path, size: int) -> bytes:
    with os.fdopen(os.open(path, _READ_FLAGS), "rb") as handle:
        if not stat.S_ISREG(os.fstat(handle.fileno()).st_mode):
            raise LinkRefused(f"{path} isn't a regular file")
        return handle.read(size)


def _sha256(path: Path) -> tuple[int, str]:
    with os.fdopen(os.open(path, _READ_FLAGS), "rb") as handle:
        if not stat.S_ISREG(os.fstat(handle.fileno()).st_mode):
            raise LinkRefused(f"{path} isn't a regular file")
        digest, size = hashlib.sha256(), 0
        while chunk := handle.read(1024 * 1024):
            digest.update(chunk)
            size += len(chunk)
    return size, digest.hexdigest()


def read_file(base: Path, *parts: str) -> str | None:
    """A text file below ``base`` (at most 1 MB, no symbolic link on the way), or None when there's none."""
    try:
        path = refuse_links(base, *parts)
        flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0)
        with os.fdopen(os.open(path, flags), "rb") as handle:
            data = handle.read(MAX_FILE_BYTES + 1)
    except (OSError, ValueError):
        return None
    if len(data) > MAX_FILE_BYTES:
        return None
    return data.decode("utf-8", "replace")


def _slug(name: str) -> str:
    slug = re.sub(r"[^a-z0-9]+", "-", name.lower()).strip("-")[:40].strip("-")
    return slug or "simulation"


class Project:
    def __init__(self, root: Path):
        self.root = root
        self.runs = root / "runs"
        self.sweeps = root / "sweeps"
        self.simulations = root / "simulations"
        self._lock = threading.Lock()
        # sha256 of data files by (path, size, mtime, inode): files are replaced, never changed in place.
        self._digests: dict[tuple[str, int, int, int], str] = {}

    # --- Runs ---

    def new_run(self, stem: str) -> tuple[str, Path]:
        """A new, empty run directory named like `chaox run`'s: ``<UTC yyyymmdd-HHMMSS>-<stem>``."""
        return self._new_dir(self.runs, stem)

    def new_sweep(self, stem: str) -> tuple[str, Path]:
        """A new, empty sweep directory, named like a run's."""
        return self._new_dir(self.sweeps, stem)

    def _new_dir(self, parent: Path, stem: str) -> tuple[str, Path]:
        refuse_links(parent)
        parent.mkdir(parents=True, exist_ok=True)
        stamp = datetime.now(UTC).strftime("%Y%m%d-%H%M%S")
        base = f"{stamp}-{_slug(stem)}"
        with self._lock:
            item_id, n = base, 2
            while True:
                try:
                    (parent / item_id).mkdir()
                    return item_id, parent / item_id
                except FileExistsError:
                    item_id = f"{base}-{n}"
                    n += 1

    def sweep_dir(self, sweep_id: str) -> Path:
        """The directory of an existing sweep; NotFound for an unknown or malformed id."""
        if not isinstance(sweep_id, str) or not RUN_ID.match(sweep_id) or ".." in sweep_id:
            raise NotFound(f"No sweep with id {sweep_id!r}.")
        if self.sweeps.is_symlink():
            raise NotFound(f"No sweep with id {sweep_id!r} ({self.sweeps} is a symbolic link).")
        path = self.sweeps / sweep_id
        if path.is_symlink() or not (path / "sweep.json").is_file() or (path / "sweep.json").is_symlink():
            raise NotFound(f"No sweep with id {sweep_id!r}.")
        return path

    def run_dir(self, run_id: str) -> Path:
        """The directory of an existing run; NotFound for an unknown or malformed id."""
        if not isinstance(run_id, str) or not RUN_ID.match(run_id) or ".." in run_id:
            raise NotFound(f"No run with id {run_id!r}.")
        if self.runs.is_symlink():
            raise NotFound(f"No run with id {run_id!r} ({self.runs} is a symbolic link).")
        path = self.runs / run_id
        if path.is_symlink() or not path.is_dir():
            raise NotFound(f"No run with id {run_id!r}.")
        if not ((path / "run.json").is_file() or (path / "mcp.json").is_file()):
            raise NotFound(f"No run with id {run_id!r} (its directory has no run.json).")
        return path

    # --- Simulations ---

    def _sim_dir(self, simulation_id: str) -> Path:
        if not isinstance(simulation_id, str) or not SIMULATION_ID.match(simulation_id):
            raise NotFound(f"No simulation with id {simulation_id!r}.")
        try:
            path = refuse_links(self.simulations, simulation_id, "meta.json").parent
        except PermissionError as exc:
            raise NotFound(f"No simulation with id {simulation_id!r} ({exc}).")
        if not (path / "meta.json").is_file():
            raise NotFound(f"No simulation with id {simulation_id!r}.")
        return path

    def _meta(self, simulation_id: str) -> tuple[Path, dict[str, Any]]:
        path = self._sim_dir(simulation_id)
        meta = read_json(path / "meta.json")
        if not isinstance(meta, dict) or not isinstance(meta.get("versions"), list):
            raise NotFound(f"Simulation {simulation_id!r} is damaged: its meta.json can't be read.")
        return path, meta

    def save_simulation(
        self,
        code: str,
        name: str,
        description: str | None,
        readme: str | None,
        simulation_id: str | None,
        new_version: bool,
        notes: str | None = None,
    ) -> tuple[str, int]:
        """Creates a simulation (version 1), replaces its current version's code, or adds a version: locks the
        current one, with ``notes`` on it (``normalize_notes``), and saves the code as the next."""
        stamp = now()
        digest = hashlib.sha256(code.encode("utf-8")).hexdigest()
        with self._lock:
            if simulation_id is None:
                refuse_links(self.simulations)
                self.simulations.mkdir(parents=True, exist_ok=True)
                while True:
                    simulation_id = f"{_slug(name)}-{secrets.token_hex(2)}"
                    path = self.simulations / simulation_id
                    try:
                        path.mkdir()
                        break
                    except FileExistsError:
                        continue
                meta: dict[str, Any] = {"id": simulation_id, "created_at": stamp, "version": 1, "versions": []}
                version = 1
                meta["versions"].append({"version": 1, "locked": False, "created_at": stamp})
            else:
                path, meta = self._meta(simulation_id)
                version = int(meta.get("version", len(meta["versions"])))
                if new_version:
                    # The locked version keeps its data files; the next one starts with the same files.
                    self._copy_data(refuse_links(path, "data"), path, "versions", str(version), "data")
                    for entry in meta["versions"]:
                        if entry.get("version") == version:
                            entry["locked"] = True
                            entry["notes"] = normalize_notes(notes)
                    version += 1
                    meta["versions"].append({"version": version, "locked": False, "created_at": stamp})
            for entry in meta["versions"]:
                if entry.get("version") == version:
                    entry.update(updated_at=stamp, code_sha256=digest)
            meta.update(
                id=simulation_id,
                name=name,
                description=description if description is not None else meta.get("description"),
                version=version,
                updated_at=stamp,
            )
            refuse_links(path, "versions", str(version), "sim.py")
            refuse_links(path, "sim.py")
            refuse_links(path, "README.md")
            (path / "versions" / str(version)).mkdir(parents=True, exist_ok=True)
            write_text(path / "versions" / str(version) / "sim.py", code)
            write_text(path / "sim.py", code)
            if readme is not None:
                write_text(path / "README.md", readme)
            write_json(path / "meta.json", meta)
        return simulation_id, version

    def list_simulations(
        self,
        query: str | None,
        limit: int,
        packages: list[str] | None = None,
        has_data_files: bool | None = None,
    ) -> list[dict[str, Any]]:
        """Saved simulations whose name or description has every word of ``query``, most recently updated first.
        ``packages`` and ``has_data_files`` filter by the version a gallery shows (``shown_version``): the
        simulations whose code there imports every one of ``packages``, and that have data files there (or none)."""
        words = re.findall(r"\w+", (query or "").lower())
        found = []
        if refuse_links(self.simulations).is_dir():
            for path in self.simulations.iterdir():
                if not SIMULATION_ID.match(path.name) or path.is_symlink():
                    continue
                meta = read_json(path / "meta.json")
                if not isinstance(meta, dict):
                    continue
                text = f"{meta.get('name', '')} {meta.get('description') or ''}".lower()
                if all(word in text for word in words) and self._shown_matches(path, meta, packages, has_data_files):
                    found.append(meta)
        found.sort(key=lambda m: (str(m.get("updated_at", "")), str(m.get("id"))), reverse=True)
        return [
            {
                "id": meta.get("id", ""),
                "name": str(meta.get("name", "")),
                "description": meta.get("description"),
                "public": False,
                "workspace": None,
                "updated_at": meta.get("updated_at"),
                "url": None,
                "thumbnail_url": None,
            }
            for meta in found[:limit]
        ]

    @staticmethod
    def shown_version(meta: dict[str, Any]) -> int:
        """The version a gallery shows, as a Chaox server's does: the latest locked one, else the current one."""
        locked = [
            e["version"]
            for e in meta["versions"]
            if isinstance(e, dict) and e.get("locked") and isinstance(e.get("version"), int)
        ]
        return max(locked) if locked else int(meta.get("version", 1))

    def _shown_matches(
        self, path: Path, meta: dict[str, Any], packages: list[str] | None, has_data_files: bool | None
    ) -> bool:
        if not packages and has_data_files is None:
            return True
        try:
            version = self.shown_version(meta)
            if has_data_files is not None and bool(self._list(self._data_path(path, meta, version))) != has_data_files:
                return False
            if packages:
                code = read_file(path, "versions", str(version), "sim.py")
                if code is None or not set(packages) <= set(imported_packages(code)):
                    return False
        except (OSError, TypeError, ValueError, KeyError):  # damaged, or a link (refused): it can't be told
            return False
        return True

    @staticmethod
    def _known_version(simulation_id: str, meta: dict[str, Any], version: int | None) -> int:
        """The version asked for (default: the current one); NotFound when the simulation has no such version."""
        version = int(meta.get("version", 1)) if version is None else version
        if not any(entry.get("version") == version for entry in meta["versions"]):
            known = ", ".join(str(e.get("version")) for e in meta["versions"])
            raise NotFound(f"Simulation {simulation_id!r} has no version {version} (versions: {known}).")
        return version

    def get_simulation(self, simulation_id: str, version: int | None) -> dict[str, Any]:
        """The simulation's metadata, code and readme at a version (default: the current one)."""
        path, meta = self._meta(simulation_id)
        version = self._known_version(simulation_id, meta, version)
        code = read_file(path, "versions", str(version), "sim.py")
        if code is None:
            raise NotFound(f"Simulation {simulation_id!r} version {version} has no code (or it isn't a plain file).")
        readme = read_file(path, "README.md")
        return {
            "id": simulation_id,
            "name": str(meta.get("name", "")),
            "description": meta.get("description"),
            "readme": readme,
            "code": code,
            "version": version,
            "versions": [
                {
                    "version": e["version"],
                    "locked": bool(e.get("locked")),
                    "created_at": e.get("created_at"),
                    "notes": e.get("notes") if isinstance(e.get("notes"), str) else None,
                }
                for e in meta["versions"]
                if isinstance(e.get("version"), int)
            ],
            "public": False,
            "workspace": None,
            "url": None,
        }

    # --- Data files (C16) ---

    @staticmethod
    def _data_path(path: Path, meta: dict[str, Any], version: int) -> Path:
        """Where a version's data files are: data/ for the current version, versions/<n>/data/ for a locked one."""
        if version == int(meta.get("version", 1)):
            return refuse_links(path, "data")
        return refuse_links(path, "versions", str(version), "data")

    def data_dir(self, simulation_id: str, version: int | None) -> Path | None:
        """The directory a run of that version (default: the current one) gets as data_dir; None when it has no
        data files."""
        path, meta = self._meta(simulation_id)
        directory = self._data_path(path, meta, self._known_version(simulation_id, meta, version))
        return directory if directory.is_dir() and self._list(directory) else None

    def data_files(self, simulation_id: str, version: int | None, *, previews: bool = False) -> list[dict[str, Any]]:
        """A version's data files (DataFile JSON, sorted by name), with a preview of each text file if asked."""
        path, meta = self._meta(simulation_id)
        directory = self._data_path(path, meta, self._known_version(simulation_id, meta, version))
        return self._data_files(directory, previews=previews)

    @staticmethod
    def _list(directory: Path) -> list[str]:
        """The data files' names in a directory: regular files (not links) whose names follow the rule."""
        if not directory.is_dir():
            return []
        with os.scandir(directory) as entries:
            return sorted(e.name for e in entries if valid_name(e.name) and e.is_file(follow_symlinks=False))

    def _data_files(self, directory: Path, *, previews: bool = False) -> list[dict[str, Any]]:
        files = []
        for name in self._list(directory):
            path = directory / name
            info = os.lstat(path)
            key = (str(path), info.st_size, info.st_mtime_ns, info.st_ino)
            digest = self._digests.get(key)
            size = info.st_size
            if digest is None:
                size, digest = _sha256(path)
                if size == info.st_size:
                    self._digests[key] = digest
            entry: dict[str, Any] = {
                "name": name,
                "size": size,
                "sha256": digest,
                "uploaded_at": datetime.fromtimestamp(info.st_mtime, UTC).strftime("%Y-%m-%dT%H:%M:%SZ"),
            }
            if previews:
                head = _read_head(path, PREVIEW_BYTES)
                text = text_head(head, cut=size > len(head))
                if text is not None:
                    entry["preview"] = _preview(text)
            files.append(entry)
        return files

    @staticmethod
    def _missing(simulation_id: str, version: int, name: str, files: list[dict[str, Any]]) -> NotFound:
        have = f"data files: {', '.join(f['name'] for f in files)}" if files else "it has no data files"
        return NotFound(f"Simulation {simulation_id!r} version {version} has no data file {name!r} ({have}).")

    def put_data_file(
        self, simulation_id: str, name: str, data: bytes, *, max_files: int, max_bytes: int
    ) -> tuple[int, dict[str, Any], list[dict[str, Any]]]:
        """Creates or replaces a data file of the current version: (version, the file, every file)."""
        with self._lock:
            path, meta = self._meta(simulation_id)
            version = int(meta.get("version", 1))
            directory = refuse_links(path, "data")
            directory.mkdir(exist_ok=True)
            target = refuse_links(directory, name)
            others = [f for f in self._data_files(directory) if f["name"] != name]
            if len(others) >= max_files:
                raise DataLimit(
                    f"Simulation {simulation_id!r} has {len(others)} data files, the most a version may have "
                    f"({max_files}); delete one first.",
                    "max_data_files",
                    max_files,
                )
            total = sum(f["size"] for f in others) + len(data)
            if total > max_bytes:
                raise DataLimit(
                    f"With this file, simulation {simulation_id!r}'s data files would hold {total} bytes; a version "
                    f"may hold at most {max_bytes}.",
                    "max_data_bytes",
                    max_bytes,
                )
            write_bytes(target, data, read_only=True)
            stamp = now()
            for entry in meta["versions"]:
                if entry.get("version") == version:
                    entry["updated_at"] = stamp
            meta["updated_at"] = stamp
            write_json(path / "meta.json", meta)
            files = self._data_files(directory)
        return version, next(f for f in files if f["name"] == name), files

    def delete_data_file(self, simulation_id: str, name: str) -> tuple[int, list[dict[str, Any]]]:
        """Deletes a data file of the current version: (version, the files left)."""
        with self._lock:
            path, meta = self._meta(simulation_id)
            version = int(meta.get("version", 1))
            directory = refuse_links(path, "data")
            files = self._data_files(directory)
            if name not in [f["name"] for f in files]:
                raise self._missing(simulation_id, version, name, files)
            os.unlink(refuse_links(directory, name))
            stamp = now()
            for entry in meta["versions"]:
                if entry.get("version") == version:
                    entry["updated_at"] = stamp
            meta["updated_at"] = stamp
            write_json(path / "meta.json", meta)
            return version, self._data_files(directory)

    def read_data_file(self, simulation_id: str, name: str, version: int | None, max_bytes: int) -> dict[str, Any]:
        """A data file's start (as text, when it is text), its size and sha256, and its path."""
        path, meta = self._meta(simulation_id)
        version = self._known_version(simulation_id, meta, version)
        directory = self._data_path(path, meta, version)
        files = self._data_files(directory)
        entry = next((f for f in files if f["name"] == name), None)
        if entry is None:
            raise self._missing(simulation_id, version, name, files)
        file_path = directory / name
        head = _read_head(file_path, max_bytes)
        result: dict[str, Any] = {
            "name": name,
            "size": entry["size"],
            "sha256": entry["sha256"],
            "truncated": entry["size"] > max_bytes,
        }
        text = text_head(head, cut=entry["size"] > len(head))
        if text is not None:
            result["text"] = text
        result["path"] = str(file_path.resolve())
        return result

    def _copy_data(self, source: Path, base: Path, *parts: str) -> None:
        """Copies the data files in ``source`` to ``base/parts...`` (a locked version's own copy)."""
        names = self._list(source)
        if not names:
            return
        target = refuse_links(base, *parts)
        target.mkdir(parents=True, exist_ok=True)
        for name in names:
            with os.fdopen(os.open(source / name, _READ_FLAGS), "rb") as handle:
                if not stat.S_ISREG(os.fstat(handle.fileno()).st_mode):
                    continue
                data = handle.read()
            write_bytes(refuse_links(target, name), data, read_only=True)
