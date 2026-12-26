"""``chaox sweep`` and ``chaox compare``: sweeps and comparisons on this machine, end to end through the command."""

from __future__ import annotations

import contextlib
import csv
import json
import os
import re
import signal
import subprocess
import sys
import time
from pathlib import Path

import pytest

from chaox._sweep_spec import parse_spec
from chaox.cli import main
from conftest import sim

EXAMPLES = Path(__file__).resolve().parents[1] / "examples"

SIM = sim(
    """
    params = cx.params(
        k=cx.integer(2, min=1, max=10),
        rate=cx.number(0.5, min=0.01, max=10),
        mode=cx.choice("a", ["a", "b", "c, d"]),
    )
    cx.settings(steps=5, dt=1)

    def setup(sim):
        if sim.params.k == 7:
            raise ValueError("k=7 is unlucky")
        sim.x = 0.0

    def step(sim, dt):
        sim.x += sim.params.k * sim.params.rate + sim.rng.normal(0, 0.01)
        cx.metric("x", sim.x)

    def summary(sim):
        return {"x": sim.x, "mode": sim.params.mode}
    """
)


@pytest.fixture
def sim_file(tmp_path: Path) -> Path:
    path = tmp_path / "model.py"
    path.write_text(SIM)
    return path


def cli(args, capsys):
    code = main([str(a) for a in args])
    out, err = capsys.readouterr()
    return code, out, err


def rows(path: Path) -> list[dict[str, str]]:
    with path.open(newline="") as f:
        return list(csv.DictReader(f))


# --- chaox sweep ---


def test_a_grid_sweep_of_an_example(tmp_path, capsys):
    out = tmp_path / "sweep"
    code, text, err = cli(
        [
            "sweep",
            EXAMPLES / "basic_counter.py",
            "-p",
            "increment=1:5:3",
            "--seeds",
            "2",
            "--steps",
            "10",
            "--out",
            out,
        ],
        capsys,
    )
    assert code == 0, err
    assert text.startswith(
        "Sweep of basic_counter.py: completed, 6 of 6 runs ended (0 without a result), 3 points × 2 seeds"
    )
    # The points table: each point's mean ± std over its seeds.
    assert re.search(r"point\s+increment\s+n\s+summary\.counter", text)
    assert re.search(r"^\s+2\s+5\s+2\s+50 ± 0", text, re.M)
    record = json.loads((out / "sweep.json").read_text())
    assert record["status"] == "completed" and record["total"] == 6 and record["file"] == "basic_counter.py"
    results = rows(out / "results.csv")
    assert [(r["point"], r["seed"], r["increment"], r["summary.counter"]) for r in results] == [
        ("0", "1", "1", "10"),
        ("1", "1", "3", "30"),
        ("2", "1", "5", "50"),
        ("0", "2", "1", "10"),
        ("1", "2", "3", "30"),
        ("2", "2", "5", "50"),
    ]
    points = rows(out / "points.csv")
    assert [(p["increment"], p["n"], p["counter.mean"]) for p in points] == [
        ("1", "2", "10"),
        ("3", "2", "30"),
        ("5", "2", "50"),
    ]
    # Every run is an ordinary recording, under runs/.
    for r in results:
        run = json.loads((out / "runs" / r["run_id"] / "run.json").read_text())
        assert (
            run["status"] == "completed" and run["steps"] == 10 and run["params"] == {"increment": int(r["increment"])}
        )


def test_a_random_sweep_draws_again_with_its_sample_seed(sim_file, tmp_path, capsys):
    args = ["sweep", sim_file, "-p", "k=1:6", "-p", "mode=a,b", "-p", "rate=2", "--samples", "4", "--json"]
    code, text, _ = cli([*args, "--out", tmp_path / "one"], capsys)
    assert code == 0
    first = json.loads(text)
    assert first["spec"]["mode"] == "random" and first["total"] == 4
    seed = first["spec"]["sample_seed"]
    code, text, _ = cli([*args, "--sample-seed", seed, "--out", tmp_path / "two"], capsys)
    second = json.loads(text)
    assert [p["params"] for p in second["points"]] == [p["params"] for p in first["points"]]
    for point in second["points"]:
        assert 1 <= point["params"]["k"] <= 6 and point["params"]["mode"] in ("a", "b")
    # A fixed value is the spec's, the same for every run.
    assert second["spec"]["params"] == {"rate": 2}
    run_id = rows(tmp_path / "two" / "results.csv")[0]["run_id"]
    assert json.loads((tmp_path / "two" / "runs" / run_id / "run.json").read_text())["params"]["rate"] == 2
    # The printed report says how to draw them again.
    code, text, _ = cli([*args[:-1], "--sample-seed", seed, "--out", tmp_path / "three"], capsys)
    assert f"sample seed {seed} (--sample-seed {seed} draws the same ones again)" in text


