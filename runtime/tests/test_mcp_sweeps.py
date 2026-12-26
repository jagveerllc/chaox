"""chaox mcp's sweep, get_sweep and cancel_sweep (C15): the spec, points and seeds, runs in parallel up to --jobs, the
results in .chaox/sweeps/<id>/, cancelling, and the rules the hosted server shares
(backend/Chaox.Application.Tests/Sweeps)."""

from __future__ import annotations

import json
import math
import os
import subprocess
import sys
import textwrap
import threading
import time
from pathlib import Path

import pytest

pytest.importorskip("mcp")

from chaox._jobs import default_jobs
from chaox._sweep_spec import SpecError, SplitMix64, TooManyRuns, aggregates, param_formatter, parse_spec, stats
from chaox.mcp._contract import output_problems
from chaox.mcp._project import Project
from chaox.mcp._tools import LocalTools, Settings

pytestmark = pytest.mark.anyio

SCHEMA = [
    {"name": "rate", "kind": "number", "default": 0.2, "min": 0, "max": 1},
    {"name": "n", "kind": "integer", "default": 100, "min": 1, "max": 5000},
    {"name": "wrap", "kind": "boolean", "default": True},
    {"name": "layout", "kind": "choice", "default": "grid", "options": ["grid", "random", 3]},
    {"name": "speed", "kind": "number", "default": 2.0},
]

LEVEL = textwrap.dedent(
    """
    import chaox as cx

    params = cx.params(n=cx.integer(10, min=1, max=100), rate=cx.number(0.5, min=0, max=1))
    cx.settings(steps=20)

    def setup(sim):
        sim.x = 0.0

    def step(sim, dt):
        if sim.params.rate > 0.9:
            raise ValueError("too fast")
        sim.x += sim.params.rate * sim.params.n
        cx.metric("level", sim.x + sim.seed)

    def summary(sim):
        return {"final": sim.x, "nested": {"n": sim.params.n}, "ok": True}
    """
)


@pytest.fixture
def anyio_backend():
    return "asyncio"


def spec(args: dict, max_runs: int | None = 10_000):
    return parse_spec(args, SCHEMA, max_runs)


def values(s, axis: str) -> list:
    return list(dict.fromkeys(p[axis] for p in s.points()))


# --- The spec: the same rules as the hosted server ---


def test_a_grid_is_every_combination_the_first_axis_varying_slowest():
    s = spec({"axes": {"rate": [0.1, 0.2], "layout": ["grid", "random", 3]}, "seeds": 2})
    assert (s.point_count, s.total) == (6, 12)
    assert s.points()[:4] == [
        {"rate": 0.1, "layout": "grid"},
        {"rate": 0.1, "layout": "random"},
        {"rate": 0.1, "layout": 3},
        {"rate": 0.2, "layout": "grid"},
    ]


def test_runs_go_through_every_point_with_the_first_seed_before_the_second():
    s = spec({"axes": {"rate": [0.1, 0.2, 0.3]}, "seeds": [7, 9]})
    assert [s.child(i) for i in range(6)] == [(0, 7), (1, 7), (2, 7), (0, 9), (1, 9), (2, 9)]
    assert spec({"axes": {"rate": [0.5]}}).seeds == [1]
    assert spec({"axes": {"rate": [0.5]}, "seeds": 3}).seeds == [1, 2, 3]


def test_ranges_are_spaced_rounded_and_integer_repeats_dropped():
    assert values(spec({"axes": {"rate": {"from": 0, "to": 1, "count": 5}}}), "rate") == [0, 0.25, 0.5, 0.75, 1]
    assert values(spec({"axes": {"rate": {"from": 0.1, "to": 0.3, "count": 3}}}), "rate") == [0.1, 0.2, 0.3]
    log = spec({"axes": {"rate": {"from": 0.001, "to": 1, "count": 4, "log": True}}})
    assert values(log, "rate") == [0.001, 0.01, 0.1, 1]
    dedup = spec({"axes": {"n": {"from": 1, "to": 3, "count": 10}}, "seeds": 2})
    assert values(dedup, "n") == [1, 2, 3] and dedup.total == 6
    assert values(spec({"axes": {"n": {"from": 100, "to": 1000, "count": 4, "log": True}}}), "n") == [
        100,
        215,
        464,
        1000,
    ]
    assert values(spec({"axes": {"n": {"from": 1, "to": 4, "count": 3}}}), "n") == [1, 3, 4]  # 2.5 rounds to 3


