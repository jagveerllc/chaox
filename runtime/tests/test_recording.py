from __future__ import annotations

import gzip
import json
import struct
import zlib

import numpy as np
import pytest

import chaox as cx
from chaox._recording import CHUNK_FRAMES, encode_chunk, gzip_bytes, plan_chunks
from conftest import sim

SOURCE = sim(
    """
    params = cx.params(n=cx.integer(50, min=1))
    cx.settings(steps=250, dt=0.1)

    def setup(sim):
        sim.pos = sim.rng.uniform(0, 1, (sim.params.n, 2))
        print("ready, with a comma, and \\"quotes\\"")

    def step(sim, dt):
        sim.pos = (sim.pos + sim.rng.normal(0, 0.01, sim.pos.shape)) % 1
        cx.points("p", sim.pos, color=sim.pos[:, 0])
        cx.network("ring", edges=[[i, (i + 1) % sim.params.n] for i in range(sim.params.n)], pos=sim.pos)
        cx.metric("mean x", sim.pos[:, 0].mean(), group="position")
        cx.metric("a, \\"quoted\\" name", float("nan") if sim.step == 3 else 1.0)
        if sim.step % 100 == 0:
            cx.log(f"step {sim.step}")
    """
)


def test_write_and_read_back(tmp_path):
    result = cx.run(SOURCE, seed=4, params={"n": 20})
    manifest = result.write(tmp_path / "run")
    on_disk = json.loads((tmp_path / "run" / "run.json").read_text())
    assert on_disk == manifest
    assert list(on_disk) == [
        "format",
        "chaox",
        "python",
        "platform",
        "packages",
        "filename",
        "code_sha256",
        "params",
        "seed",
        "steps",
        "dt",
        "record_every",
        "status",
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
    ]
    assert on_disk["format"] == "chaox-run/1" and on_disk["chaox"] == cx.__version__
    assert on_disk["packages"]["numpy"] == np.__version__
    assert on_disk["params"] == {"n": 20} and on_disk["seed"] == 4 and on_disk["status"] == "completed"
    assert on_disk["steps"] == on_disk["steps_completed"] == 250 and on_disk["t"] == 25.0
    assert on_disk["frames"]["count"] == 251
    assert [c["frames"] for c in on_disk["frames"]["chunks"]] == [100, 100, 51]
    assert on_disk["frames"]["chunks"][1] == {
        "file": "frames/000001.cxf.gz",
        "first_step": 100,
        "last_step": 199,
        "frames": 100,
    }
    assert on_disk["metrics"] == {"file": "metrics.csv", "rows": 500, "names": ["mean x", 'a, "quoted" name']}
    assert on_disk["logs"] == {"file": "logs.jsonl", "entries": 4, "truncated": False}
    assert on_disk["channels"]["items"]["mean x"] == {"kind": "metric", "group": "position", "unit": None}

    rec = cx.read_run(tmp_path / "run")
    assert rec.source == SOURCE and rec.run == on_disk
    assert rec.metrics == result.metrics
    assert rec.series('a, "quoted" name')[3] == (4, 0.4, None)
    assert rec.logs == result.logs and rec.logs[0]["message"] == 'ready, with a comma, and "quotes"'
    frames = list(rec.frames())
    assert len(frames) == 251
    for original, back in zip(result.frames, frames, strict=True):
        assert (original.step, original.t) == (back.step, back.t)
        assert original.encode(metrics_and_logs=False) == back.encode(metrics_and_logs=False)

    csv_lines = (tmp_path / "run" / "metrics.csv").read_text().splitlines()
    assert csv_lines[0] == "step,t,name,value"
    assert csv_lines[8] == '4,0.4,"a, ""quoted"" name",'


def test_recordings_are_byte_identical(tmp_path):
    for name in ("a", "b"):
        cx.run(SOURCE, seed=4).write(tmp_path / name)
    for path in ["sim.py", "metrics.csv", "logs.jsonl", *[f"frames/{i:06d}.cxf.gz" for i in range(3)]]:
        assert (tmp_path / "a" / path).read_bytes() == (tmp_path / "b" / path).read_bytes(), path
    a, b = (json.loads((tmp_path / n / "run.json").read_text()) for n in "ab")
    for volatile in ("started_at", "duration_seconds"):
        a.pop(volatile), b.pop(volatile)
    assert a == b


def test_rewriting_a_directory_replaces_old_chunks(tmp_path):
    cx.run(SOURCE, seed=1).write(tmp_path)
    cx.run(SOURCE, seed=1, steps=5).write(tmp_path)
    assert sorted(p.name for p in (tmp_path / "frames").iterdir()) == ["000000.cxf.gz"]


def test_chunk_format():
    frames = cx.run(SOURCE, seed=2, steps=3).frames
    raw = encode_chunk(frames, compress=False)
    assert raw[:4] == b"CXF1"
    (length,) = struct.unpack_from("<I", raw, 4)
    header = json.loads(raw[8 : 8 + length])
    blob_start = (8 + length + 7) // 8 * 8
    assert raw[8 + length : blob_start] == b"\x00" * (blob_start - 8 - length)
    assert [f["step"] for f in header["frames"]] == [0, 1, 2, 3]
    assert all(b["offset"] % 8 == 0 for b in header["buffers"])
    xy = header["frames"][1]["channels"]["p"]["xy"]
    buf = header["buffers"][xy["$buf"]]
    data = np.frombuffer(raw[blob_start + buf["offset"] :][: buf["length"]], "<f4").reshape(xy["shape"])
    assert np.array_equal(data, frames[1].channels["p"]["xy"])
    # The gzip wrapper is a standard, deterministic gzip stream.
    gz = encode_chunk(frames)
    assert gz[:10] == b"\x1f\x8b\x08\x00\x00\x00\x00\x00\x00\xff"
    assert gzip.decompress(gz) == raw
    assert [f.step for f in cx.decode_chunk(gz)] == [0, 1, 2, 3]
    assert [f.step for f in cx.decode_chunk(raw)] == [0, 1, 2, 3]
    with pytest.raises(ValueError, match="CXF1"):
        cx.decode_chunk(b"nope")