def test_a_search_tries_settings_until_one_comes_near(sim_file, tmp_path, capsys):
    # x ends at 5 steps × k × rate, so 12 needs a rate near 1.2.
    args = ["sweep", sim_file, "-p", "rate=0.1:3", "--samples", "24", "--sample-seed", "5", "--near", "x=12"]
    code, text, err = cli([*args, "--out", tmp_path / "one"], capsys)
    assert code == 0, err
    assert text.startswith("Sweep of model.py: completed, 24 of 24 runs ended (0 without a result), 24 points × 1 seed")
    assert "Search for x near 12: the best try is point " in text
    record = json.loads((tmp_path / "one" / "sweep.json").read_text())
    assert record["spec"]["mode"] == "search" and record["spec"]["goal"] == {"metric": "x", "aim": 12}

    # The same seed tries the same settings, and the best is first in the results.
    code, text, _ = cli([*args, "--json", "--out", tmp_path / "two"], capsys)
    points = json.loads(text)["points"]
    misses = [abs(point["goal"] - 12) for point in points]
    assert misses == sorted(misses) and misses[0] < 0.5
    assert points[0]["params"]["rate"] == pytest.approx(1.2, abs=0.05)
    assert (tmp_path / "one" / "points.csv").read_text() == (tmp_path / "two" / "points.csv").read_text()


@pytest.mark.parametrize(
    ("k", "goal", "status", "why"),
    [
        ("6", "y", "partial", "The search stopped after 8 runs: none of them gave the number y. They gave x."),
        ("7", "x", "failed", "None of the sweep's runs ended with a result."),
    ],
)
def test_a_search_with_nothing_to_go_by_stops_after_its_first_round(sim_file, tmp_path, capsys, k, goal, status, why):
    args = ["sweep", sim_file, "-p", f"k={k}", "-p", "rate=0.1:3", "--samples", "24", "--lowest", goal]
    code, text, _ = cli([*args, "--out", tmp_path / "s"], capsys)
    assert code == 1
    assert status in text.splitlines()[0] and why in text
    assert len(rows(tmp_path / "s" / "results.csv")) == 8


def test_lists_seeds_and_metrics(sim_file, tmp_path, capsys):
    out = tmp_path / "s"
    code, text, err = cli(
        [
            "sweep",
            sim_file,
            "-p",
            "k=1,4",
            "-p",
            "rate=0.5:2:2:log",
            "--seeds",
            "3,9",
            "--metric",
            "x",
            "--out",
            out,
            "--json",
        ],
        capsys,
    )
    assert code == 0, err
    result = json.loads(text)
    # A list, a log range and seeds as a list.
    assert sorted((p["params"]["k"], p["params"]["rate"]) for p in result["points"]) == [
        (1, 0.5),
        (1, 2.0),
        (4, 0.5),
        (4, 2.0),
    ]
    assert result["spec"]["seeds"] == [3, 9] and result["columns"][0] == "x"
    assert {r["seed"] for r in rows(out / "results.csv")} == {"3", "9"}
    # A choice whose option has a comma in it is one value, not a list.
    code, text, err = cli(
        ["sweep", sim_file, "-p", "k=1,2", "-p", "mode=c, d", "--out", tmp_path / "c", "--json"], capsys
    )
    assert code == 0, err
    assert json.loads(text)["spec"]["params"] == {"mode": "c, d"}


def test_runs_without_a_result_are_counted_and_the_sweep_still_completes(sim_file, tmp_path, capsys):
    out = tmp_path / "s"
    code, text, _ = cli(["sweep", sim_file, "-p", "k=6,7,8", "--out", out], capsys)
    assert code == 0
    assert "3 of 3 runs ended (1 without a result)" in text
    failed = [r for r in rows(out / "results.csv") if r["status"] == "failed"]
    assert [r["k"] for r in failed] == ["7"]
    record = json.loads((out / "sweep.json").read_text())
    [run] = [r for r in record["runs"] if r["status"] == "failed"]
    assert "unlucky" in run["error"]
    # The report says which and why.
    assert re.search(r"Runs without a result:\n  0001-p1-s1 \(failed\): line \d+: ValueError: k=7 is unlucky", text)


def test_a_sweep_with_no_result_at_all_fails(sim_file, tmp_path, capsys):
    code, text, _ = cli(["sweep", sim_file, "-p", "k=7,7", "--out", tmp_path / "s"], capsys)
    assert code == 1
    assert "failed" in text.splitlines()[0]
    assert "None of the sweep's runs ended with a result. The first, 0000-p0-s1: line" in text
    assert "unlucky" in text