def test_random_points_are_the_hosted_servers():
    # backend/Chaox.Application.Tests/Sweeps/SweepSpecTests.cs RandomPoints_AreTheLocalServers asserts the same.
    s = spec(
        {
            "axes": {
                "rate": {"from": 0.1, "to": 0.5},
                "n": {"from": 10, "to": 20},
                "speed": {"from": 0.01, "to": 100, "log": True},
                "layout": ["grid", "random"],
            },
            "mode": "random",
            "samples": 3,
            "sample_seed": 42,
        }
    )
    assert s.points() == [
        {"rate": 0.396625951509, "n": 11, "speed": 0.130138117746, "layout": "grid"},
        {"rate": 0.115212067416, "n": 19, "speed": 0.0747516485412, "layout": "random"},
        {"rate": 0.235972415567, "n": 16, "speed": 0.0660096343717, "layout": "grid"},
    ]
    rng = SplitMix64(0)
    assert [rng.next() for _ in range(3)] == [0xE220A8397B1DCDAF, 0x6E789E6AA1B965F4, 0x06C45D188009454F]


def test_a_random_sweep_records_its_sample_seed_and_draws_within_its_ranges():
    s = spec(
        {"axes": {"n": {"from": 10, "to": 20}, "rate": {"from": 0.2, "to": 0.4}}, "mode": "random", "samples": 300}
    )
    assert s.sample_seed is not None and s.to_json()["sample_seed"] == s.sample_seed
    points = s.points()
    assert sorted({p["n"] for p in points}) == list(range(10, 21))
    assert all(0.2 <= p["rate"] <= 0.4 for p in points)


def searched(s, value) -> list[dict]:
    """A search's points when each try gives ``value(index, point)``, a round at a time."""
    distances: list[float] = []
    while len(points := s.points(distances)) < s.samples:
        distances = [s.goal.distance(value(i, point)) for i, point in enumerate(points)]
    return points


def test_a_searchs_tries_are_the_hosted_servers():
    # backend/Chaox.Application.Tests/Sweeps/SweepSpecTests.cs ASearchsTries_AreTheLocalServers asserts the same.
    s = spec(
        {
            "axes": {
                "rate": {"from": 0.1, "to": 0.5},
                "n": {"from": 10, "to": 20},
                "speed": {"from": 0.01, "to": 100, "log": True},
                "layout": ["grid", "random"],
            },
            "mode": "search",
            "samples": 40,
            "sample_seed": 42,
            "goal": {"metric": "error"},
        }
    )

    def error(i: int, p: dict) -> float | None:
        away = abs(p["rate"] - 0.3) + abs(p["n"] - 14) / 10 + abs(p["speed"] - 2) / 50
        return None if i == 5 else away + (0.5 if p["layout"] == "random" else 0)

    points = searched(s, error)
    assert s.round == 12 and len(s.points()) == 12 and len(points) == 40
    assert [points[i] for i in (0, 1, 12, 23, 24, 35, 36, 39)] == [
        {"rate": 0.41643297286, "n": 19, "speed": 0.153222190151, "layout": "random"},
        {"rate": 0.350446537211, "n": 18, "speed": 0.421741700397, "layout": "grid"},
        {"rate": 0.434189444163, "n": 10, "speed": 16.0892592032, "layout": "grid"},
        {"rate": 0.418298956501, "n": 14, "speed": 0.0147765181686, "layout": "random"},
        {"rate": 0.324887033223, "n": 13, "speed": 6.39797827966, "layout": "grid"},
        {"rate": 0.327173364805, "n": 12, "speed": 0.118725187161, "layout": "grid"},
        {"rate": 0.293040872765, "n": 12, "speed": 5.68177904672, "layout": "grid"},
        {"rate": 0.187979345246, "n": 15, "speed": 3.16496636563, "layout": "grid"},
    ]


def test_a_search_closes_in_on_its_goal():
    axes = {"rate": {"from": 0, "to": 1}, "speed": {"from": 0.1, "to": 1000, "log": True}}

    def height(_: int, p: dict) -> float:
        return 5 - (p["rate"] - 0.37) ** 2 - math.log10(p["speed"] / 20) ** 2

    for aim, best in (("highest", 5.0), (3.5, 3.5)):
        args = {"axes": axes, "mode": "search", "samples": 100, "sample_seed": 1, "goal": {"metric": "h", "aim": aim}}
        s = spec(args)
        points = searched(s, height)
        assert all(0 <= p["rate"] <= 1 and 0.1 <= p["speed"] <= 1000 for p in points)
        assert min(abs(height(0, p) - best) for p in points) < 0.01


