"""cx.measured(): real numbers over a metric's line, and "<metric> error" in the result."""

from __future__ import annotations

import math

import pytest

import chaox as cx
from chaox._check import check
from conftest import sim

NOT_ALL = (
    "'x error' compares {} of 4 measured values: the others are before the metric's first value or after the run's end"
)


def decay(measured: str, step: str = "cx.metric('x', 10 - sim.t - dt)", rest: str = "", setup: str = "") -> str:
    return f"""
import chaox as cx

cx.settings(steps=4, dt=1.0)


def setup(sim):
    {setup or "pass"}
    {measured}


def step(sim, dt):
    {step}
{rest}"""


def run(source: str, **options):
    """The summary and the warnings of a whole run."""
    session = cx.Session(sim(source), seed=1, **options)
    session.setup()
    logs = []
    while not session.done and session.steps_completed < session.steps:
        logs += session.step().logs
    summary = session.summary()
    logs += session.drain_logs()
    return session, summary, [entry["message"] for entry in logs if entry["level"] == "warn"]


def test_the_error_is_the_root_mean_square_of_the_differences():
    _, summary, warnings = run(decay("cx.measured('x', [1, 2, 3], [9, 9, 5])"))
    # The line is 9, 8, 7 at those times.
    assert summary == {"x": 6.0, "x error": pytest.approx(math.sqrt((0 + 1 + 4) / 3))}
    assert warnings == []


def test_between_two_values_the_line_is_straight():
    _, summary, _ = run(decay("cx.measured('x', [2.5], [7.0])"))
    assert summary["x error"] == pytest.approx(0.5)


def test_the_times_may_be_in_any_order_and_rows_without_a_number_are_left_out():
    session, summary, warnings = run(decay("cx.measured('x', [3, float('nan'), 1, 2], [7, 1, 9, float('nan')])"))
    assert summary["x error"] == 0
    assert session.channels["items"]["x"]["measured"] == {"t": [1.0, 3.0], "values": [9.0, 7.0]}
    assert warnings == []


def test_values_the_run_does_not_reach_are_not_compared():
    _, summary, warnings = run(decay("cx.measured('x', [0, 2, 4, 9], [0, 8, 6, 0])"))
    assert summary["x error"] == 0
    assert warnings == [NOT_ALL.format(2)]


def test_a_run_that_ends_early_keeps_its_last_value_until_the_planned_end():
    done = "\n\ndef done(sim):\n    return sim.t >= 2\n"
    _, summary, warnings = run(decay("cx.measured('x', [2, 3, 4, 5], [8, 8, 6, 0])", rest=done))
    assert summary["x error"] == pytest.approx(math.sqrt((0 + 0 + 4) / 3))
    assert warnings == [NOT_ALL.format(3)]


def test_a_metric_that_is_sometimes_missing_is_read_between_the_values_it_has():
    step = "cx.metric('x', None if sim.t == 1 else 10 - sim.t - dt)"
    _, summary, _ = run(decay("cx.measured('x', [2], [8])", step))
    assert summary["x error"] == pytest.approx(0)


def test_it_is_added_to_what_summary_returns():
    _, summary, _ = run(decay("cx.measured('x', [1], [9])", rest="\n\ndef summary(sim):\n    return {'peak': 9}\n"))
    assert summary == {"peak": 9, "x error": 0}


def test_a_run_without_the_metric_has_no_error_and_says_so():
    _, summary, warnings = run(decay("cx.measured('y', [1], [9])"))
    assert summary == {"x": 6.0, "y error": None}
    assert warnings == ["cx.measured('y', ...) compares nothing: the run has no metric 'y'"]


def test_a_summary_of_its_own_with_that_name_is_refused():
    session = cx.Session(
        sim(decay("cx.measured('x', [1], [9])", rest="\n\ndef summary(sim):\n    return {'x error': 1}\n")), seed=1
    )
    session.setup()
    session.step()
    with pytest.raises(cx.SimulationError, match="give yours another name") as caught:
        session.summary()
    assert caught.value.phase == "summary"


@pytest.mark.parametrize(
    "call, message",
    [
        ("cx.measured('x', [1, 2], [1])", "one time for each value"),
        ("cx.measured('x', [[1]], [[1]])", "one time for each value"),
        ("cx.measured('x', [1], [float('nan')])", "has no measured values"),
        ("cx.measured('x', range(9), range(9))", "at most 8 measured values and this makes 9"),
        ("cx.measured('x', range(5), range(5)); cx.measured('y', range(4), range(4))", "this makes 9"),
        ("cx.measured('x', [1], [1]); cx.measured('x', [1], [1])", "called twice"),
        ("cx.value('x', 1); cx.measured('x', [1], [1])", "is a value channel"),
        ("cx.metric('x error', 1); cx.measured('x', [1], [1])", "name that channel differently"),
        ("cx.measured('x', [1], [1]); cx.metric('x error', 1)", "name this channel differently"),
    ],
)
def test_refusals(call, message):
    session = cx.Session(sim(decay(call)), seed=1, limits={"max_measured": 8})
    with pytest.raises(cx.SimulationError, match=message) as caught:
        session.setup()
    assert caught.value.phase == ("limit" if "this makes 9" in message else "setup")


def test_only_setup_can_call_it():
    session = cx.Session(sim(decay("pass", "cx.measured('x', [1], [1])")), seed=1)
    session.setup()
    with pytest.raises(cx.SimulationError, match="before the first step"):
        session.step()


def test_a_recording_has_the_measured_values_and_a_check_leaves_them_out(tmp_path):
    source = decay("cx.measured('x', [1, 2], [9, 8])")
    result = cx.run(sim(source))
    manifest = result.write(tmp_path / "run")
    assert manifest["channels"]["items"]["x"]["measured"] == {"t": [1.0, 2.0], "values": [9.0, 8.0]}
    assert result.summary["x error"] == 0
    checked = check(sim(source))
    assert "measured" not in checked["channels"]["items"]["x"]
    assert checked["summary"]["x error"] == 0
    assert not [entry for entry in checked["logs"] if entry["level"] == "warn"]
