import gzip
import json
import struct
from pathlib import Path

import numpy as np
import pytest

from chaox_eval.outputs import from_recording
from chaox_eval.recording import RecordingError, decode_chunk, read_metrics_csv, read_recording


def chunk(frames: list[dict], buffers: list[bytes], *, misalign: bool = False) -> bytes:
    """A CXF chunk as C4 describes it."""
    blob = bytearray()
    entries = []
    for data in buffers:
        blob.extend(b"\0" * (-len(blob) % 8))
        entries.append({"offset": len(blob) + (1 if misalign else 0), "length": len(data)})
        blob.extend(data)
    header = json.dumps({"frames": frames, "buffers": entries}).encode()
    head = b"CXF1" + struct.pack("<I", len(header)) + header
    head += b"\0" * (-len(head) % 8)
    return gzip.compress(head + bytes(blob), mtime=0)


def write_run(path: Path, *, frames: bytes | None = None, metrics: str = "step,t,name,value\n") -> Path:
    path.mkdir(parents=True, exist_ok=True)
    (path / "frames").mkdir(exist_ok=True)
    chunks = []
    if frames is not None:
        (path / "frames" / "000000.cxf.gz").write_bytes(frames)
        chunks = [{"file": "frames/000000.cxf.gz", "first_step": 0, "last_step": 1, "frames": 2}]
    (path / "metrics.csv").write_text(metrics)
    (path / "logs.jsonl").write_text('{"step": 0, "t": 0.0, "level": "info", "message": "hello"}\n')
    run = {
        "format": "chaox-run/1",
        "status": "completed",
        "dt": 0.5,
        "steps_completed": 2,
        "summary": {"x": 1},
        "frames": {"count": 2, "chunks": chunks},
        "metrics": {"file": "metrics.csv"},
        "logs": {"file": "logs.jsonl"},
    }
    (path / "run.json").write_text(json.dumps(run))
    return path


def test_decodes_buffers_into_arrays() -> None:
    xy = np.arange(6, dtype="<f4").reshape(3, 2)
    edges = np.array([[0, 1], [1, 2]], dtype="<i4")
    frames = [
        {
            "step": 0,
            "t": 0.0,
            "channels": {
                "flock": {"kind": "points", "xy": {"$buf": 0, "dtype": "f32", "shape": [3, 2]}, "color": "red"},
                "net": {"kind": "network", "nodes": 3, "edges": {"$buf": 1, "dtype": "i32", "shape": [2, 2]}},
            },
        }
    ]
    (frame,) = decode_chunk(chunk(frames, [xy.tobytes(), edges.tobytes()]))
    assert np.array_equal(frame["channels"]["flock"]["xy"], xy)
    assert frame["channels"]["flock"]["color"] == "red"
    assert np.array_equal(frame["channels"]["net"]["edges"], edges)


def test_refuses_chunks_that_break_the_format() -> None:
    with pytest.raises(RecordingError, match="CXF1"):
        decode_chunk(gzip.compress(b"NOPE" + b"\0" * 8))
    with pytest.raises(RecordingError, match="misaligned"):
        decode_chunk(chunk([], [b"12345678"], misalign=True))
    bad_dtype = [{"step": 0, "channels": {"g": {"kind": "grid", "values": {"$buf": 0, "dtype": "f64", "shape": [1]}}}}]
    with pytest.raises(RecordingError, match="dtype"):
        decode_chunk(chunk(bad_dtype, [b"\0" * 8]))


def test_reads_a_run_directory(tmp_path: Path) -> None:
    grid = np.ones((2, 3), dtype="<f4")
    frames = [
        {
            "step": 0,
            "t": 0.0,
            "channels": {"heat": {"kind": "grid", "values": {"$buf": 0, "dtype": "f32", "shape": [2, 3]}}},
        },
        {"step": 1, "t": 0.5, "channels": {"stats": {"kind": "value", "value": {"a": 1}}}},
    ]
    run = write_run(
        tmp_path / "run",
        frames=chunk(frames, [grid.tobytes()]),
        metrics="step,t,name,value\n0,0.0,energy,1.5\n1,0.5,energy,\n1,0.5,count,3\n",
    )
    recording = read_recording(run)
    assert [r.value for r in recording.metric_rows()] == [1.5, None, 3.0]
    assert recording.logs()[0]["message"] == "hello"
    out = from_recording(recording, steps_requested=2)
    assert out.dt == 0.5 and out.summary == {"x": 1}
    assert list(out.metrics) == ["energy", "count"]
    assert np.isnan(out.metrics["energy"].values[1])
    spatial = out.spatial()
    assert list(spatial) == ["heat"]  # values aren't spatial
    assert spatial["heat"][0][0] == 0 and spatial["heat"][0][1]["values"].shape == (2, 3)


def test_refuses_what_isnt_a_recording(tmp_path: Path) -> None:
    with pytest.raises(RecordingError, match=r"no run\.json"):
        read_recording(tmp_path)
    (tmp_path / "run.json").write_text("{not json")
    with pytest.raises(RecordingError, match="not JSON"):
        read_recording(tmp_path)
    (tmp_path / "run.json").write_text('{"format": "something-else"}')
    with pytest.raises(RecordingError, match="format"):
        read_recording(tmp_path)
    (tmp_path / "metrics.csv").write_text("a,b\n")
    with pytest.raises(RecordingError, match="header"):
        read_metrics_csv(tmp_path / "metrics.csv")
    (tmp_path / "metrics.csv").write_text("step,t,name,value\n1,2\n")
    with pytest.raises(RecordingError, match="four fields"):
        read_metrics_csv(tmp_path / "metrics.csv")


def test_files_named_in_run_json_stay_inside_the_run(tmp_path: Path) -> None:
    run = write_run(tmp_path / "run")
    (tmp_path / "secret.csv").write_text("step,t,name,value\n")
    manifest = json.loads((run / "run.json").read_text())
    manifest["metrics"]["file"] = "../secret.csv"
    (run / "run.json").write_text(json.dumps(manifest))
    with pytest.raises(RecordingError, match="outside the run directory"):
        read_recording(run).metric_rows()
