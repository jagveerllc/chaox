from __future__ import annotations

import io
import json
import subprocess
import sys
from pathlib import Path

import pytest

import chaox as cx
from chaox.cli import main
from conftest import sim

SIM = sim(
    """
    params = cx.params(n=cx.integer(5, min=1, max=50), rate=0.5, wrap=True, mode=cx.choice("a", ["a", "b"]))
    cx.settings(steps=30, dt=0.5)

    def setup(sim):
        print("hello from setup")

    def step(sim, dt):
        cx.metric("n", sim.params.n)
        cx.metric("rate", sim.params.rate)

    def summary(sim):
        return {"n": sim.params.n, "rate": sim.params.rate, "wrap": sim.params.wrap, "mode": sim.params.mode}
    """
)


@pytest.fixture
def sim_file(tmp_path: Path) -> Path:
    path = tmp_path / "model.py"
    path.write_text(SIM)
    return path


def run_cli(args, capsys, monkeypatch=None, stdin=None):
    if stdin is not None:
        monkeypatch.setattr(sys, "stdin", io.StringIO(stdin))
    code = main([str(a) for a in args])
    out, err = capsys.readouterr()
    return code, out, err


def test_run_with_params_writes_a_recording(sim_file, tmp_path, capsys):
    out_dir = tmp_path / "out"
    code, out, err = run_cli(
        [
            "run",
            sim_file,
            "-p",
            "n=7",
            "-p",
            "rate=0.25",
            "-p",
            "wrap=false",
            "-p",
            "mode=b",
            "--steps",
            4,
            "--seed",
            3,
            "--out",
            out_dir,
        ],
        capsys,
    )
    assert code == 0, err
    assert "completed: 4 of 4 steps" in out and f"recording: {out_dir}" in out
    assert "hello from setup" in out  # the log tail
    rec = cx.read_run(out_dir)
    assert rec.run["params"] == {"n": 7, "rate": 0.25, "wrap": False, "mode": "b"}
    assert rec.run["summary"] == {"n": 7, "rate": 0.25, "wrap": False, "mode": "b"}
    assert rec.run["filename"] == "model.py" and rec.run["seed"] == 3 and rec.source == SIM


def test_run_json_and_params_json(sim_file, tmp_path, capsys, monkeypatch):
    params = tmp_path / "params.json"
    params.write_text('{"n": 9}')
    code, out, _ = run_cli(
        [
            "run",
            sim_file,
            "--params-json",
            params,
            "-p",
            "rate=2",
            "--json",
            "--out",
            tmp_path / "a",
            "--dt",
            "0.1",
            "--record-every",
            10,
            "--max-frames",
            5,
        ],
        capsys,
    )
    assert code == 0
    manifest = json.loads(out)
    assert manifest["params"]["n"] == 9 and manifest["params"]["rate"] == 2.0
    assert manifest["dt"] == 0.1 and manifest["record_every"] == 10 and manifest["frames"]["count"] == 4
    code, out, _ = run_cli(
        ["run", sim_file, "--params-json", "-", "--quiet", "--out", tmp_path / "b"],
        capsys,
        monkeypatch,
        stdin='{"mode": "b"}',
    )
    assert code == 0 and out == ""
    assert cx.read_run(tmp_path / "b").run["params"]["mode"] == "b"


def test_run_default_output_directory(sim_file, tmp_path, capsys, monkeypatch):
    monkeypatch.chdir(tmp_path)
    for _ in range(2):
        assert run_cli(["run", sim_file, "--quiet", "--steps", 1], capsys)[0] == 0
    runs = sorted((tmp_path / ".chaox" / "runs").iterdir())
    assert len(runs) == 2 and all("-model" in p.name for p in runs)


def test_run_failure_exit_code_1(tmp_path, capsys):
    path = tmp_path / "bad.py"
    path.write_text(sim("def setup(sim): pass\ndef step(sim, dt):\n    1 / 0\n"))
    code, out, err = run_cli(["run", path, "--out", tmp_path / "out"], capsys)
    assert code == 1
    assert out.startswith("failed: 0 of 200 steps")
    assert "step failed at line 5" in err and "ZeroDivisionError" in err
    assert cx.read_run(tmp_path / "out").run["error"]["line"] == 5


def test_run_load_failure_still_records(tmp_path, capsys):
    path = tmp_path / "broken.py"
    path.write_text("def setup(sim) pass\n")
    code, _, err = run_cli(["run", path, "-p", "n=3", "--out", tmp_path / "out"], capsys)
    assert code == 1 and "SyntaxError" in err
    assert cx.read_run(tmp_path / "out").run["error"]["phase"] == "load"


@pytest.mark.parametrize(
    "args, message",
    [
        (["-p", "n=0"], "at least 1"),
        (["-p", "n=abc"], "must be a number"),
        (["-p", "speed=1"], "unknown parameter 'speed'"),
        (["-p", "n"], "expected NAME=VALUE"),
        (["-p", "mode=c"], "must be one of"),
        (["--params-json", "missing.json"], "--params-json"),
    ],
)
def test_run_usage_errors_exit_2(sim_file, tmp_path, capsys, args, message):
    code, _, err = run_cli(["run", sim_file, *args, "--out", tmp_path / "out"], capsys)
    assert code == 2 and message in err
    assert not (tmp_path / "out").exists()