def test_a_try_counts_only_when_every_seed_gave_the_number():
    s = spec({"axes": {"rate": [0.1, 0.9]}, "mode": "search", "samples": 20, "seeds": 2, "goal": {"metric": "miss"}})
    assert [s.child(i) for i in range(4)] == [(0, 1), (0, 2), (1, 1), (1, 2)] and s.round_runs == 16

    def runs(*values):
        return [{"status": "completed", "values": {} if v is None else {"summary.miss": v}} for v in values]

    assert s.reached(runs(1, 2)) == 1.5
    assert s.reached(runs(1)) is None and s.reached(runs(1, None)) is None and s.reached([]) is None
    assert s.reached([*runs(1), {"status": "time_limit", "values": {"summary.miss": 1}}]) is None
    # A metric's last value when the summary has no such number; the results' own column names work too.
    assert s.reached([{"status": "completed", "values": {"miss": 3}}] * 2) == 3
    s.goal.metric = "peak.day"
    assert s.reached([{"status": "completed", "values": {"summary.peak.day": 4}}] * 2) == 4
    assert s.reached([{"status": "completed", "values": {"summary.peak\\.day": 5}}] * 2) == 5


def test_a_searchs_aggregates_are_best_first():
    s = spec({"axes": {"rate": [0.1, 0.9]}, "mode": "search", "samples": 8, "goal": {"metric": "miss"}})
    rows = [{"point": p, "status": "completed", "values": {"summary.miss": v}} for p, v in ((0, 3), (1, 1), (3, 2))]
    points = aggregates(s, s.points(), rows, ["summary.miss"], limit=4)
    assert [(p["point"], p["goal"]) for p in points] == [(1, 1), (3, 2), (0, 3), (2, None)]


def test_the_resolved_spec_reads_back_to_the_same_points():
    from chaox._sweep_spec import stored_spec

    for args in (
        {"axes": {"n": {"from": 1, "to": 9, "count": 5}, "wrap": [True, False]}, "seeds": 3, "params": {"rate": 0.4}},
        {
            "axes": {"n": {"from": 1, "to": 9}, "rate": {"from": 0.01, "to": 1, "log": True}},
            "mode": "random",
            "samples": 9,
        },
        {
            "axes": {"n": {"from": 1, "to": 9}, "rate": {"from": 0.01, "to": 1, "log": True}},
            "mode": "search",
            "samples": 9,
            "goal": {"metric": "x", "aim": 2.5},
        },
    ):
        s = spec(args)
        again = stored_spec(json.loads(json.dumps(s.to_json())))
        assert again.points() == s.points() and again.seeds == s.seeds and again.total == s.total
        assert again.to_json() == s.to_json()


@pytest.mark.parametrize(
    ("args", "message"),
    [
        ({"axes": {"beta": [1]}}, "The simulation has no parameter beta"),
        ({"axes": {"rate": [0.5, 1.5]}}, "rate must be within 0 to 1; 1.5 isn't."),
        ({"axes": {"n": [1, 2.5]}}, "n is an integer parameter: 2.5 isn't a whole number."),
        ({"axes": {"wrap": [1]}}, "wrap is a boolean parameter"),
        ({"axes": {"wrap": {"from": 0, "to": 1, "count": 2}}}, "wrap is a boolean parameter: list its values"),
        ({"axes": {"layout": ["hex"]}}, 'layout must be one of "grid", "random", 3.'),
        ({"axes": {"speed": {"from": 0, "to": 1, "count": 3, "log": True}}}, "A log range needs from and to above 0."),
        ({"axes": {"speed": {"from": 0, "to": 1}}}, "A range in a grid needs count"),
        ({"axes": {"n": {"from": 1.2, "to": 1.8, "count": 2}}}, "no whole number lies from 1.2 to 1.8"),
        ({"axes": {}}, "axes must map at least one parameter"),
        ({"axes": {"rate": [0.1]}, "samples": 5}, "samples is for mode random"),
        ({"axes": {"rate": [0.1]}, "mode": "random"}, "A random sweep needs samples"),
        ({"axes": {"rate": [0.1]}, "sample_seed": 5}, "sample_seed is for mode random or search."),
        ({"axes": {"rate": [0.1]}, "seeds": [1, 1]}, "The seeds must differ from each other."),
        ({"axes": {"rate": [0.1]}, "params": {"rate": 0.3}}, "rate is swept (in axes); leave it out of params."),
        ({"axes": {"rate": [0.1]}, "params": {"n": 0}}, "n must be within 1 to 5000; 0 isn't."),
        ({"axes": {"rate": [0.1]}, "params": {"gamma": 1}}, "The simulation has no parameter gamma."),
    ],
)
def test_a_spec_that_doesnt_fit_is_refused_naming_the_field(args, message):
    with pytest.raises(SpecError) as error:
        spec(args)
    assert any(message in p["message"] for p in error.value.problems), error.value.problems


