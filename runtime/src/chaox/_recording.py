"""Recordings (C4): a run directory with run.json, sim.py, metrics.csv, logs.jsonl and CXF frame chunks, plus
llm.jsonl when the run called a language model (C18).

A CXF chunk is ``gzip("CXF1" + uint32 LE header length + header JSON + zero padding to 8 + blob)``. The header
is ``{"frames": [C3 frame, ...], "buffers": [{"offset", "length"}, ...]}``; offsets are relative to the blob
start and 8-byte aligned. The gzip stream is deterministic (no mtime, no file name, OS byte 255).
"""

from __future__ import annotations

import csv
import functools
import importlib.metadata
import importlib.util
import io
import json
import math
import platform
import re
import struct
import sys
import zlib
from collections.abc import Iterable, Iterator, Sequence
from dataclasses import dataclass, field
from pathlib import Path, PureWindowsPath
from typing import Any, TextIO

import numpy as np

from ._channels import clean_text
from ._inspect import SUPPORTED_PACKAGES
from ._metrics import verified_rows
from ._session import Frame
from ._version import __version__

__all__ = [
    "FORMAT",
    "MAGIC",
    "Recording",
    "decode_chunk",
    "encode_chunk",
    "frame_bytes",
    "gzip_bytes",
    "pinned_packages",
    "plan_chunks",
    "read_run",
    "runtime_versions",
]

FORMAT = "chaox-run/1"
# The source is always stored as sim.py; run.json's filename is the name tracebacks used.
SOURCE_FILE = "sim.py"
LLM_FILE = "llm.jsonl"
# The files a recording may hold.
RECORDING_FILE = re.compile(r"^(?:run\.json|metrics\.csv|logs\.jsonl|llm\.jsonl|sim\.py|frames/[0-9]{6}\.cxf\.gz)$")
METRICS_HEADER = "step,t,name,value\n"
MAGIC = b"CXF1"
CHUNK_FRAMES = 100
CHUNK_BYTES = 8 * 1024 * 1024
MAX_CHUNK_BYTES = 128 * 1024 * 1024  # Match the player decoder.
# The most one recorded frame may hold: its chunk must stay below MAX_CHUNK_BYTES, and below the 64 MiB a server run
# may upload as one file even when the data doesn't compress.
MAX_FRAME_BYTES = 64_000_000
GZIP_LEVEL = 6
# The order packages appear in run.json.
PACKAGE_ORDER = ("numpy", "scipy", "pandas", "networkx", "simpy", "mesa")


def clean_json(obj: Any, depth: int = 0) -> Any:
    """obj as plain JSON that can always be written: NaN and infinity become null, invalid Unicode is escaped,
    integers beyond 64 bits become floats, numpy values become Python ones and anything else becomes text."""
    if obj is None or isinstance(obj, bool):
        return obj
    if isinstance(obj, str):
        return clean_text(obj)
    if isinstance(obj, np.generic):
        return clean_json(obj.item(), depth)
    if isinstance(obj, int):
        if -(2**63) <= obj < 2**63:
            return obj
        try:
            obj = float(obj)
        except OverflowError:
            return None
    if isinstance(obj, float):
        return obj if math.isfinite(obj) else None
    if depth > 50:
        return None
    if isinstance(obj, dict):
        out = {}
        for key, value in obj.items():
            try:
                text = clean_text(key if isinstance(key, str) else str(key))
            except ValueError:
                text = "?"
            out[text] = clean_json(value, depth + 1)
        return out
    if isinstance(obj, (list, tuple)):
        return [clean_json(item, depth + 1) for item in obj]
    try:
        return clean_text(str(obj))
    except Exception:  # an object whose __str__ fails
        return None


def _json(obj: Any, indent: int | None = None) -> str:
    """JSON text that encodes as UTF-8; values JSON can't hold are cleaned first (see clean_json)."""
    separators = (",", ": ") if indent else (",", ":")
    try:
        text = json.dumps(obj, ensure_ascii=False, separators=separators, indent=indent, allow_nan=False)
        text.encode("utf-8")
        return text
    except (ValueError, TypeError, UnicodeEncodeError, RecursionError):
        return json.dumps(clean_json(obj), ensure_ascii=False, separators=separators, indent=indent, allow_nan=False)


