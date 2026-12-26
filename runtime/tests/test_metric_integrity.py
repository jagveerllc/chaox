"""C4 metrics used for local agent summaries, comparisons, and experiment results."""

import json

import pytest

from chaox._compare import run_result
from chaox._results import inspect_metric, metric_summaries
from chaox._sweep_spec import run_values

RUN = {
    "format": "chaox-run/1",
    "metrics": {"rows": 3, "names": ["x", "y"]},
    "steps_completed": 2,
    "status": "completed",
    "summary": {"final": 7},
}
FIRST = "step,t,name,value\n0,0,x,5\n0,0,y,\n"


@pytest.mark.parametrize(
    "tail",
    [
        "",
        "1,0.5,x,34",
        "0,0,x,345\n",
        "1,0.5,x,bad\n",
        "3,0.5,x,345\n",
        "1,0.5, ,34\n",
        "1,0.5,x,1_0\n",
        "1,,x,34\n",
        "1,0.5,x,NaN\n",
        "1,0.5,x,0x12\n",
        "1,0.5,x,34\n\n",
    ],
)
def test_partial_stream_cannot_supply_a_last_value_or_statistics(tmp_path, tail):
    path = tmp_path / "metrics.csv"
    path.write_text(FIRST + tail)
    (tmp_path / "run.json").write_text(json.dumps(RUN))
    assert run_values(tmp_path, RUN, ["x"]) == {"summary.final": 7}
    assert run_result(tmp_path, "run")["metrics"] == {}
    with pytest.raises(ValueError):
        # Even when reading only y, all recording rows must validate.
        inspect_metric(path, RUN, {"metric": "y", "run_id": "run"})


def test_quoted_names_and_scientific_notation_survive_validation(tmp_path):
    name = 'with,quotes" and\r\nnewlines ' + "🧪" * 170
    path = tmp_path / "metrics.csv"
    escaped = name.replace('"', '""')
    path.write_bytes(f'step,t,name,value\r\n1,+.5,"{escaped}",-.34e+3\r\n'.encode())
    run = {**RUN, "metrics": {"rows": 1, "names": [name]}}
    assert metric_summaries(path, run)[name]["last"] == -340
    assert run_values(tmp_path, run, None)[name] == -340


def test_overflowing_sum_has_a_finite_mean_and_missing_values_stay_missing(tmp_path):
    path = tmp_path / "metrics.csv"
    path.write_text("step,t,name,value\n0,0,x,1e308\n0,0,y,\n1,0.5,x,1e308\n")
    metrics = metric_summaries(path, RUN)
    assert metrics["x"]["mean"] == 1e308
    assert metrics["y"]["mean"] is None
    assert run_values(tmp_path, RUN, None) == {"summary.final": 7, "x": 1e308, "y": None}


@pytest.mark.parametrize("rows", [0, 3])
def test_missing_metric_file_preserves_the_separate_summary_and_no_last_readings(tmp_path, rows):
    run = {**RUN, "metrics": {"rows": rows, "names": ["x", "y"] if rows else []}}
    (tmp_path / "run.json").write_text(json.dumps(run))
    assert run_values(tmp_path, run, None) == {"summary.final": 7}
    assert run_result(tmp_path, "run")["metrics"] == {}