def test_gzip_levels_and_sizes():
    data = bytes(range(256)) * 100
    for level in (1, 6, 9):
        out = gzip_bytes(data, level)
        assert zlib.decompress(out, 16 + zlib.MAX_WBITS) == data
        assert out[8] == {1: 4, 6: 0, 9: 2}[level]


def test_chunks_split_by_size():
    def big(step):  # 4 MB
        return cx.Frame(step, float(step), {"g": {"kind": "grid", "values": np.zeros((1024, 1024), np.float32)}})

    plan = plan_chunks([big(0), big(1), big(2), cx.Frame(3, 3.0, {})])
    assert [len(c) for c in plan] == [2, 2]
    assert [len(c) for c in plan_chunks([cx.Frame(1, 1.0, {})] * (CHUNK_FRAMES + 1))] == [CHUNK_FRAMES, 1]
    huge = cx.Frame(0, 0.0, {"g": {"kind": "grid", "values": np.zeros((2048, 1100), np.float32)}})  # > 8 MB
    assert [len(c) for c in plan_chunks([huge, cx.Frame(1, 1.0, {})])] == [1, 1]


def test_failed_run_recording(tmp_path):
    result = cx.run(sim("def setup(sim): pass\ndef step(sim, dt):\n    1 / 0\n"), seed=1)
    manifest = result.write(tmp_path)
    assert manifest["status"] == "failed" and manifest["steps_completed"] == 0
    assert manifest["error"]["phase"] == "step" and manifest["error"]["line"] == 5
    assert manifest["summary"] is None and manifest["frames"]["count"] == 1
    assert cx.read_run(tmp_path).run["error"] == manifest["error"]


def test_read_run_checks_the_format(tmp_path):
    (tmp_path / "run.json").write_text('{"format": "other"}')
    with pytest.raises(ValueError, match="isn't a chaox-run/1 recording"):
        cx.read_run(tmp_path)


@pytest.mark.parametrize("damage", ["last digit", "last row", "missing file", "missing log", "missing chunk"])
def test_read_run_rejects_incomplete_recordings(tmp_path, damage):
    manifest = cx.run(SOURCE, seed=42, steps=2).write(tmp_path)
    metrics = tmp_path / "metrics.csv"
    if damage == "last digit":
        metrics.write_bytes(metrics.read_bytes()[:-2])  # 1.0 -> 1. still parses
    elif damage == "last row":
        metrics.write_bytes(b"".join(metrics.read_bytes().splitlines(keepends=True)[:-1]))
    elif damage == "missing file":
        metrics.rename(tmp_path / "absent.csv")
    elif damage == "missing log":
        (tmp_path / "logs.jsonl").write_text("")
    else:
        manifest["frames"]["chunks"].clear()
        (tmp_path / "run.json").write_text(json.dumps(manifest))
    with pytest.raises(ValueError, match=r"metric|log|frame"):
        cx.read_run(tmp_path)


def test_read_run_checks_each_decoded_chunk_against_its_index(tmp_path):
    manifest = cx.run(SOURCE, seed=42, steps=2).write(tmp_path)
    manifest["frames"]["chunks"][0]["last_step"] = 1
    (tmp_path / "run.json").write_text(json.dumps(manifest))
    with pytest.raises(ValueError, match="frame"):
        list(cx.read_run(tmp_path).frames())


def test_recording_preserves_carriage_returns_and_unicode_line_breaks(tmp_path):
    source = sim(
        r"""
        def setup(sim):
            cx.metric("area\r📈", 1)
            cx.metric('a, "quote"\nπ', 2)
            cx.log("before\u2028after")

        def step(sim, dt): pass
        """
    ).replace("\n", "\r\n")
    result = cx.run(source, seed=42, steps=1)
    result.write(tmp_path)
    recording = cx.read_run(tmp_path)
    assert recording.source == source
    assert recording.metrics == [(0, 0.0, "area\r📈", 1.0), (0, 0.0, 'a, "quote"\nπ', 2.0)]
    assert recording.logs[0]["message"] == "before\u2028after"


@pytest.mark.parametrize("name", ["../outside", "/absolute", "C:/absolute", "frames/../file", "link/log"])
def test_recording_confines_manifest_members(tmp_path, name):
    (tmp_path / "link").symlink_to(tmp_path, target_is_directory=True)
    for entry in ({"logs": {"file": name}}, {"frames": {"chunks": [{"file": name}]}}):
        (tmp_path / "run.json").write_text(json.dumps({"format": "chaox-run/1", **entry}))
        with pytest.raises(ValueError, match="recording file name"):
            cx.read_run(tmp_path)


def test_chunk_decode_limit_also_applies_to_gzip(monkeypatch):
    monkeypatch.setattr("chaox._recording.MAX_CHUNK_BYTES", 10)
    for data in [b"x" * 11, gzip.compress(b"x" * 11)]:
        with pytest.raises(ValueError, match="oversized"):
            cx.decode_chunk(data)