def test_a_file_that_does_not_load_is_not_swept(tmp_path, capsys):
    broken = tmp_path / "broken.py"
    broken.write_text("import chaox as cx\ndef setup(sim)\n    pass\n")
    code, _, err = cli(["sweep", broken, "-p", "k=1,2"], capsys)
    assert code == 1
    assert "broken.py can't be swept: line 2" in err and "chaox check" in err
    assert not (tmp_path / ".chaox").exists()


@pytest.mark.parametrize(
    ("args", "message"),
    [
        ([], "nothing to sweep"),
        (["-p", "rate=2"], "nothing to sweep"),
        (["-p", "k=1:5"], "a range in a grid needs N"),
        (["-p", "k=1:50:3"], "k"),
        (["-p", "nope=1,2"], "unknown parameter 'nope'"),
        (["-p", "k=1,2", "-p", "k=3"], "k is given twice"),
        (["-p", "k=1,2", "--seeds", "0"], "--seeds"),
        (["-p", "k=1,2", "--sample-seed", "3"], "--sample-seed goes with --samples"),
        (["-p", "k=1:5", "--lowest", "x"], "a search needs --samples N"),
        (["-p", "k=1:5", "--samples", "9", "--near", "x"], "--near 'x': expected NAME=NUMBER"),
        (["-p", "k=1:5", "--samples", "9", "--near", "x=nan"], "expected NAME=NUMBER"),
        (
            ["-p", "k=1:10:10", "-p", "rate=1:2:10", "--seeds", "3"],
            "300 runs (100 points × 3 seeds); chaox sweep runs at most 200",
        ),
        (["-p", "k=1:10:10", "--max-runs", "5"], "unless --max-runs allows more"),
    ],
)
def test_usage_errors_exit_2_and_run_nothing(sim_file, tmp_path, capsys, monkeypatch, args, message):
    monkeypatch.chdir(tmp_path)
    code, _, err = cli(["sweep", sim_file, *args], capsys)
    assert code == 2
    assert message in err
    assert not (tmp_path / ".chaox").exists()


def test_out_must_be_new_or_empty(sim_file, tmp_path, capsys):
    (tmp_path / "taken").mkdir()
    (tmp_path / "taken" / "x").write_text("x")
    code, _, err = cli(["sweep", sim_file, "-p", "k=1,2", "--out", tmp_path / "taken"], capsys)
    assert code == 2 and "isn't an empty directory" in err
    (tmp_path / "empty").mkdir()
    assert cli(["sweep", sim_file, "-p", "k=1,2", "--out", tmp_path / "empty", "--quiet"], capsys)[:2] == (0, "")


def test_the_default_directory_and_the_limits_are_the_mcp_sweeps(sim_file, tmp_path, capsys, monkeypatch):
    monkeypatch.chdir(tmp_path)
    code, text, _ = cli(["sweep", sim_file, "-p", "k=1,2"], capsys)
    assert code == 0
    [made] = (tmp_path / ".chaox" / "sweeps").iterdir()
    assert re.fullmatch(r"\d{8}-\d{6}-model", made.name)
    assert f"Results: {Path('.chaox') / 'sweeps' / made.name}/results.csv" in text
    # The spec is read by the same function as chaox mcp's sweep tool.
    record = json.loads((made / "sweep.json").read_text())
    schema = [{"name": "k", "type": "integer", "default": 2, "min": 1, "max": 10}]
    assert parse_spec({"axes": {"k": [1, 2]}}, schema, 200).to_json()["axes"] == record["spec"]["axes"]


@pytest.mark.skipif(sys.platform == "win32", reason="sends SIGINT")
def runs_going_in(directory: Path) -> list[str]:
    """The processes working in a directory (runs work in their own), where the system lists them."""
    going = []
    for cwd in Path("/proc").glob("[0-9]*/cwd"):
        with contextlib.suppress(OSError):
            if Path(os.readlink(cwd)).is_relative_to(directory):
                going.append(cwd.parent.name)
    return going


