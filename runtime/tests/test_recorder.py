"""cx.Recorder (and cx.run on top of it): frame budgets, thinning, streaming to disk, finishing."""

from __future__ import annotations

import math

import numpy as np
import pytest

import chaox as cx
from chaox import _runner
from chaox._recording import CHUNK_FRAMES, frame_bytes
from conftest import sim

STEPPER = sim(
    """
    cx.settings(steps=100, record_every=1)

    def setup(sim):
        cx.points("dots", [[0, 0]])

    def step(sim, dt):
        n = sim.step + 1
        cx.metric("n", n)
        cx.points("dots", [[n, n]])
        if n == 7:
            cx.value("seven", "only at step 7")
    """
)


def drive(session: cx.Session, recorder: cx.Recorder, steps: int) -> None:
    recorder.add(session.setup())
    for _ in range(steps):
        recorder.add(session.step())


def test_max_frames_bounds_the_settings_record_every():
    result = cx.run(STEPPER, seed=1, steps=5000, max_frames=100)
    assert result.record_every == math.ceil(5000 / 98)
    assert result.frame_count <= 100 and result.frames[0].step == 0 and result.frames[-1].step == 5000
    assert result.metric_rows == 5000  # metrics are never thinned


def test_an_explicit_record_every_bypasses_max_frames():
    result = cx.run(STEPPER, seed=1, steps=500, max_frames=100, record_every=1)
    assert result.record_every == 1 and result.frame_count == 501


def test_open_ended_runs_thin_and_keep_every_channel():
    session = cx.Session(STEPPER, seed=1)
    session.steps = None
    recorder = cx.Recorder(session, max_frames=50)
    drive(session, recorder, 1000)
    result = recorder.finish()
    assert result.status == "completed" and result.steps == 1000 == result.steps_completed
    assert result.frame_count <= 50 and result.record_every >= 1000 // 50
    steps = [f.step for f in result.frames]
    assert steps[0] == 0 and steps[-1] == 1000
    assert all(step % result.record_every == 0 for step in steps[:-1])
    # The value emitted only at step 7 moved on to the next recorded frame; the dots there are the newest.
    with_seven = [f for f in result.frames if "seven" in f.channels]
    assert len(with_seven) == 1 and with_seven[0].step >= 7
    assert with_seven[0].channels["dots"]["xy"].tolist() == [[with_seven[0].step] * 2]


def test_the_byte_budget_is_planned_ahead_for_known_steps():
    src = sim(
        "cx.settings(steps=200)\ndef setup(sim): pass\ndef step(sim, dt):\n"
        "    cx.points('p', np.full((100, 2), sim.step))\n"
    )
    result = cx.run(src, seed=1, limits={"max_recording_bytes": 40_000})
    assert result.status == "completed"
    per_frame = 809  # 100 float32 pairs and the kind
    assert result.frame_count * per_frame <= 40_000 + per_frame
    steps = [f.step for f in result.frames]
    assert steps[:4] == [0, 1, 2, 8] and steps[-1] == 200  # the first frames showed the size; spacing set from there
    assert len(set(np.diff(steps[3:-1]).tolist())) == 1  # evenly spaced, decided early rather than thinned late


@pytest.mark.parametrize("streamed", [False, True])
def test_an_array_that_stays_the_same_counts_and_is_stored_once(tmp_path, streamed):
    src = sim(
        "cx.settings(steps=250)\ndef setup(sim): pass\ndef step(sim, dt):\n"
        "    cx.points('p', np.zeros((10_000, 2)), color=np.full(10_000, sim.step))\n"
    )
    limits = {"max_recording_bytes": 250 * 40_000 + 250 * 200 + 5 * 80_000}  # the colors change and the positions don't
    result = cx.run(src, seed=1, limits=limits, directory=tmp_path / "r" if streamed else None)
    assert result.status == "completed" and result.record_every == 1
    recording = result.write(tmp_path / "r") and cx.read_run(tmp_path / "r")
    frames = list(recording.frames())
    assert [f.step for f in frames] == list(range(251))
    assert all((f.channels["p"]["color"] == f.step - 1).all() and not f.channels["p"]["xy"].any() for f in frames[1:])
    first, second = frames[1].channels["p"]["xy"], frames[2].channels["p"]["xy"]
    assert first.ctypes.data == second.ctypes.data