def test_the_run_cap_counts_points_times_seeds():
    assert spec({"axes": {"rate": {"from": 0, "to": 1, "count": 100}}, "seeds": 2}, max_runs=200).total == 200
    with pytest.raises(TooManyRuns) as error:
        spec({"axes": {"rate": {"from": 0, "to": 1, "count": 100}}, "seeds": 3}, max_runs=200)
    assert error.value.maximum == 200 and "300 runs (100 points × 3 seeds)" in error.value.problems[0]["message"]


def test_sweep_column_identities_survive_flattening_and_csv(tmp_path, monkeypatch):
    from chaox import _sweep_spec as sweeps

    metrics = {"summary.peak": 7, "metric.summary.peak": 11, "n": 6, "status": 1}
    rows = [(0, 0, k, v) for k, v in metrics.items()]
    monkeypatch.setattr(sweeps, "verified_metric_rows", lambda *_: iter(rows))
    (tmp_path / "metrics.csv").touch()
    run = {"summary": {"peak": 42, "x.y": 9, "x": {"y": 3}}, "metrics": {"names": list(metrics)}}
    values = sweeps.run_values(tmp_path, run, None)
    assert values["summary.peak"] == 42
    assert values["metric.summary.peak"] == 7
    assert values["metric.metric.summary.peak"] == 11
    assert values["summary.x.y"] == 3
    assert values["summary.x\\.y"] == 9
    spec = parse_spec({"axes": {"beta": [0.1], "n": [100]}, "seeds": 3}, None, None)
    assert sweeps.points_csv(spec, [], list(values)).startswith("point,n,beta,param.n,")
    headers = sweeps.runs_csv(spec, [], list(values)).splitlines()[0].split(",")
    assert "value.status" in headers and "value.n" in headers and len(headers) == len(set(headers))


def test_small_terms_survive_cancellation_in_both_orders():
    assert stats([1e16, 1, -1e16])["mean"] == stats([-1e16, 1, 1e16])["mean"] == 1 / 3


def test_stats_use_the_sample_standard_deviation_undefined_for_one_value():
    assert stats([10.0, 14.0, 12.0]) == {"n": 3, "mean": 12.0, "std": 2.0, "min": 10.0, "max": 14.0}
    assert stats([4.0])["std"] is None
    assert stats([1e308, 1e308])["mean"] == 1e308
    assert stats([1e308, -1e308])["std"] == pytest.approx(1.4142135623730951e308)
    assert stats([]) == {"n": 0, "mean": None, "std": None, "min": None, "max": None}


def test_the_aggregate_counts_only_runs_with_a_result_and_finite_values():
    s = spec({"axes": {"rate": [0.1, 0.2]}, "seeds": 3})
    full = {"steps": 10, "steps_completed": 10, "dt": 0.1}
    rows = [
        {"point": 0, "status": "completed", "values": {"x": 10.0}, "horizon": full},
        {"point": 0, "status": "time_limit", "values": {"x": 14.0, "y": None}, "horizon": full},
        {"point": 0, "status": "failed", "values": {"x": 1000.0}},
        {"point": 1, "status": "running", "values": {}},
    ]
    points = aggregates(s, s.points(), rows, ["x", "y"])
    assert points[0]["n"] == 1 and points[0]["metrics"]["x"]["mean"] == 10.0
    assert points[0]["coverage"] == {"completed": 1, "time_limit": 1, "excluded": 1, "horizon": "common"}
    assert points[0]["metrics"]["y"]["n"] == 0
    assert points[1]["n"] == 0