def test_ctrl_c_stops_every_run_and_keeps_what_ended(tmp_path):
    slow = tmp_path / "slow.py"
    slow.write_text(
        sim(
            """
            import time
            params = cx.params(k=cx.integer(1, min=1, max=100))
            cx.settings(steps=1000, dt=1)

            def setup(sim):
                if sim.params.k > 1:
                    time.sleep(60)

            def step(sim, dt):
                cx.metric("k", sim.params.k)
            """
        )
    )
    out = tmp_path / "s"
    process = subprocess.Popen(
        [sys.executable, "-m", "chaox", "sweep", str(slow), "-p", "k=1:4:4", "--jobs", "4", "--out", str(out)],
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
    )
    try:
        deadline = time.monotonic() + 60
        while time.monotonic() < deadline:
            record = json.loads((out / "sweep.json").read_text()) if (out / "sweep.json").exists() else {}
            if record.get("done") == 1:
                break
            time.sleep(0.2)
        assert record.get("done") == 1, "the first run didn't end"
        assert len(runs_going_in(out)) == (3 if sys.platform == "linux" else 0)
        process.send_signal(signal.SIGINT)
        assert process.wait(30) == 130
        text = process.stdout.read()
        assert "canceled" in text.splitlines()[0]
        record = json.loads((out / "sweep.json").read_text())
        assert record["status"] == "canceled" and "Ctrl-C" in record["error"]["message"]
        assert [r["status"] for r in record["runs"]] == ["completed", "canceled", "canceled", "canceled"]
        # The stopped runs left nothing behind, and no run's process is left.
        assert sorted(p.name for p in (out / "runs").iterdir()) == [record["runs"][0]["run_id"]]
        assert not runs_going_in(out)
    finally:
        if process.poll() is None:
            process.kill()
            process.wait()


# --- chaox compare ---


@pytest.fixture
def runs(sim_file, tmp_path, capsys) -> list[Path]:
    made = []
    for k, mode in [(2, "a"), (5, "b"), (7, "a")]:
        out = tmp_path / f"run-k{k}"
        main(["run", str(sim_file), "-p", f"k={k}", "-p", f"mode={mode}", "--seed", "4", "--out", str(out), "--quiet"])
        made.append(out)
    capsys.readouterr()
    return made


def test_compare_shows_what_differs_and_each_metric(runs, capsys):
    code, text, err = cli(["compare", *runs], capsys)
    assert code == 0, err
    # The runs by their directories' names, the parameters that differ, each metric's last value.
    for name in ("run-k2", "run-k5", "run-k7"):
        assert name in text
    assert "Parameters that differ: k, mode.\nSame in every run: rate=0.5." in text
    assert "| run | status | seed | k | mode | x (last) |" in text
    assert re.search(r"^\| run-k5 \| completed \| 4 \| 5 \| b \| 12\.\d+ \|$", text, re.M)
    assert "Run run-k7 error: ValueError: k=7 is unlucky" in text


def test_compare_json_is_compare_runs_result(runs, capsys):
    code, text, _ = cli(["compare", runs[0], runs[1], "--json", "--points", "3", "--metric", "x"], capsys)
    assert code == 0
    result = json.loads(text)
    assert [r["run_id"] for r in result["runs"]] == ["run-k2", "run-k5"]
    assert result["params"] == {"k": [2, 5], "mode": ["a", "b"]} and result["same_params"] == {"rate": 0.5}
    assert list(result["metrics"]) == ["x"]
    x = result["metrics"]["x"]
    assert len(x["last"]) == 2 and x["last"][1] > x["last"][0]
    assert all(len(points) == 3 for points in x["points"])


def test_compare_of_runs_with_the_same_name_labels_them_by_path(sim_file, tmp_path, capsys):
    for side in ("left", "right"):
        main(["run", str(sim_file), "--out", str(tmp_path / side / "run"), "--quiet"])
    capsys.readouterr()
    code, text, _ = cli(["compare", tmp_path / "left" / "run", tmp_path / "right" / "run", "--json"], capsys)
    assert code == 0
    labels = [r["run_id"] for r in json.loads(text)["runs"]]
    assert len(set(labels)) == 2 and all(label.endswith("run") for label in labels)


def test_a_sweeps_runs_can_be_compared(sim_file, tmp_path, capsys):
    out = tmp_path / "s"
    assert cli(["sweep", sim_file, "-p", "k=1,3", "--out", out, "--quiet"], capsys)[0] == 0
    code, text, _ = cli(["compare", *sorted((out / "runs").iterdir())], capsys)
    assert code == 0 and "Parameters that differ: k." in text
    assert re.search(r"^\| 0001-p1-s1 \| completed \| 1 \| 3 \| 7\.\d+ \|$", text, re.M)


@pytest.mark.parametrize(
    ("make", "message"),
    [
        (lambda runs, tmp: [runs[0]], "give 2 to 6 run directories"),
        (lambda runs, tmp: [runs[0]] * 7, "give 2 to 6 run directories"),
        (lambda runs, tmp: [runs[0], runs[0]], "twice"),
        (lambda runs, tmp: [runs[0], tmp / "missing"], "not a directory"),
        (lambda runs, tmp: [runs[0], tmp], "run.json"),
    ],
)
def test_compare_usage_errors(runs, tmp_path, capsys, make, message):
    code, _, err = cli(["compare", *make(runs, tmp_path)], capsys)
    assert code == 2
    assert message in err
