from __future__ import annotations

import math

import numpy as np
import pytest

import chaox as cx
from conftest import sim

SPARSE = sim(
    """
    cx.settings(steps=10)

    def setup(sim):
        cx.points("dots", [[0, 0]])
        cx.value("note", "setup")

    def step(sim, dt):
        n = sim.step + 1               # the step this call completes
        cx.metric("n", n)
        if n % 3 == 0:
            cx.points("dots", [[n, n]])
        if n == 4:
            cx.value("note", "four")
        if n == 5:
            cx.grid("heat", [[n]])
    """
)


def test_carry_forward_recording():
    result = cx.run(SPARSE, seed=1, record_every=4)
    assert result.status == "completed" and result.steps_completed == 10 and result.t == 10.0
    assert [f.step for f in result.frames] == [0, 4, 8, 10]
    channels = [{name: p for name, p in f.channels.items()} for f in result.frames]
    assert channels[0]["dots"]["xy"].tolist() == [[0, 0]] and channels[0]["note"]["value"] == "setup"
    # Steps 1-4: dots at step 3 and the note at step 4.
    assert channels[1]["dots"]["xy"].tolist() == [[3, 3]] and channels[1]["note"]["value"] == "four"
    # Steps 5-8: the grid at 5 and the latest dots (6) only.
    assert set(channels[2]) == {"heat", "dots"} and channels[2]["dots"]["xy"].tolist() == [[6, 6]]
    # Steps 9-10: dots at 9; the last frame is always recorded.
    assert channels[3]["dots"]["xy"].tolist() == [[9, 9]]
    assert result.metric_rows == 10 and result.metric_names == ["n"]
    assert result.metrics[0] == (1, 1.0, "n", 1.0)
    steps, _, values = result.series("n")
    assert steps.tolist() == list(range(1, 11)) and values.tolist() == [float(i) for i in range(1, 11)]
    with pytest.raises(KeyError, match="no metric named 'x'"):
        result.series("x")
    assert result.summary == {"n": 10.0}
    assert result.channels["order"] == ["dots", "note", "n", "heat"]


def test_record_every_defaults():
    assert cx.run(SPARSE, seed=1).record_every == 1
    result = cx.run(SPARSE, seed=1, steps=100, max_frames=30)
    assert result.record_every == math.ceil(100 / 30) == 4
    assert [f.step for f in result.frames][-2:] == [96, 100]
    with_settings = SPARSE.replace("cx.settings(steps=10)", "cx.settings(steps=10, record_every=5)")
    assert [f.step for f in cx.run(with_settings, seed=1).frames] == [0, 5, 10]
    assert cx.run(with_settings, seed=1, record_every=2).record_every == 2


def test_done_stops_the_run_and_records_the_last_frame():
    src = SPARSE + "def done(sim):\n    return sim.step == 6\n"
    result = cx.run(src, seed=1, record_every=4)
    assert result.status == "completed" and result.steps_completed == 6
    assert [f.step for f in result.frames] == [0, 4, 6]


def test_failure_keeps_what_ran():
    src = SPARSE.replace("if n == 5:", "if n == 7:\n        print('about to fail')\n        1 / 0\n    if n == 5:")
    result = cx.run(src, seed=1, record_every=4)
    assert result.status == "failed" and result.error.phase == "step" and result.error.step == 6
    assert result.steps_completed == 6 and result.summary is None
    assert [f.step for f in result.frames] == [0, 4, 6]  # the last completed step is recorded
    assert result.metric_rows == 6
    assert result.logs[-1]["message"] == "about to fail" and result.logs[-1]["step"] == 7


def test_load_failure():
    result = cx.run("def setup(sim) pass", seed=5, params={"n": np.int64(3), "o": object()})
    assert result.status == "failed" and result.error.phase == "load" and result.frames == []
    assert result.seed == 5 and result.steps == 200 and result.params["n"] == 3
    assert result.params["o"].startswith("<object")


def test_summary_failure():
    result = cx.run(SPARSE + "def summary(sim):\n    return 1 / 0\n", seed=1)
    assert result.status == "failed" and result.error.phase == "summary"
    assert result.steps_completed == 10 and len(result.frames) == 11


def test_a_frame_too_large_to_read_back_fails_its_step(monkeypatch, tmp_path):
    monkeypatch.setattr("chaox._runner.MAX_FRAME_BYTES", 2_000_000)
    src = sim(
        "def setup(sim): pass\n"
        "def step(sim, dt):\n    cx.grid('g', np.zeros((500, 500 * (sim.step + 1)), dtype=np.float32))\n"
    )
    result = cx.run(src, seed=1, steps=5, directory=tmp_path)
    assert result.status == "failed" and result.error.phase == "limit" and result.error.step == 2
    assert result.error.message.startswith("a frame holds 2 MB of channel data; the most is 2 MB")
    assert [f.step for f in cx.read_run(tmp_path).frames()] == [0, 1]


def test_time_limit():
    src = sim("import time\ndef setup(sim): pass\ndef step(sim, dt):\n    time.sleep(0.02)\n    cx.metric('a', 1)\n")
    result = cx.run(src, seed=1, steps=1000, time_limit=0.1)
    assert result.status == "time_limit"
    assert 1 <= result.steps_completed < 50
    assert result.frames[-1].step == result.steps_completed
    assert result.summary == {"a": 1.0}


def test_on_frame_sees_every_frame_with_metrics():
    seen = []
    cx.run(SPARSE, seed=1, record_every=5, on_frame=lambda f: seen.append((f.step, f.metrics)))
    assert [s for s, _ in seen] == list(range(11)) and seen[3][1] == [("n", 3.0)]


def test_recording_byte_limit_with_an_explicit_record_every():
    src = sim("def setup(sim): pass\ndef step(sim, dt):\n    cx.points('p', np.full((100, 2), sim.step))\n")
    result = cx.run(src, seed=1, steps=20, record_every=1, limits={"max_recording_bytes": 8000})
    assert result.status == "failed" and result.error.phase == "limit"
    assert "recording holds more than 8000 bytes" in result.error.message and result.error.step == 10
    # With the automatic record_every the run thins its frames instead (see test_recorder.py).
    thinned = cx.run(src, seed=1, steps=20, limits={"max_recording_bytes": 8000})
    assert thinned.status == "completed" and thinned.frame_count < 21


def test_argument_checks():
    for kwargs in (
        {"steps": 0},
        {"max_frames": 0},
        {"record_every": 0},
        {"time_limit": 0},
        {"seed": -1},
        {"limits": {"max_points": -1}},
        {"limits": {"bogus": 1}},
    ):
        with pytest.raises((ValueError, TypeError)):
            cx.run(SPARSE, **kwargs)


def test_determinism(minimal):
    a = cx.run(minimal, seed=9)
    b = cx.run(minimal, seed=9)
    assert a.metrics == b.metrics and a.summary == b.summary
    assert [f.encode()[1] for f in a.frames] == [f.encode()[1] for f in b.frames]
    assert cx.run(minimal, seed=10).metrics != a.metrics