def test_text_and_values_count_towards_the_budget():
    text = {"kind": "value", "value": {"text": "x" * 1000}}
    points = {"kind": "points", "xy": np.zeros((2, 2), np.float32), "label": ["a" * 500, "b"]}
    assert frame_bytes(cx.Frame(1, 1.0, {"v": text}))[0] > 1000
    assert frame_bytes(cx.Frame(1, 1.0, {"p": points}))[0] > 500
    src = sim("def setup(sim): pass\ndef step(sim, dt):\n    cx.value('v', 'x' * 5000)\n")
    result = cx.run(src, seed=1, steps=100, limits={"max_recording_bytes": 50_000})
    assert result.status == "completed" and result.frame_count <= 12


def test_streaming_writes_chunks_as_they_fill(tmp_path):
    seen_chunks = []
    result = cx.run(
        STEPPER,
        seed=1,
        steps=450,
        directory=tmp_path / "run",
        on_frame=lambda f: seen_chunks.append(len(list((tmp_path / "run" / "frames").glob("*.cxf.gz")))),
    )
    assert result.status == "completed" and result.frames == [] and result.frame_count == 451
    assert seen_chunks[150] >= 1 and seen_chunks[-1] == 4  # chunks were on disk before the run ended
    rec = cx.read_run(tmp_path / "run")
    assert rec.run == result.run_json and rec.run["frames"]["count"] == 451
    assert [c["frames"] for c in rec.run["frames"]["chunks"]] == [100, 100, 100, 100, 51]
    assert [f.step for f in rec.frames()] == list(range(451))
    # The same run recorded in memory and written afterwards gives the same files.
    cx.run(STEPPER, seed=1, steps=450).write(tmp_path / "memory")
    for name in ["metrics.csv", "logs.jsonl", "sim.py", *(c["file"] for c in rec.run["frames"]["chunks"])]:
        assert (tmp_path / "run" / name).read_bytes() == (tmp_path / "memory" / name).read_bytes(), name


def test_streaming_memory_stays_at_one_chunk(tmp_path):
    src = sim("def setup(sim): pass\ndef step(sim, dt):\n    cx.grid('g', np.full((300, 300), sim.step))\n")
    session = cx.Session(src, seed=1, steps=60)
    recorder = cx.Recorder(session, directory=tmp_path)
    recorder.add(session.setup())
    biggest = 0
    for _ in range(60):
        recorder.add(session.step())
        biggest = max(biggest, sum(blob for _, _, blob in recorder._buffer))
        assert len(recorder._buffer) <= CHUNK_FRAMES
    assert biggest <= 8 * 1024 * 1024 + 300 * 300 * 4  # one chunk (and the frame that starts the next)
    result = recorder.finish()
    assert result.frame_count == 61 and [c["frames"] for c in result.chunks] == [24, 23, 14]  # ~8 MB each
    assert cx.read_run(tmp_path).run["frames"]["count"] == 61


def test_writing_a_streamed_run_elsewhere_copies_it(tmp_path):
    result = cx.run(STEPPER, seed=1, steps=150, directory=tmp_path / "a")
    manifest = result.write(tmp_path / "b")
    assert manifest["frames"] == result.run_json["frames"]
    assert [f.step for f in cx.read_run(tmp_path / "b").frames()] == list(range(151))


def test_recording_a_stepped_session_by_hand(tmp_path):
    session = cx.Session(STEPPER, seed=3)
    recorder = cx.Recorder(session, max_frames=30)
    recorder.add(session.setup())
    for _ in range(40):  # a live run paused before its planned 100 steps
        recorder.add(session.step())
    result = recorder.finish()
    assert result.status == "completed" and result.steps == 100 and result.steps_completed == 40
    assert result.summary == {"n": 40.0} and result.frames[-1].step == 40
    assert result.write(tmp_path)["steps_completed"] == 40
    with pytest.raises(RuntimeError, match="already"):
        recorder.finish()
    with pytest.raises(RuntimeError, match="finished"):
        recorder.add(session.step())