def test_aggregates_never_pool_early_stops_or_different_horizons():
    s = spec({"axes": {"rate": [0.1, 0.2]}, "seeds": 3})
    full = {"steps": 10, "steps_completed": 10, "dt": 0.1}
    rows = [
        {"point": 0, "status": "completed", "values": {"x": 3}, "horizon": full},
        {"point": 0, "status": "completed", "values": {"x": 90}, "horizon": {**full, "steps_completed": 9}},
        {"point": 0, "status": "time_limit", "values": {"x": 5}, "horizon": full},
        {"point": 1, "status": "completed", "values": {"x": 1}},
    ]
    points = aggregates(s, s.points(), rows, ["x"])
    assert points[0]["metrics"]["x"]["mean"] == 3
    assert points[0]["coverage"] == {"completed": 2, "time_limit": 1, "excluded": 2, "horizon": "common"}
    assert points[1]["n"] == 0
    rows[3]["horizon"] = {**full, "dt": 0.2}
    mixed = aggregates(s, s.points(), rows, ["x"], limit=1)
    assert mixed[0]["coverage"]["horizon"] == "mixed"
    assert mixed[0]["n"] == 0 and mixed[0]["metrics"]["x"]["mean"] is None


def test_swept_values_print_with_the_digits_that_tell_them_apart():
    # A3: a range's values are exact (12 significant digits) in the result; the text rounds them for reading.
    points = spec({"axes": {"rate": {"from": 0.1, "to": 1, "count": 10}, "n": [1, 2]}}).points()
    param = param_formatter(points)
    tenths = ["0.1", "0.2", "0.3", "0.4", "0.5", "0.6", "0.7", "0.8", "0.9", "1"]
    assert [param("rate", p["rate"]) for p in points[::2]] == tenths
    thirds = spec({"axes": {"rate": {"from": 0.1, "to": 0.9, "count": 4}}}).points()
    assert [param_formatter(thirds)("rate", p["rate"]) for p in thirds] == ["0.1", "0.367", "0.633", "0.9"]
    close = param_formatter([{"speed": 1.0}, {"speed": 1.00001}, {"speed": 1.00002}])
    assert [close("speed", v) for v in (1.0, 1.00001, 1.00002)] == ["1", "1.00001", "1.00002"]
    assert param("n", 2) == "2" and param("layout", "grid") == "grid" and param("wrap", True) == "true"
    assert param_formatter([{"rate": 1.5e-05}])("rate", 1.5e-05) == "1.5e-05"


# --- The tools ---


def tools(root: Path, **settings) -> LocalTools:
    return LocalTools(Project(root), Settings(**settings))


async def test_a_sweep_runs_every_point_with_every_seed_and_aggregates_them(tmp_path):
    local = tools(tmp_path, jobs=2)
    args = {
        "code": LEVEL,
        "axes": {"rate": [0.1, 0.5], "n": {"from": 1, "to": 3, "count": 10}},
        "seeds": 2,
        "metrics": ["level"],
        "wait_seconds": 25,
    }
    result, text, is_error = await local.call("sweep", args)

    assert not is_error, result
    assert output_problems("sweep", result) == []
    assert (result["status"], result["total"], result["done"], result["failed"], result["running"]) == (
        "completed",
        12,
        12,
        0,
        0,
    )
    assert result["points_total"] == 6 and result["results_url"] is None and result["url"] is None
    point = result["points"][4]  # rate 0.5, n 2: level ends at 20 steps × 0.5 × 2 + seed
    assert point["params"] == {"rate": 0.5, "n": 2} and point["n"] == 2
    assert point["metrics"]["level"] == {
        "n": 2,
        "mean": 21.5,
        "std": pytest.approx(0.7071067811865476),
        "min": 21.0,
        "max": 22.0,
    }
    assert point["metrics"]["summary.final"]["mean"] == 20.0
    assert "summary.ok" not in point["metrics"], "booleans aren't numbers"
    assert "Sweep" in text and "completed, 12 of 12 runs done" in text
    assert "\n  rate=0.5, n=2 (n=2): level 21.5 ± 0.707107; " in text

    path = Path(result["path"])
    assert path.parent == tmp_path / "sweeps"
    record = json.loads((path / "sweep.json").read_text())
    assert record["spec"]["axes"]["n"] == [1, 2, 3] and record["spec"]["seeds"] == [1, 2]
    assert len(record["runs"]) == 12
    csv = (path / "results.csv").read_text().splitlines()
    assert csv[0] == "point,seed,status,run_id,rate,n,level,summary.final,summary.nested.n"
    assert len(csv) == 13
    assert (path / "points.csv").read_text().startswith("point,n,rate,param.n,level.mean,level.std,level.min,level.max")

    # Its runs are ordinary runs: get_run reads them.
    run_id = record["runs"][0]["run_id"]
    run, _, is_error = await local.call("get_run", {"run_id": run_id})
    assert not is_error and run["status"] == "completed" and run["params"] == {"rate": 0.1, "n": 1}
    again, _, _ = await local.call("get_sweep", {"sweep_id": result["sweep_id"]})
    assert again["points"] == result["points"] and again["status"] == "completed"


