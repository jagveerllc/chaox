import numpy as np
import pytest

from chaox_eval.checks import Check, align, find_name, run_check
from chaox_eval.outputs import RunOutputs, series_from_rows
from chaox_eval.recording import MetricRow


def outputs(steps: int = 20, **metrics: list[float | None]) -> RunOutputs:
    rows = [MetricRow(i, float(i), name, v) for name, values in metrics.items() for i, v in enumerate(values)]
    return RunOutputs(steps_requested=steps, dt=1.0, metrics=series_from_rows(rows))


def test_find_name_is_lenient_about_spelling() -> None:
    names = ["Queue Length", "busy-tellers", "Predator", "prey"]
    assert find_name("queue_length", names) == "Queue Length"
    assert find_name("busy_tellers", names) == "busy-tellers"
    assert find_name("predators", names) == "Predator"
    assert find_name("prey", names) == "prey"
    assert find_name("balked", names) is None


def test_missing_metric_names_what_was_emitted() -> None:
    result = run_check(lambda c: c.metric("energy"), {"default": outputs(height=[1.0] * 12)})
    assert not result.passed and result.error is None
    assert result.failures == ["metric `energy` was not emitted (metrics emitted: `height`)"]


def test_too_few_samples_and_non_finite_values_abort() -> None:
    few = run_check(lambda c: c.metric("x"), {"default": outputs(x=[1.0] * 3)})
    assert "has 3 samples" in few.failures[0]
    nan = run_check(lambda c: c.metric("x"), {"default": outputs(x=[1.0] * 11 + [None])})
    assert "1 missing or non-finite values (first at step 11)" in nan.failures[0]
    inf = run_check(lambda c: c.metric("x"), {"default": outputs(x=[1.0] * 11 + [float("inf")])})
    assert "non-finite" in inf.failures[0]


def test_expectation_helpers_report_where_they_fail() -> None:
    def check(c: Check) -> None:
        s = c.metric("x")
        c.at_least(s, 0.0)
        c.at_most(s, 3.0)
        c.conserved(s, abs_tol=0.5)
        c.nondecreasing(s)
        c.nonincreasing(s)
        c.whole_numbers(s)

    result = run_check(check, {"default": outputs(x=[1, 1, 1, 2.5, -1, 1, 1, 1, 1, 4, 1, 1])})
    failures = "\n".join(result.failures)
    assert "fell to -1 at step 4" in failures
    assert "rose to 4 at step 9" in failures
    assert "not conserved: 1 at step 0 but 4 at step 9" in failures
    assert "must never decrease but went from 2.5 to -1 at step 4" in failures
    assert "must never increase but went from 1 to 4 at step 9" in failures
    assert "must be a count but is 2.5 at step 3" in failures
    ok = run_check(check, {"default": outputs(x=[1.0] * 12)})
    assert ok.passed and ok.failures == []


def test_window_and_align() -> None:
    def check(c: Check) -> None:
        a = c.metric("a")
        assert list(a.window(0.5, 1.0)) == [10.0 + i for i in range(10, 21)]
        steps, (_, vb) = align(a, c.metric("b"))
        assert list(steps) == list(range(5, 21))
        assert list(vb) == [2.0 * s for s in range(5, 21)]

    rows = [MetricRow(i, float(i), "a", 10.0 + i) for i in range(21)]
    rows += [MetricRow(i, float(i), "b", 2.0 * i) for i in range(5, 21)]
    result = run_check(check, {"default": RunOutputs(20, 1.0, series_from_rows(rows))})
    assert result.passed, result


def test_a_later_value_in_the_same_step_replaces_the_earlier_one() -> None:
    rows = [MetricRow(0, 0.0, "x", 1.0), MetricRow(0, 0.0, "x", 2.0), MetricRow(1, 1.0, "x", 3.0)]
    series = series_from_rows(rows)["x"]
    assert list(series.values) == [2.0, 3.0]


def test_runs_are_looked_up_by_name() -> None:
    def check(c: Check) -> None:
        c.expect(c.metric("x", run="low").last < c.metric("x", run="high").last, "low should be lower")

    data = {"low": outputs(x=[1.0] * 12), "high": outputs(x=[2.0] * 12)}
    assert run_check(check, data).passed
    missing = run_check(check, {"low": data["low"]})
    assert missing.failures == ["run 'high' has no outputs"]
    swapped = run_check(check, {"low": data["high"], "high": data["low"]})
    assert swapped.failures == ["low should be lower"]


def test_a_crashing_check_is_reported_as_a_harness_error() -> None:
    def check(c: Check) -> None:
        raise ZeroDivisionError("oops")

    result = run_check(check, {"default": outputs(x=[1.0] * 12)})
    assert not result.passed
    assert result.error is not None and "ZeroDivisionError" in result.error


def test_spatial_channels() -> None:
    frames = {
        "board": [(0, {"kind": "grid", "values": np.zeros((2, 2))}), (1, {"kind": "grid", "values": np.ones((2, 2))})]
    }
    out = RunOutputs(2, 1.0, {}, _spatial=frames)
    result = run_check(lambda c: c.spatial("Board", "grid"), {"default": out})
    assert result.passed
    wrong_kind = run_check(lambda c: c.spatial("board", "points"), {"default": out})
    assert wrong_kind.failures == ["no points channel named `board` (spatial channels: `board`)"]


@pytest.mark.parametrize("value", [0.0, 1.0])
def test_expect_returns_the_outcome(value: float) -> None:
    c = Check({})
    assert c.expect(value > 0.5, "x") is (value > 0.5)


def test_shows_finds_a_channel_whatever_its_name() -> None:
    frames = {
        "plate": [(0, {"kind": "grid", "values": np.zeros((50, 40))})],
        "walkers": [(0, {"kind": "points", "xy": np.zeros((2000, 2))})],
        "contacts": [(0, {"kind": "network", "nodes": 1000})],
    }
    out = RunOutputs(2, 1.0, {}, _spatial=frames)

    def check(c: Check) -> None:
        assert c.shows("grid", "the plate", shape=(40, 50)) is not None  # either way round
        assert c.shows("points", "the walkers", items=2000) is not None
        assert c.shows("network", "the contacts", items=1000) is not None
        assert c.shows("points", "the cars", items=50) is None
        assert c.shows("grid", "the forest", shape=(60, 60)) is None

    result = run_check(check, {"default": out})
    assert result.error is None
    assert result.failures == [
        "the prompt asks to show the cars, but no points channel of 50 points shows it (it has `walkers`)",
        "the prompt asks to show the forest, but no grid channel of 60 × 60 cells shows it (it has `plate`)",
    ]
