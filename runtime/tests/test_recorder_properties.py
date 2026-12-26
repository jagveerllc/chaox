"""Properties every recording keeps, over many run lengths, budgets and recorder modes.

- the last recorded frame is the last step the run completed (and the first is the setup frame);
- no channel is lost: a value emitted once is in the first recorded frame at or after its step;
- every recorded frame carries the newest value of each channel (carry-forward);
- frames stay within max_frames (with an automatic record_every).
"""

from __future__ import annotations

import itertools

import numpy as np
import pytest

import chaox as cx
from conftest import sim

SOURCE = sim(
    """
    params = cx.params(once=cx.integer(5), stop=cx.integer(0))

    def setup(sim):
        cx.value("setup only", "from setup")
        cx.points("tick", [[0, 0]])

    def step(sim, dt):
        n = sim.step + 1
        cx.points("tick", np.full((100, 2), n))  # 809 bytes a frame, the newest value is the step
        if n == sim.params.once:
            cx.value("once", n)
        if n % 50 == 1:
            cx.value(f"every 50 ({n // 50 % 5})", n)

    def done(sim):
        return sim.params.stop > 0 and sim.step >= sim.params.stop
    """
)

LENGTHS = [1, 2, 3, 5, 10, 37, 64, 100, 119, 257, 1000]
BUDGETS = [2, 3, 10, 50]


def record(steps, max_frames, *, open_ended, directory, max_bytes=None, stop=0, once=5):
    limits = {"max_recording_bytes": max_bytes} if max_bytes else None
    session = cx.Session(SOURCE, seed=1, steps=steps, params={"once": once, "stop": stop}, limits=limits)
    if open_ended:
        session.steps = None
    recorder = cx.Recorder(session, max_frames=max_frames, directory=directory)
    recorder.add(session.setup())
    for _ in range(steps):
        recorder.add(session.step())
        if session.done:
            break
    result = recorder.finish()
    frames = list(cx.read_run(directory).frames()) if directory else result.frames
    return session, result, frames


def check(session, result, frames, max_frames, once, max_bytes=None):
    assert result.status == "completed"
    steps = [f.step for f in frames]
    assert steps[0] == 0 and steps[-1] == session.steps_completed
    assert steps == sorted(set(steps))
    assert len(frames) == result.frame_count <= max_frames
    assert "setup only" in frames[0].channels
    for frame in frames:
        if frame.step > 0 and "tick" in frame.channels:
            assert frame.channels["tick"]["xy"][0, 0] == frame.step  # the newest value, carried forward
    # Each value emitted once sits in the first recorded frame at or after its step, and nowhere else.
    emitted = {}
    if once <= session.steps_completed:
        emitted["once"] = once
    for n in range(1, session.steps_completed + 1):
        if n % 50 == 1:
            emitted[f"every 50 ({n // 50 % 5})"] = n  # the latest emission of that name
    for name, at in emitted.items():
        carriers = [f for f in frames if name in f.channels and f.channels[name]["value"] == at]
        assert len(carriers) == 1, (name, at, steps)
        assert carriers[0].step == min(s for s in steps if s >= at), (name, at, steps)
    assert all("tick" in f.channels for f in frames[1:]), steps


@pytest.mark.parametrize("open_ended, streamed", list(itertools.product([False, True], [False, True])))
def test_frame_budgets(tmp_path, open_ended, streamed):
    for i, (steps, budget) in enumerate(itertools.product(LENGTHS, BUDGETS)):
        directory = tmp_path / f"r{i}" if streamed else None
        once = max(1, steps // 3 + 1)
        session, result, frames = record(steps, budget, open_ended=open_ended, directory=directory, once=once)
        check(session, result, frames, budget, once)


@pytest.mark.parametrize("open_ended, streamed", list(itertools.product([False, True], [False, True])))
def test_byte_budgets_and_early_stops(tmp_path, open_ended, streamed):
    for i, (steps, stop, max_bytes) in enumerate(itertools.product([120, 400], [0, 97, 333], [20_000, 60_000])):
        directory = tmp_path / f"r{i}" if streamed else None
        session, result, frames = record(
            steps, 2000, open_ended=open_ended, directory=directory, max_bytes=max_bytes, stop=stop, once=33
        )
        check(session, result, frames, 2000, 33)
        size = sum(cx._recording.frame_bytes(f)[0] for f in frames)
        assert size <= max_bytes + 2 * 809  # within the budget, give or take the newest frame


def test_a_long_open_ended_streamed_run_covers_the_whole_run(tmp_path):
    _, _, frames = record(30_000, 2000, open_ended=True, directory=tmp_path)
    steps = np.array([f.step for f in frames])
    assert len(frames) <= 2000 and steps[-1] == 30_000
    assert (steps > 15_000).sum() >= 10  # sparser later, but the later part of the run is there


def test_a_large_setup_only_channel_does_not_shrink_the_recording():
    src = sim(
        "cx.settings(steps=1500)\n"
        "def setup(sim):\n    cx.grid('terrain', np.zeros((1000, 1000)))\n"
        "def step(sim, dt):\n    cx.points('p', [[sim.step, 0]])\n"
    )
    result = cx.run(src, seed=1, limits={"max_recording_bytes": 16_000_000})  # the setup grid alone is 4 MB
    assert result.status == "completed" and result.record_every == 1 and result.frame_count == 1501