async def test_runs_that_fail_count_as_done_and_stay_out_of_the_stats(tmp_path):
    local = tools(tmp_path, jobs=2)
    result, _, is_error = await local.call(
        "sweep", {"code": LEVEL, "axes": {"rate": [0.5, 0.95]}, "seeds": 2, "steps": 5, "wait_seconds": 25}
    )

    assert not is_error
    assert (result["status"], result["done"], result["failed"]) == ("completed", 4, 2)
    assert result["points"][1]["n"] == 0 and result["points"][1]["metrics"]["level"]["mean"] is None


async def test_a_sweep_where_every_run_fails_ends_failed(tmp_path):
    local = tools(tmp_path, jobs=2)
    result, _, _ = await local.call("sweep", {"code": LEVEL, "axes": {"rate": [0.95, 1.0]}, "wait_seconds": 25})

    assert result["status"] == "failed"
    # The answer names the first run and says why it failed.
    assert result["error"]["code"] == "no-results" and result["error"]["message"].endswith("ValueError: too fast")


async def test_a_search_answers_with_its_best_try_first(tmp_path):
    local = tools(tmp_path, jobs=2)
    args = {
        "code": LEVEL,
        "axes": {"rate": {"from": 0, "to": 0.9}},
        "mode": "search",
        "samples": 24,
        "sample_seed": 3,
        "goal": {"metric": "final", "aim": 100},
        "wait_seconds": 25,
    }
    result, text, is_error = await local.call("sweep", args)

    assert not is_error, result
    assert output_problems("sweep", result) == []
    assert (result["status"], result["total"], result["done"]) == ("completed", 24, 24)
    misses = [abs(point["goal"] - 100) for point in result["points"]]
    assert misses == sorted(misses) and misses[0] < 5, "final is 200 × rate"
    assert "Search for final near 100: the best try is point " in text


async def test_sweep_runs_go_at_most_jobs_at_once_and_leave_run_simulation_its_runs(tmp_path):
    slow = LEVEL.replace("def summary(sim):", "def summary(sim):\n    import time; time.sleep(0.6)")
    local = tools(tmp_path, jobs=1, max_runs=1)
    most = 0
    stop = threading.Event()

    def watch():
        nonlocal most
        while not stop.is_set():
            most = max(most, len(local.sweep_runs))
            time.sleep(0.01)

    watcher = threading.Thread(target=watch)
    watcher.start()
    try:
        started, _, _ = await local.call(
            "sweep", {"code": slow, "axes": {"n": [1, 2, 3]}, "steps": 2, "wait_seconds": 0}
        )
        assert started["status"] in ("queued", "running")
        # Runs of sweeps don't count towards max_runs.
        run, _, is_error = await local.call("run_simulation", {"code": LEVEL, "steps": 2, "wait_seconds": 25})
        assert not is_error and run["status"] == "completed"
        ended, _, _ = await local.call("get_sweep", {"sweep_id": started["sweep_id"], "wait_seconds": 25})
    finally:
        stop.set()
        watcher.join()
    assert ended["status"] == "completed" and ended["done"] == 3
    assert most == 1


async def test_bad_sweeps_are_tool_errors(tmp_path):
    local = tools(tmp_path, max_sweep_runs=10)

    unknown, _, is_error = await local.call("sweep", {"code": LEVEL, "axes": {"beta": [1]}})
    assert is_error and unknown["error"]["code"] == "invalid-input"
    assert "axes.beta" in unknown["error"]["message"]
    too_many, _, _ = await local.call("sweep", {"code": LEVEL, "axes": {"n": list(range(1, 12))}})
    assert too_many["error"]["code"] == "limit-reached" and too_many["error"]["detail"] == {
        "limit": "max_sweep_runs",
        "max": 10,
    }
    broken, _, _ = await local.call("sweep", {"code": "import chaox as cx\nx = (\n", "axes": {"n": [1]}})
    assert broken["error"]["code"] == "invalid-input" and "line 2" in broken["error"]["message"]
    neither, _, _ = await local.call("sweep", {"axes": {"n": [1]}})
    assert neither["error"]["code"] == "invalid-input"
    schema, _, _ = await local.call("sweep", {"code": LEVEL, "axes": {"n": []}})
    assert schema["error"]["code"] == "invalid-input"
    missing, _, _ = await local.call("get_sweep", {"sweep_id": "no-such-sweep"})
    assert missing["error"]["code"] == "not-found"
    sneaky, _, _ = await local.call("get_sweep", {"sweep_id": "../runs"})
    assert sneaky["error"]["code"] == "not-found"
    assert not (tmp_path / "sweeps").exists() or not any((tmp_path / "sweeps").iterdir())