def _pad8(n: int) -> int:
    return (n + 7) & ~7


def gzip_bytes(data: bytes, level: int = GZIP_LEVEL) -> bytes:
    """gzip with a fixed header (mtime 0, no name, OS unknown), so equal input gives equal bytes."""
    compressor = zlib.compressobj(level, zlib.DEFLATED, -zlib.MAX_WBITS, 9)
    body = compressor.compress(data) + compressor.flush()
    xfl = 2 if level == 9 else 4 if level == 1 else 0
    header = b"\x1f\x8b\x08\x00" + struct.pack("<I", 0) + bytes([xfl, 255])
    return header + body + struct.pack("<II", zlib.crc32(data) & 0xFFFFFFFF, len(data) & 0xFFFFFFFF)


def _arrays(frame: Frame) -> dict[int, np.ndarray]:
    """A frame's arrays, each once."""
    found = (item for payload in frame.channels.values() for item in payload.values() if isinstance(item, np.ndarray))
    return {id(item): item for item in found}


def frame_bytes(frame: Frame, before: Frame | None = None) -> tuple[int, int]:
    """About how many bytes a frame adds to a recording, and to its chunk's blob (what the ~8 MB chunk size refers to).
    The arrays that it shares with the frame before it in the chunk are there already."""
    old = {} if before is None else _arrays(before)
    new = [item.nbytes for key, item in _arrays(frame).items() if key not in old]
    texts = sum(_other_bytes(payload) for payload in frame.channels.values())
    return sum(new) + texts, sum(_pad8(n) for n in new)


def _other_bytes(payload: dict[str, Any]) -> int:
    """About how many bytes a channel payload takes besides its arrays: its texts, numbers and value."""
    total = 0
    for key, item in payload.items():
        if isinstance(item, np.ndarray):
            continue
        if isinstance(item, str):
            total += len(item) + 3
        elif isinstance(item, list):
            total += sum(len(x) + 3 if isinstance(x, str) else 8 for x in item)
        elif key == "value" and payload.get("kind") == "value":
            total += len(_json(item))
        else:
            total += 8
    return total


def plan_chunks(frames: Sequence[Frame]) -> list[list[Frame]]:
    """Frames grouped into chunks: at most 100 frames, and about 8 MB of array data unless one frame is bigger."""
    chunks: list[list[Frame]] = []
    current: list[Frame] = []
    size = 0
    for frame in frames:
        nbytes = frame_bytes(frame, current[-1] if current else None)[1]
        if current and (len(current) >= CHUNK_FRAMES or size + nbytes > CHUNK_BYTES):
            chunks.append(current)
            current, size, nbytes = [], 0, frame_bytes(frame)[1]
        current.append(frame)
        size += nbytes
    if current:
        chunks.append(current)
    return chunks


def encode_chunk(frames: Iterable[Frame], *, compress: bool = True) -> bytes:
    """One CXF chunk of recorded frames (without their metrics and logs, which have their own files)."""
    frames = list(frames)  # which keeps their arrays, and so the ids of these
    buffers: list[bytes] = []
    stored: dict[int, int] = {}
    headers = [frame._encode_into(buffers, stored, False) for frame in frames]
    layout = []
    offset = 0
    for buf in buffers:
        layout.append({"offset": offset, "length": len(buf)})
        offset = _pad8(offset + len(buf))
    header = _json({"frames": headers, "buffers": layout}).encode("utf-8")
    start = 8 + len(header)
    parts = [MAGIC, struct.pack("<I", len(header)), header, b"\x00" * (_pad8(start) - start)]
    for buf in buffers:
        parts.append(buf)
        parts.append(b"\x00" * (_pad8(len(buf)) - len(buf)))
    raw = b"".join(parts)
    return gzip_bytes(raw) if compress else raw