@pytest.mark.parametrize("args", [["--steps", "0"], ["--dt", "-1"], ["--seed", "x"], ["--bogus"], []])
def test_argparse_errors_exit_2(sim_file, capsys, args):
    code, _, _ = run_cli(["run", *([sim_file] if args else []), *args], capsys)
    assert code == 2


def test_missing_file_exit_2(tmp_path, capsys):
    code, _, err = run_cli(["run", tmp_path / "nope.py"], capsys)
    assert code == 2 and "no such file" in err


def test_internal_error_exit_3(sim_file, capsys, monkeypatch):
    def boom(*args, **kwargs):
        raise RuntimeError("bug")

    monkeypatch.setattr("chaox.cli.run", boom)
    code, _, err = run_cli(["run", sim_file], capsys)
    assert code == 3 and "internal error" in err and "RuntimeError: bug" in err


def test_check(sim_file, tmp_path, capsys):
    code, out, _ = run_cli(["check", sim_file, "-p", "n=4"], capsys)
    assert code == 0 and out.startswith("ok\n") and "channels: n (metric), rate (metric)" in out
    code, out, _ = run_cli(["check", sim_file, "--json"], capsys)
    assert code == 0 and json.loads(out)["ok"] is True
    bad = tmp_path / "bad.py"
    bad.write_text(sim("def setup(sim): pass\ndef step(sim, dt):\n    undefined_name\n"))
    code, out, _ = run_cli(["check", bad], capsys)
    assert code == 1 and out.startswith("not ok\n") and "line 5" in out and "NameError" in out
    code, out, _ = run_cli(["check", bad, "--json"], capsys)
    assert code == 1 and json.loads(out)["problems"][0]["line"] == 5
    assert run_cli(["check", sim_file, "-p", "n=99"], capsys)[0] == 2


def test_params(sim_file, tmp_path, capsys):
    code, out, _ = run_cli(["params", sim_file], capsys)
    data = json.loads(out)
    assert code == 0 and [p["name"] for p in data["params"]] == ["n", "rate", "wrap", "mode"]
    assert data["settings"] == {"steps": 30, "dt": 0.5} and data["problems"] == []
    bad = tmp_path / "bad.py"
    bad.write_text("import chaox as cx\nparams = cx.params(n=len([]))\n")
    code, out, _ = run_cli(["params", bad], capsys)
    assert code == 1 and json.loads(out)["problems"][0]["line"] == 2


def test_guide_and_version(capsys):
    code, out, _ = run_cli(["guide"], capsys)
    assert code == 0 and out == cx.guide() and out.startswith("# ")
    code, out, _ = run_cli(["version"], capsys)
    assert code == 0 and out.startswith(f"chaox {cx.__version__}\npython ")
    assert "supported (Pyodide 314.0.8)" in out


def test_console_script_and_module(sim_file, tmp_path):
    proc = subprocess.run(
        [sys.executable, "-m", "chaox", "check", str(sim_file), "--json"], capture_output=True, text=True, check=False
    )
    assert proc.returncode == 0, proc.stderr
    assert json.loads(proc.stdout)["ok"] is True
    proc = subprocess.run(
        [sys.executable, "-m", "chaox", "run", str(sim_file), "-p", "n=0"], capture_output=True, text=True, check=False
    )
    assert proc.returncode == 2


@pytest.mark.parametrize(
    "args",
    [["--steps", "20000000"], ["--record-every", "0"], ["--max-frames", "0"], ["--steps", "9" * 5000]],
)
def test_out_of_range_arguments_exit_2(sim_file, tmp_path, capsys, args):
    code, _, _ = run_cli(["run", sim_file, *args, "--out", tmp_path / "out"], capsys)
    assert code == 2 and not (tmp_path / "out").exists()


def test_huge_parameter_values_exit_2(sim_file, tmp_path, capsys):
    params = tmp_path / "p.json"
    params.write_text('{"rate": 1' + "0" * 400 + "}")
    code, _, err = run_cli(["run", sim_file, "--params-json", params, "--out", tmp_path / "out"], capsys)
    assert code == 2 and "finite" in err and not (tmp_path / "out").exists()
    code, _, err = run_cli(["run", sim_file, "-p", "rate=1e999", "--out", tmp_path / "out"], capsys)
    assert code == 2 and not (tmp_path / "out").exists()


def test_only_argument_errors_are_usage_errors(sim_file, capsys, monkeypatch):
    def refuse(**kwargs):
        raise ValueError("time_limit must be a positive number of seconds")

    monkeypatch.setattr("chaox.cli.check_run_arguments", refuse)
    code, _, err = run_cli(["run", sim_file], capsys)
    assert code == 2 and "time_limit must be" in err
    monkeypatch.undo()

    def broken(*args, **kwargs):
        raise ValueError("a bug inside run()")

    monkeypatch.setattr("chaox.cli.run", broken)
    code, _, err = run_cli(["run", sim_file], capsys)
    assert code == 3 and "internal error" in err


def test_check_json_carries_the_runtime_version(sim_file, capsys):
    code, out, _ = run_cli(["check", sim_file, "--json"], capsys)
    assert code == 0 and json.loads(out)["chaox"] == cx.__version__


def test_check_of_code_nested_too_deeply_exits_1(tmp_path, capsys):
    path = tmp_path / "deep.py"
    path.write_text("x = a" + ".b" * 100000)
    assert main(["check", str(path)]) == 1
    assert "nested too deeply" in capsys.readouterr().out
