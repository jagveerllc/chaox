"""Reads a run directory (CONTRACTS.md C4): run.json, metrics.csv, logs.jsonl and the CXF frame chunks.

The eval reads recordings itself rather than through ``chaox.read_run``, so the harness process never imports
the runtime that ran untrusted code, and a recording that breaks the contract shows up as a reader error.
"""

from __future__ import annotations

import csv
import gzip
import io
import json
import math
import struct
from collections.abc import Iterator
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import numpy as np

MAGIC = b"CXF1"
_DTYPES = {"f32": "<f4", "i32": "<i4"}
# A chunk is at most ~8 MB of blob (C4); refuse anything far larger rather than inflate it.
MAX_CHUNK_BYTES = 256 * 1024 * 1024


class RecordingError(ValueError):
    """The run directory doesn't follow C4."""


@dataclass(frozen=True)
class MetricRow:
    step: int
    t: float
    name: str
    value: float | None


@dataclass
class Recording:
    path: Path
    run: dict[str, Any]

    def file(self, name: str) -> Path:
        """A file of the recording; names in run.json can't point outside the run directory."""
        path = (self.path / name).resolve()
        if not path.is_relative_to(self.path.resolve()):
            raise RecordingError(f"run.json names a file outside the run directory: {name!r}")
        return path

    def metric_rows(self) -> list[MetricRow]:
        return read_metrics_csv(self.file(str(self.run.get("metrics", {}).get("file") or "metrics.csv")))

    def logs(self, limit: int = 10_000) -> list[dict[str, Any]]:
        path = self.file(str(self.run.get("logs", {}).get("file") or "logs.jsonl"))
        if not path.exists():
            return []
        entries: list[dict[str, Any]] = []
        with path.open(encoding="utf-8") as f:
            for line in f:
                if len(entries) >= limit:
                    break
                if line.strip():
                    entries.append(json.loads(line))
        return entries

    def frames(self) -> Iterator[dict[str, Any]]:
        """Recorded frames in order, with ``$buf`` references replaced by numpy arrays."""
        for chunk in self.run.get("frames", {}).get("chunks", []):
            yield from decode_chunk(self.file(str(chunk["file"])).read_bytes())


def read_recording(path: str | Path) -> Recording:
    path = Path(path)
    try:
        run = json.loads((path / "run.json").read_text(encoding="utf-8"))
    except FileNotFoundError:
        raise RecordingError(f"no run.json in {path}") from None
    except json.JSONDecodeError as e:
        raise RecordingError(f"run.json is not JSON: {e}") from None
    if not isinstance(run, dict) or run.get("format") != "chaox-run/1":
        raise RecordingError(
            f"run.json format is {run.get('format') if isinstance(run, dict) else None!r}, expected 'chaox-run/1'"
        )
    return Recording(path, run)


def read_metrics_csv(path: Path) -> list[MetricRow]:
    if not path.exists():
        return []
    rows = []
    with path.open(newline="", encoding="utf-8") as f:
        reader = csv.reader(f)
        header = next(reader, None)
        if header != ["step", "t", "name", "value"]:
            raise RecordingError(f"metrics.csv header is {header!r}, expected step,t,name,value")
        for record in reader:
            if len(record) != 4:
                raise RecordingError(f"metrics.csv row {record!r} doesn't have four fields")
            step, t, name, value = record
            rows.append(MetricRow(int(step), float(t), name, float(value) if value != "" else None))
    return rows


def decode_chunk(data: bytes) -> list[dict[str, Any]]:
    """Decode one ``.cxf.gz`` chunk into its frames."""
    with gzip.GzipFile(fileobj=io.BytesIO(data)) as gz:
        raw = gz.read(MAX_CHUNK_BYTES + 1)
    if len(raw) > MAX_CHUNK_BYTES:
        raise RecordingError("frame chunk is larger than the eval reads")
    if raw[:4] != MAGIC:
        raise RecordingError("frame chunk doesn't start with CXF1")
    (header_len,) = struct.unpack("<I", raw[4:8])
    header = json.loads(raw[8 : 8 + header_len].decode("utf-8"))
    blob_start = math.ceil((8 + header_len) / 8) * 8
    blob = memoryview(raw)[blob_start:]
    buffers = []
    for entry in header.get("buffers", []):
        offset, length = int(entry["offset"]), int(entry["length"])
        if offset % 8 or offset + length > len(blob):
            raise RecordingError(f"frame buffer at {offset} (+{length}) is misaligned or outside the blob")
        buffers.append(blob[offset : offset + length])
    return [_resolve(frame, buffers) for frame in header.get("frames", [])]


def _resolve(value: Any, buffers: list[memoryview]) -> Any:
    if isinstance(value, dict):
        if "$buf" in value:
            dtype = _DTYPES.get(value.get("dtype", ""))
            if dtype is None:
                raise RecordingError(f"unknown buffer dtype {value.get('dtype')!r}")
            arr = np.frombuffer(buffers[int(value["$buf"])], dtype=dtype)
            return arr.reshape(value.get("shape") or arr.shape)
        return {k: _resolve(v, buffers) for k, v in value.items()}
    if isinstance(value, list):
        return [_resolve(v, buffers) for v in value]
    return value