def decode_chunk(data: bytes) -> list[Frame]:
    """The frames of a CXF chunk (gzipped or not), with numpy arrays viewing the chunk's data."""
    if data[:2] == b"\x1f\x8b":
        decoder = zlib.decompressobj(16 + zlib.MAX_WBITS)
        data = decoder.decompress(data, MAX_CHUNK_BYTES + 1)
        if not decoder.eof or decoder.unused_data:
            raise ValueError("incomplete, oversized or trailing data in compressed CXF chunk")
    if len(data) > MAX_CHUNK_BYTES:
        raise ValueError("oversized CXF chunk")
    if data[:4] != MAGIC:
        raise ValueError("not a CXF chunk (no CXF1 magic)")
    if len(data) < 8:
        raise ValueError("truncated CXF header")
    (length,) = struct.unpack_from("<I", data, 4)
    if 8 + length > len(data):
        raise ValueError("truncated CXF header")
    header = json.loads(data[8 : 8 + length].decode("utf-8"))
    blob = memoryview(data)[_pad8(8 + length) :]
    buffers = [blob[b["offset"] : b["offset"] + b["length"]] for b in header["buffers"]]
    return [Frame.decode(frame, buffers) for frame in header["frames"]]


@functools.cache
def pinned_packages() -> dict[str, Any] | None:
    """packages.json (C7): the Pyodide release and package versions this chaox release supports."""
    candidates = [Path(__file__).with_name("packages.json"), Path(__file__).resolve().parents[2] / "packages.json"]
    for path in candidates:
        try:
            return json.loads(path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            continue
    return None


_found_versions: dict[str, str] = {}


def _package_versions() -> dict[str, str]:
    """Versions of the supported packages that are importable now. Found ones are remembered; missing ones
    are looked for again next time (in Pyodide a package becomes importable once it's loaded)."""
    for name in PACKAGE_ORDER:
        if name in _found_versions or name not in SUPPORTED_PACKAGES:
            continue
        module = sys.modules.get(name)
        if module is None:
            try:
                if importlib.util.find_spec(name) is None:
                    continue
            except (ImportError, ValueError):
                continue
        try:
            _found_versions[name] = importlib.metadata.version(name)
        except importlib.metadata.PackageNotFoundError:
            version = getattr(module, "__version__", None)
            if isinstance(version, str):
                _found_versions[name] = version
    return {name: _found_versions[name] for name in PACKAGE_ORDER if name in _found_versions}


def runtime_versions() -> dict[str, Any]:
    """The versions a recording carries: chaox, Python, platform and the importable supported packages."""
    return {
        "chaox": __version__,
        "python": platform.python_version(),
        "platform": sys.platform,
        "packages": _package_versions(),
    }


def metrics_csv(rows: Iterable[tuple[int, float, str, float | None]]) -> str:
    """metrics.csv text: ``step,t,name,value`` with an empty value for missing ones."""
    out = io.StringIO()
    out.write(METRICS_HEADER)
    _write_rows(out, rows)
    return out.getvalue()


def _write_rows(out: TextIO, rows: Iterable[tuple[int, float, str, float | None]]) -> None:
    writer = csv.writer(out, lineterminator="\n")
    # With LF as the terminator csv.writer does not quote a bare CR, but readers treat it as a line break.
    quoted = csv.writer(out, lineterminator="\n", quoting=csv.QUOTE_ALL)
    for step, t, name, value in rows:
        (quoted if "\r" in name else writer).writerow((step, repr(t), name, "" if value is None else repr(value)))


def logs_jsonl(entries: Iterable[dict[str, Any]]) -> str:
    return "".join(_json(entry) + "\n" for entry in entries)


def _member(root: Path, name: str) -> Path:
    """Resolve a portable recording-relative file name, never a symlink or a special file."""
    if not isinstance(name, str) or "\\" in name or "\x00" in name or PureWindowsPath(name).anchor:
        raise ValueError("invalid recording file name")
    path = root
    for part in name.split("/"):
        if part in ("", ".", ".."):
            raise ValueError("invalid recording file name")
        path /= part
        if path.is_symlink():
            raise ValueError("symlink in recording file name")
    if path.exists() and not path.is_file():
        raise ValueError("not a regular recording file")
    return path


def _chunk(root: Path, name: str) -> bytes:
    # Leave space for gzip framing around a poorly compressible chunk.
    cap = MAX_CHUNK_BYTES + 1024 * 1024
    with _member(root, name).open("rb") as f:
        data = f.read(cap + 1)
    if len(data) > cap:
        raise ValueError("oversized CXF chunk")
    return data


class ChunkWriter:
    """Writes frames/NNNNNN.cxf.gz chunks and the rows of metrics.csv into a recording directory, piece by piece (so
    a run can stream them, and its end has little left to write). Starting removes an earlier recording in the same
    directory (its chunks, run.json, metrics.csv, logs.jsonl and sim.py), so a run that stops early never leaves a
    stale run.json behind."""

    def __init__(self, directory: str | Path):
        self.root = Path(directory)
        frames_dir = self.root / "frames"
        if frames_dir.is_symlink():
            raise ValueError("symlink in recording frames directory")
        frames_dir.mkdir(parents=True, exist_ok=True)
        for stale in frames_dir.glob("*.cxf.gz"):
            stale.unlink()
        for name in ("run.json", "metrics.csv", "logs.jsonl", LLM_FILE, SOURCE_FILE):
            (self.root / name).unlink(missing_ok=True)
        self.chunks: list[dict[str, Any]] = []

    def write_metrics(self, rows: Iterable[tuple[int, float, str, float | None]]) -> None:
        """Add rows to metrics.csv, after the ones it has. A complete recording had at least one call."""
        with (self.root / "metrics.csv").open("a", encoding="utf-8", errors="backslashreplace", newline="") as f:
            if f.tell() == 0:
                f.write(METRICS_HEADER)
            _write_rows(f, rows)

    def copy_from(self, source: str | Path, chunks: Sequence[dict[str, Any]]) -> None:
        """Copy another recording's chunks in (keeping their names), before writing more after them."""
        for chunk in chunks:
            _member(self.root, chunk["file"]).write_bytes(_chunk(Path(source), chunk["file"]))
            self.chunks.append(dict(chunk))

    def write(self, frames: Sequence[Frame]) -> None:
        name = f"frames/{len(self.chunks):06d}.cxf.gz"
        (self.root / name).write_bytes(encode_chunk(frames))
        self.chunks.append(
            {"file": name, "first_step": frames[0].step, "last_step": frames[-1].step, "frames": len(frames)}
        )


def write_files(
    directory: str | Path,
    manifest: dict[str, Any],
    source: str,
    logs: Iterable[dict[str, Any]],
    chunks: Sequence[dict[str, Any]],
    frame_count: int,
    llm: Sequence[dict[str, Any]] = (),
) -> dict[str, Any]:
    """Complete a recording whose chunks and metrics.csv a ChunkWriter wrote: sim.py, logs.jsonl, llm.jsonl (when
    ``llm`` has the run's model calls; the manifest's ``llm`` section names it) and run.json (manifest plus the
    frames section). Returns run.json as written."""
    root = Path(directory)
    manifest = dict(manifest)
    manifest["frames"] = {"count": frame_count, "chunks": list(chunks)}
    (root / SOURCE_FILE).write_text(source, encoding="utf-8", errors="backslashreplace", newline="")
    (root / "logs.jsonl").write_text(logs_jsonl(logs), encoding="utf-8", newline="")
    if llm:
        (root / LLM_FILE).write_text(logs_jsonl(llm), encoding="utf-8", newline="")
    else:
        (root / LLM_FILE).unlink(missing_ok=True)
    text = _json(_ordered(manifest), indent=2)
    (root / "run.json").write_text(text + "\n", encoding="utf-8")
    return json.loads(text)


_MANIFEST_ORDER = (
    "format",
    "chaox",
    "python",
    "platform",
    "packages",
    "filename",
    "code_sha256",
    "params",
    "changes",
    "seed",
    "steps",
    "dt",
    "record_every",
    "status",
    "snapshot",
    "steps_completed",
    "t",
    "started_at",
    "duration_seconds",
    "summary",
    "error",
    "channels",
    "frames",
    "metrics",
    "logs",
    "llm",
)


def _ordered(manifest: dict[str, Any]) -> dict[str, Any]:
    out = {key: manifest[key] for key in _MANIFEST_ORDER if key in manifest}
    out.update((key, value) for key, value in manifest.items() if key not in out)
    return out


@dataclass
class Recording:
    """A recording read back with read_run(): run.json, the source, metric rows, logs, the language-model calls
    (llm.jsonl entries, empty when it made none) and the frames."""

    directory: Path
    run: dict[str, Any]
    source: str
    metrics: list[tuple[int, float, str, float | None]] = field(default_factory=list)
    logs: list[dict[str, Any]] = field(default_factory=list)
    llm: list[dict[str, Any]] = field(default_factory=list)

    def frames(self) -> Iterator[Frame]:
        """The recorded frames in order, decoding one chunk at a time."""
        previous = -1
        for chunk in self.run.get("frames", {}).get("chunks", []):
            frames = decode_chunk(_chunk(self.directory, chunk["file"]))
            if (
                not frames
                or len(frames) != chunk["frames"]
                or frames[0].step != chunk["first_step"]
                or frames[-1].step != chunk["last_step"]
            ):
                raise ValueError(f"{chunk['file']} frame index disagrees with run.json")
            for frame in frames:
                if type(frame.step) is not int or frame.step <= previous:
                    raise ValueError(f"{chunk['file']} frame steps must increase")
                previous = frame.step
            yield from frames

    def series(self, name: str) -> list[tuple[int, float, float | None]]:
        """One metric as (step, t, value) rows."""
        return [(step, t, value) for step, t, metric, value in self.metrics if metric == name]


def read_run(directory: str | Path) -> Recording:
    """Read a recording written by RunResult.write() or ``chaox run``."""
    root = Path(directory)
    run = json.loads(_member(root, "run.json").read_text(encoding="utf-8"))
    if run.get("format") != FORMAT:
        raise ValueError(f"{root / 'run.json'} isn't a {FORMAT} recording (format {run.get('format')!r})")
    source_path = _member(root, SOURCE_FILE)
    source = source_path.read_bytes().decode("utf-8") if source_path.exists() else ""
    frames = run.get("frames", {})
    chunks = frames.get("chunks", [])
    for chunk in chunks:
        _member(root, chunk["file"])
    if frames.get("count", 0) != sum(chunk["frames"] for chunk in chunks):
        raise ValueError("run.json frame count disagrees with its chunks")
    metrics: list[tuple[int, float, str, float | None]] = []
    metrics_path = _member(root, run.get("metrics", {}).get("file", "metrics.csv"))
    if metrics_path.exists():
        with metrics_path.open(encoding="utf-8", newline="\n") as handle:
            metrics = list(verified_rows(handle, run))
    elif run.get("metrics", {}).get("rows", 0):
        raise ValueError("missing metrics.csv")
    logs: list[dict[str, Any]] = []
    logs_path = _member(root, run.get("logs", {}).get("file", "logs.jsonl"))
    if logs_path.exists():
        logs = [json.loads(line) for line in logs_path.read_text(encoding="utf-8").split("\n") if line]
    if run.get("logs", {}).get("entries", len(logs)) != len(logs):
        raise ValueError("log count disagrees with run.json")
    llm: list[dict[str, Any]] = []
    llm_section = run.get("llm")
    if isinstance(llm_section, dict):
        llm_path = _member(root, llm_section.get("file") or LLM_FILE)
        if llm_path.exists():
            llm = [json.loads(line) for line in llm_path.read_text(encoding="utf-8").split("\n") if line]
    return Recording(root, run, source, metrics, logs, llm)