def test_finish_after_a_failure_and_at_a_time_limit():
    failing = STEPPER.replace("if n == 7:", "if n == 5:\n        print('bang')\n        1 / 0\n    if n == 7:")
    session = cx.Session(failing, seed=1)
    recorder = cx.Recorder(session)
    with pytest.raises(cx.SimulationError):
        drive(session, recorder, 10)
    result = recorder.finish()
    assert result.status == "failed" and result.error is session.failed and result.summary is None
    assert result.logs[-1]["message"] == "bang" and result.frames[-1].step == 4

    session = cx.Session(STEPPER, seed=1)
    recorder = cx.Recorder(session)
    drive(session, recorder, 3)
    assert recorder.finish(status="time_limit").status == "time_limit"
    with pytest.raises(ValueError, match="status"):
        cx.Recorder(session).finish(status="paused")
    with pytest.raises(TypeError, match="Session"):
        cx.Recorder("not a session")


def test_run_never_raises_for_parameter_errors_and_writes_nothing(tmp_path):
    src = sim("params = cx.params(n=cx.integer(3, min=1))\ndef setup(sim): pass\ndef step(sim, dt): pass\n")
    result = cx.run(src, seed=1, params={"n": 0}, directory=tmp_path / "params")
    assert result.status == "failed" and result.error.phase == "params" and "at least 1" in result.error.message
    assert not (tmp_path / "params").exists()
    result = cx.run(src, seed=1, params={"unknown": 1})
    assert result.status == "failed" and result.error.phase == "params"
    broken = cx.run("def setup(sim) pass", seed=1, directory=tmp_path / "load")
    assert broken.error.phase == "load" and cx.read_run(tmp_path / "load").run["error"]["phase"] == "load"


def test_snapshots_export_a_live_run_that_goes_on(tmp_path):
    session = cx.Session(STEPPER, seed=2)
    session.steps = None  # a live, open-ended run
    recorder = cx.Recorder(session, max_frames=20)
    recorder.add(session.setup())
    for _ in range(9):
        recorder.add(session.step())
    first = recorder.snapshot(tmp_path / "first")
    assert first.status == "completed" and first.steps_completed == 9 and first.summary == {"n": 9.0}
    assert first.frames[-1].step == 9 and "seven" in {name for f in first.frames for name in f.channels}
    assert cx.read_run(tmp_path / "first").run["frames"]["count"] == first.frame_count
    for _ in range(50):  # the run goes on; the snapshot didn't change the recorder
        recorder.add(session.step())
    second = recorder.snapshot()
    final = recorder.finish()
    assert second.frames[-1].step == final.frames[-1].step == 59 and final.summary == {"n": 59.0}
    assert first.frames[-1].step == 9  # earlier snapshots keep their own frames
    # Snapshots leave no trace: the same run recorded without them gives the same recording.
    plain_session = cx.Session(STEPPER, seed=2)
    plain_session.steps = None
    plain = cx.Recorder(plain_session, max_frames=20)
    plain.add(plain_session.setup())
    for _ in range(59):
        plain.add(plain_session.step())
    plain_result = plain.finish()
    assert [f.encode(metrics_and_logs=False) for f in plain_result.frames] == [
        f.encode(metrics_and_logs=False) for f in final.frames
    ]
    with pytest.raises(RuntimeError, match="finished"):
        recorder.snapshot()


def test_snapshots_of_a_streaming_recorder(tmp_path):
    session = cx.Session(STEPPER, seed=1, steps=300)
    recorder = cx.Recorder(session, directory=tmp_path / "live")
    recorder.add(session.setup())
    for _ in range(250):
        recorder.add(session.step())
    in_memory = recorder.snapshot()
    assert [f.step for f in in_memory.frames] == list(range(251))
    on_disk = recorder.snapshot(tmp_path / "copy")
    assert [f.step for f in cx.read_run(tmp_path / "copy").frames()] == list(range(251))
    assert on_disk.run_json["frames"]["count"] == 251
    with pytest.raises(ValueError, match="streams to"):
        recorder.snapshot(tmp_path / "live")
    for _ in range(50):
        recorder.add(session.step())
    assert recorder.finish().frame_count == 301
    assert [f.step for f in cx.read_run(tmp_path / "live").frames()] == list(range(301))


