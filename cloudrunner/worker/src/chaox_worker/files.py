"""Reading what the simulation process wrote, without following its tricks.

The simulation runs as the worker's user and can replace any file or directory it wrote with a symbolic link (to
``/proc/1/environ``, say), a FIFO or a device. Everything here is opened relative to directory descriptors the
worker took before the simulation started, with ``O_NOFOLLOW`` (and ``O_NONBLOCK``, so a FIFO can't block the
open), and accepted only when ``fstat`` on the descriptor says it is a regular file. Sizes come from that
``fstat``, and reads stop there.
"""

from __future__ import annotations

import io
import os
import re
import stat
from dataclasses import dataclass

# The C4 files a recording may contain (llm.jsonl when it called a model, C18), uploaded in this order: run.json
# last, because it commits the recording.
TOP_FILES = ("sim.py", "metrics.csv", "logs.jsonl", "llm.jsonl")
FRAME_NAME = re.compile(r"[0-9]{6}\.cxf\.gz")
RUN_JSON = "run.json"
# The most one file may hold, as the cloudrunner enforces it (internal/runs/recording.go). The others count towards
# the run's whole output only.
FILE_LIMITS = {RUN_JSON: 4 << 20, "sim.py": 1 << 20}
FRAME_FILE_LIMIT = 64 << 20

_FILE_FLAGS = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0) | getattr(os, "O_CLOEXEC", 0)
_DIR_FLAGS = os.O_RDONLY | getattr(os, "O_DIRECTORY", 0) | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_CLOEXEC", 0)


class NotRegular(OSError):
    """The path is a symbolic link, FIFO, device or directory, not a regular file."""


def file_limit(name: str) -> int | None:
    """The cap on one recording file ("frames/000000.cxf.gz" by its path), or None."""
    return FRAME_FILE_LIMIT if name.startswith("frames/") else FILE_LIMITS.get(name)


def open_dir(name: str, dir_fd: int | None = None) -> int:
    """A directory's descriptor; refuses a symbolic link."""
    return os.open(name, _DIR_FLAGS, dir_fd=dir_fd)


@dataclass
class OpenFile:
    """A regular file opened safely, with its size at open time."""

    name: str
    fd: int
    size: int

    def reader(self) -> LimitedReader:
        return LimitedReader(self.fd, self.size)

    def read_all(self) -> bytes:
        return self.reader().read()

    def close(self) -> None:
        try:
            os.close(self.fd)
        except OSError:
            pass


def open_regular(name: str, dir_fd: int, max_size: int | None = None) -> OpenFile:
    """Opens name under dir_fd if it is a regular file (no symbolic link, FIFO or device), at most max_size bytes."""
    fd = os.open(name, _FILE_FLAGS, dir_fd=dir_fd)
    try:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode):
            raise NotRegular(f"{name} is not a regular file")
        if max_size is not None and st.st_size > max_size:
            raise NotRegular(f"{name} is larger than {max_size} bytes")
        return OpenFile(name, fd, st.st_size)
    except BaseException:
        os.close(fd)
        raise


class LimitedReader(io.RawIOBase):
    """Reads at most ``size`` bytes of a descriptor from its start, however the file changes meanwhile."""

    def __init__(self, fd: int, size: int) -> None:
        self._fd, self._size, self._pos = fd, size, 0

    def readable(self) -> bool:
        return True

    def seekable(self) -> bool:
        return True

    def seek(self, offset: int, whence: int = 0) -> int:
        if offset != 0 or whence != 0:
            raise io.UnsupportedOperation("only seek(0)")
        self._pos = 0
        return 0

    def readinto(self, b) -> int:  # type: ignore[no-untyped-def]
        want = min(len(b), self._size - self._pos)
        if want <= 0:
            return 0
        data = os.pread(self._fd, want, self._pos)
        n = len(data)
        b[:n] = data
        self._pos += n
        return n

    def read(self, size: int = -1) -> bytes:
        remaining = self._size - self._pos
        n = remaining if size is None or size < 0 else min(size, remaining)
        if n <= 0:
            return b""
        data = os.pread(self._fd, n, self._pos)
        self._pos += len(data)
        return data


def recording_files(out_fd: int) -> list[OpenFile]:
    """The C4 files under out_fd, each opened safely, run.json last. Anything else (and any file that isn't a regular
    file) is left behind. The caller closes them."""
    files: list[OpenFile] = []
    names = set(os.listdir(out_fd))
    try:
        for name in TOP_FILES:
            if name in names:
                files.append(open_regular(name, out_fd))
        if "frames" in names:
            frames_fd = open_dir("frames", out_fd)
            try:
                for name in sorted(os.listdir(frames_fd)):
                    if FRAME_NAME.fullmatch(name):
                        f = open_regular(name, frames_fd)
                        f.name = f"frames/{name}"
                        files.append(f)
            finally:
                os.close(frames_fd)
        files.append(open_regular(RUN_JSON, out_fd))
    except BaseException:
        for f in files:
            f.close()
        raise
    return files