async def test_a_saved_simulation_can_be_swept(tmp_path):
    local = tools(tmp_path, jobs=2)
    saved, _, _ = await local.call("save_simulation", {"code": LEVEL, "name": "Level"})
    result, _, is_error = await local.call(
        "sweep", {"simulation_id": saved["simulation_id"], "axes": {"n": [1, 2]}, "steps": 3, "wait_seconds": 25}
    )

    assert not is_error and result["status"] == "completed"
    record = json.loads((Path(result["path"]) / "sweep.json").read_text())
    assert record["simulation_id"] == saved["simulation_id"] and record["version"] == 1


async def test_a_sweep_whose_server_stopped_is_partial(tmp_path):
    first = tools(tmp_path, jobs=1)
    started, _, _ = await first.call("sweep", {"code": LEVEL, "axes": {"n": [1, 2]}, "steps": 2, "wait_seconds": 25})
    path = Path(started["path"])
    record = json.loads((path / "sweep.json").read_text())
    # As if a server that is gone was in the middle of it.
    dead = subprocess.run([sys.executable, "-c", "import os; print(os.getpid())"], capture_output=True, text=True)
    record.update(status="running", owner_pid=int(dead.stdout), done=1, total=2)
    record["runs"][1]["status"] = "running"
    (path / "sweep.json").write_text(json.dumps(record))

    later = tools(tmp_path)
    result, _, is_error = await later.call("get_sweep", {"sweep_id": started["sweep_id"]})

    assert not is_error and output_problems("get_sweep", result) == []
    assert result["status"] == "partial" and result["error"]["code"] == "server-stopped"
    assert result["running"] == 0 and result["points"][0]["n"] == 1


SLOW = LEVEL.replace("def step(sim, dt):\n", "def step(sim, dt):\n    import time; time.sleep(0.2)\n")


async def test_cancel_sweep_stops_its_runs_and_keeps_the_ones_that_ended(tmp_path):
    local = tools(tmp_path, jobs=2)
    started, _, _ = await local.call("sweep", {"code": SLOW, "axes": {"n": list(range(1, 11))}, "wait_seconds": 0})
    sweep_id = started["sweep_id"]
    # Let the first runs (two at a time) go.
    deadline = time.monotonic() + 30
    while local.sweeps[sweep_id].snapshot()["status"] == "queued" and time.monotonic() < deadline:
        time.sleep(0.05)

    result, text, is_error = await local.call("cancel_sweep", {"sweep_id": sweep_id})

    assert not is_error and output_problems("cancel_sweep", result) == []
    assert result["status"] == "canceled" and result["running"] == 0
    assert 0 < result["done"] < result["total"] == 10
    assert text.startswith(f"Cancelled sweep {sweep_id}:")
    record = json.loads((Path(result["path"]) / "sweep.json").read_text())
    stopped = [r for r in record["runs"] if r["status"] == "canceled"]
    assert stopped and record["done"] == len(record["runs"]) and record["failed"] == len(stopped)
    # A cancelled run is a run that ended canceled; no more runs start.
    run, _, _ = await local.call("get_run", {"run_id": stopped[0]["run_id"]})
    assert run["status"] == "canceled" and "cancelled" in run["error"]["message"]
    time.sleep(0.5)
    assert len(json.loads((Path(result["path"]) / "sweep.json").read_text())["runs"]) == len(record["runs"])
    assert local.sweep_runs == set() and local.sweep_slots.acquire(blocking=False), "every slot is free again"
    local.sweep_slots.release()

    again, again_text, again_error = await local.call("cancel_sweep", {"sweep_id": sweep_id})
    assert not again_error and again["status"] == "canceled" and again["done"] == result["done"]
    assert "had ended already (canceled)" in again_text