def test_a_streaming_recorder_writes_its_metrics_as_it_goes(tmp_path, monkeypatch):
    # So the end of a run with millions of rows has few left to write: a server stops it soon after its time limit.
    monkeypatch.setattr(_runner, "METRIC_BLOCK", 100)
    session = cx.Session(STEPPER, seed=1, steps=350)
    recorder = cx.Recorder(session, directory=tmp_path / "live")
    drive(session, recorder, 250)
    lines = (tmp_path / "live" / "metrics.csv").read_text().splitlines()
    assert lines[0] == "step,t,name,value" and len(lines) == 201
    recorder.snapshot(tmp_path / "copy")
    assert len(cx.read_run(tmp_path / "copy").metrics) == 250
    for _ in range(100):
        recorder.add(session.step())
    result = recorder.finish()
    in_memory = cx.run(STEPPER, seed=1, steps=350)
    in_memory.write(tmp_path / "memory")
    written = (tmp_path / "live" / "metrics.csv").read_bytes()
    assert written == (tmp_path / "memory" / "metrics.csv").read_bytes()
    result.write(tmp_path / "live")  # complete already: nothing is added
    result.write(tmp_path / "again")
    assert (
        written == (tmp_path / "live" / "metrics.csv").read_bytes() == (tmp_path / "again" / "metrics.csv").read_bytes()
    )


def test_a_new_recording_clears_an_old_one(tmp_path):
    cx.run(STEPPER, seed=1, steps=300, directory=tmp_path)
    assert (tmp_path / "run.json").exists()
    session = cx.Session(STEPPER, seed=1)
    cx.Recorder(session, directory=tmp_path)  # a run that starts here and then dies, say
    assert not any((tmp_path / name).exists() for name in ("run.json", "metrics.csv", "logs.jsonl", "sim.py"))
    assert list((tmp_path / "frames").iterdir()) == []


def test_a_snapshot_mid_run_is_a_complete_run_of_the_steps_so_far(tmp_path):
    session = cx.Session(STEPPER, seed=1, steps=1000)
    recorder = cx.Recorder(session)
    recorder.add(session.setup())
    for _ in range(613):
        recorder.add(session.step())
    snap = recorder.snapshot(tmp_path / "snap")
    assert snap.status == "completed" and snap.snapshot
    assert snap.steps == snap.steps_completed == 613 and snap.frames[-1].step == 613
    run_json = cx.read_run(tmp_path / "snap").run
    assert run_json["snapshot"] is True and run_json["steps"] == run_json["steps_completed"] == 613
    assert list(run_json).index("snapshot") == list(run_json).index("status") + 1
    for _ in range(387):
        recorder.add(session.step())
    done = recorder.snapshot()  # every planned step ran: the snapshot looks as finish() will
    assert done.steps == 1000 == done.steps_completed and done.snapshot
    final = recorder.finish()
    assert final.steps == 1000 and not final.snapshot
    assert "snapshot" not in final.write(tmp_path / "final")
    assert "snapshot" not in cx.run(STEPPER, seed=1, steps=5).manifest()


def test_a_snapshot_after_done_or_a_failure_keeps_the_planned_steps():
    stopping = STEPPER + "def done(sim):\n    return sim.step >= 40\n"
    session = cx.Session(stopping, seed=1, steps=1000)
    recorder = cx.Recorder(session)
    drive(session, recorder, 40)
    snap = recorder.snapshot()
    assert session.done and snap.steps == 1000 and snap.steps_completed == 40 and snap.status == "completed"

    failing = STEPPER.replace("if n == 7:", "if n == 5:\n        1 / 0\n    if n == 7:")
    session = cx.Session(failing, seed=1, steps=1000)
    recorder = cx.Recorder(session)
    with pytest.raises(cx.SimulationError):
        drive(session, recorder, 10)
    snap = recorder.snapshot()
    assert snap.status == "failed" and snap.steps == 1000 and snap.steps_completed == 4