async def test_a_sweep_cancelled_as_it_starts_starts_nothing_more(tmp_path):
    local = tools(tmp_path, jobs=1)
    started, _, _ = await local.call("sweep", {"code": SLOW, "axes": {"n": [1, 2, 3, 4]}, "wait_seconds": 0})
    result, _, _ = await local.call("cancel_sweep", {"sweep_id": started["sweep_id"]})
    time.sleep(0.5)
    ended, _, _ = await local.call("get_sweep", {"sweep_id": started["sweep_id"]})

    assert result["status"] == ended["status"] == "canceled"
    assert ended["done"] <= 1 and ended["running"] == 0 and ended["done"] == result["done"]


async def test_cancel_sweep_answers_after_a_run_it_caught_starting(tmp_path):
    # cancel_sweep arrives while the sweep's first run is being launched (not yet in the record): the answer waits
    # for that run to be stopped and recorded, so it is final.
    local = tools(tmp_path, jobs=1)
    launching, launch = threading.Event(), local._launch

    def slow_launch(**kwargs):
        launching.set()
        time.sleep(0.5)
        return launch(**kwargs)

    local._launch = slow_launch
    started, _, _ = await local.call("sweep", {"code": SLOW, "axes": {"n": [1, 2, 3, 4]}, "wait_seconds": 0})
    assert launching.wait(10)
    result, _, is_error = await local.call("cancel_sweep", {"sweep_id": started["sweep_id"]})
    time.sleep(0.5)
    ended, _, _ = await local.call("get_sweep", {"sweep_id": started["sweep_id"]})

    assert not is_error and result["status"] == ended["status"] == "canceled"
    assert result["done"] == ended["done"] == 1 and result["running"] == ended["running"] == 0
    record = json.loads((Path(result["path"]) / "sweep.json").read_text())
    assert [r["status"] for r in record["runs"]] == ["canceled"]


async def test_cancelling_a_sweep_that_ended_changes_nothing(tmp_path):
    local = tools(tmp_path, jobs=2)
    done, _, _ = await local.call("sweep", {"code": LEVEL, "axes": {"n": [1, 2]}, "steps": 2, "wait_seconds": 25})
    assert done["status"] == "completed"

    result, text, is_error = await local.call("cancel_sweep", {"sweep_id": done["sweep_id"]})
    later, later_text, _ = await tools(tmp_path).call("cancel_sweep", {"sweep_id": done["sweep_id"]})

    assert not is_error and result["status"] == "completed" and result["points"] == done["points"]
    assert "had ended already (completed)" in text
    assert later["status"] == "completed" and "changed nothing" in later_text, "a later server reads the record"


async def test_cancel_sweep_errors(tmp_path):
    local = tools(tmp_path, jobs=1)
    missing, _, is_error = await local.call("cancel_sweep", {"sweep_id": "no-such-sweep"})
    sneaky, _, _ = await local.call("cancel_sweep", {"sweep_id": "../runs"})
    assert is_error and missing["error"]["code"] == "not-found" and sneaky["error"]["code"] == "not-found"

    started, _, _ = await local.call("sweep", {"code": LEVEL, "axes": {"n": [1, 2]}, "steps": 2, "wait_seconds": 25})
    path = Path(started["path"])
    record = json.loads((path / "sweep.json").read_text())
    # Another live chaox mcp runs it (this test's parent process stands in for it): only that one can cancel it.
    record.update(status="running", owner_pid=os.getppid())
    (path / "sweep.json").write_text(json.dumps(record))
    elsewhere, text, is_error = await tools(tmp_path).call("cancel_sweep", {"sweep_id": started["sweep_id"]})
    assert is_error and elsewhere["error"]["code"] == "unavailable" and str(os.getppid()) in text
    # Its server is gone: it is partial already, and stays so.
    dead = subprocess.run([sys.executable, "-c", "import os; print(os.getpid())"], capture_output=True, text=True)
    record.update(owner_pid=int(dead.stdout))
    (path / "sweep.json").write_text(json.dumps(record))
    gone, gone_text, is_error = await tools(tmp_path).call("cancel_sweep", {"sweep_id": started["sweep_id"]})
    assert not is_error and gone["status"] == "partial" and "had ended already (partial)" in gone_text


def test_jobs_default_to_half_the_cpus():
    assert default_jobs() == max(1, (os.cpu_count() or 2) // 2)
    out = subprocess.run([sys.executable, "-m", "chaox", "mcp", "--help"], capture_output=True, text=True)
    assert "--jobs" in out.stdout and "--max-sweep-runs" in out.stdout
