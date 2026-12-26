"""Data files (C16): cx.data() and cx.data_files(), data_dir for sessions, runs and checks, run.json's data, the
check's warnings and the CLI's --data."""

from __future__ import annotations

import hashlib
import json
import os
from pathlib import Path

import numpy as np
import pytest

import chaox as cx
from chaox._data import valid_name
from chaox.cli import main
from conftest import sim

TABLE = "x,y\n1,2\n3,4\n"

READER = sim(
    """
    TABLE = np.loadtxt(cx.data("table.csv"), delimiter=",", skiprows=1, ndmin=2)
    cx.settings(steps=3)

    def setup(sim):
        sim.weights = np.load(cx.data("weights.npy"))
        sim.total = 0.0
        cx.log(",".join(cx.data_files()))

    def step(sim, dt):
        sim.total += float(TABLE[:, 1].sum() * sim.weights.sum())
        cx.metric("total", sim.total)

    def done(sim):
        return not cx.data("table.csv").is_file()

    def summary(sim):
        return {"total": sim.total, "files": cx.data_files(), "path": str(cx.data("table.csv"))}
    """
)


@pytest.fixture
def data_dir(tmp_path: Path) -> Path:
    directory = tmp_path / "data"
    directory.mkdir()
    (directory / "table.csv").write_text(TABLE)
    np.save(directory / "weights.npy", np.array([0.5, 0.5]))
    return directory


def sha(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


# --- Reading files ---


def test_files_are_read_at_the_top_level_and_in_every_function(data_dir):
    result = cx.run(READER, seed=1, data_dir=data_dir)
    assert result.status == "completed", result.error and result.error.describe()
    assert result.summary == {
        "total": 18.0,
        "files": ["table.csv", "weights.npy"],
        "path": str(data_dir.absolute() / "table.csv"),
    }
    assert result.logs[0]["message"] == "table.csv,weights.npy"


def test_the_path_is_absolute_whatever_the_directory_was_given_as(data_dir, monkeypatch):
    monkeypatch.chdir(data_dir.parent)
    session = cx.Session(READER, data_dir="data")
    assert session.data_dir == data_dir.absolute()
    os.chdir(data_dir)  # user code changing the working directory doesn't move the files
    session.setup()
    assert session.step().metrics == [("total", 6.0)]


def test_only_regular_files_with_valid_names_are_listed(data_dir, tmp_path):
    secret = tmp_path / "secret.csv"
    secret.write_text("password\n")
    (data_dir / "link.csv").symlink_to(secret)
    (data_dir / "sub").mkdir()
    (data_dir / "sub" / "nested.csv").write_text("a\n")
    for bad in ("my table.csv", ".hidden", "ends.", "é.csv", "x" * 101):
        (data_dir / bad).write_text("a\n")
    os.mkfifo(data_dir / "pipe.csv")  # never listed, never opened (it would block)
    code = sim(
        """
        def setup(sim):
            cx.value("files", cx.data_files())

        def step(sim, dt):
            pass
        """
    )
    result = cx.run(code, steps=1, data_dir=data_dir)
    assert result.status == "completed"
    assert result.frames[0].channels["files"]["value"] == ["table.csv", "weights.npy"]
    assert [f["name"] for f in result.manifest()["data"]["files"]] == ["table.csv", "weights.npy"]
    for name in ("link.csv", "sub", "nested.csv", "my table.csv", "pipe.csv"):
        failed = cx.run(
            sim(f"X = cx.data({name!r})\ndef setup(sim): pass\ndef step(sim, dt): pass\n"), data_dir=data_dir
        )
        assert failed.status == "failed" and failed.error.data_file == name


@pytest.mark.parametrize(
    "name",
    ["a", "cities.csv", "A_1-b.TSV", "a..b", "x" * 100, "0"],
)
def test_valid_names(name):
    assert valid_name(name)


@pytest.mark.parametrize(
    "name",
    ["", ".", "..", ".a", "a.", "a/b", "../a", "a\\b", "a b", "a\n", "x" * 101, "é", "-a", "_a", None, 3],
)
def test_invalid_names(name):
    assert not valid_name(name)


def test_a_missing_file_raises_file_not_found_naming_the_files_there_are(data_dir):
    result = cx.run(sim('X = cx.data("tabel.csv")\ndef setup(sim): pass\ndef step(sim, dt): pass\n'), data_dir=data_dir)
    error = result.error
    assert result.status == "failed" and error.phase == "load" and error.line == 3
    assert error.message == (
        "FileNotFoundError: no data file named 'tabel.csv'; this simulation's data files are table.csv, weights.npy"
    )
    assert error.data_file == "tabel.csv" and error.to_json()["data_file"] == "tabel.csv"


def test_a_missing_file_without_data_files_and_an_invalid_name():
    code = sim(
        """
        def setup(sim):
            pass

        def step(sim, dt):
            cx.data("data/cities.csv")
        """
    )
    error = cx.run(code, steps=2).error
    assert error.phase == "step" and error.step == 0 and error.data_file == "data/cities.csv"
    assert "names are flat" in error.message and "this simulation has no data files" in error.message


def test_user_code_can_catch_the_error():
    code = sim(
        """
        try:
            FOUND = cx.data("optional.csv")
        except FileNotFoundError:
            FOUND = None

        def setup(sim):
            pass

        def step(sim, dt):
            cx.metric("found", FOUND is not None)
        """
    )
    result = cx.run(code, steps=1)
    assert result.status == "completed" and result.error is None


def test_other_errors_carry_no_data_file(data_dir):
    code = sim('open("/nonexistent/file.csv")\ndef setup(sim): pass\ndef step(sim, dt): pass\n')
    error = cx.run(code, data_dir=data_dir).error
    assert error.message.startswith("FileNotFoundError") and error.data_file is None
    assert "data_file" not in error.to_json()
    zero = cx.run(sim("def setup(sim): 1 / 0\ndef step(sim, dt): pass\n")).error
    assert set(zero.to_json()) == {"phase", "message", "line", "step", "source_line", "traceback"}


def test_a_name_that_is_not_text_is_a_type_error(data_dir):
    error = cx.run(sim("X = cx.data(3)\ndef setup(sim): pass\ndef step(sim, dt): pass\n"), data_dir=data_dir).error
    assert error.message == "TypeError: cx.data() takes a file name (text), got int" and error.data_file is None


def test_outside_a_run_there_are_no_files():
    assert cx.data_files() == []
    with pytest.raises(FileNotFoundError, match="only while Chaox runs a simulation"):
        cx.data("table.csv")
    with pytest.raises(TypeError):
        cx.data(None)


def test_a_session_without_data_dir_has_none():
    session = cx.Session(sim("def setup(sim): cx.value('f', cx.data_files())\ndef step(sim, dt): pass\n"))
    assert session.data_dir is None and session.data_manifest() == []
    assert session.setup().channels["f"]["value"] == []


@pytest.mark.parametrize("bad", ["missing", "file"])
def test_data_dir_must_be_a_directory(tmp_path, bad):
    (tmp_path / "file").write_text("x")
    code = sim("def setup(sim): pass\ndef step(sim, dt): pass\n")
    with pytest.raises(ValueError, match="is not a directory"):
        cx.Session(code, data_dir=tmp_path / bad)
    with pytest.raises(ValueError, match="is not a directory"):
        cx.run(code, data_dir=tmp_path / bad)
    with pytest.raises(ValueError, match="is not a directory"):
        cx.check(code, data_dir=tmp_path / bad)
    with pytest.raises(TypeError):
        cx.run(code, data_dir=3)


# --- Recordings ---


def test_run_json_lists_the_files_with_size_and_sha256(data_dir, tmp_path):
    result = cx.run(READER, seed=1, data_dir=data_dir, directory=tmp_path / "run")
    manifest = json.loads((tmp_path / "run" / "run.json").read_text())
    assert manifest["data"] == {
        "files": [
            {"name": "table.csv", "size": len(TABLE), "sha256": sha(data_dir / "table.csv")},
            {
                "name": "weights.npy",
                "size": (data_dir / "weights.npy").stat().st_size,
                "sha256": sha(data_dir / "weights.npy"),
            },
        ]
    }
    assert result.data_files == manifest["data"]["files"]
    assert not (tmp_path / "run" / "table.csv").exists() and not (tmp_path / "run" / "data").exists()
    assert cx.read_run(tmp_path / "run").run["data"] == manifest["data"]
    again = cx.run(READER, seed=1, data_dir=data_dir).write(tmp_path / "again")
    assert again["data"] == manifest["data"]


def test_run_json_has_no_data_without_files(tmp_path, minimal):
    empty = tmp_path / "empty"
    empty.mkdir()
    assert "data" not in cx.run(minimal, steps=2).manifest()
    assert "data" not in cx.run(minimal, steps=2, data_dir=empty).manifest()


def test_a_run_that_fails_to_load_still_lists_its_files(data_dir, tmp_path):
    code = sim('X = cx.data("nothing.csv")\ndef setup(sim): pass\ndef step(sim, dt): pass\n')
    cx.run(code, data_dir=data_dir, directory=tmp_path / "run")
    manifest = json.loads((tmp_path / "run" / "run.json").read_text())
    assert manifest["status"] == "failed" and manifest["error"]["data_file"] == "nothing.csv"
    assert [f["name"] for f in manifest["data"]["files"]] == ["table.csv", "weights.npy"]


def test_a_snapshot_lists_the_files(data_dir, tmp_path):
    session = cx.Session(READER, seed=1, data_dir=data_dir)
    recorder = cx.Recorder(session)
    recorder.add(session.setup())
    recorder.add(session.step())
    snap = recorder.snapshot(tmp_path / "snap")
    assert snap.manifest()["data"]["files"][0]["name"] == "table.csv"
    assert json.loads((tmp_path / "snap" / "run.json").read_text())["data"] == snap.manifest()["data"]


def test_the_same_files_give_the_same_run(data_dir):
    first, second = cx.run(READER, seed=3, data_dir=data_dir), cx.run(READER, seed=3, data_dir=data_dir)
    assert first.summary == second.summary and first.metrics == second.metrics
    (data_dir / "table.csv").write_text("x,y\n1,20\n")
    assert cx.run(READER, seed=3, data_dir=data_dir).summary["total"] == 60.0


# --- Static reading and checks ---


def test_inspect_source_reports_literal_names_with_their_first_line():
    code = sim(
        """
        import chaox
        from chaox import data, data as d

        A = cx.data("a.csv")

        def setup(sim):
            import chaox as inner
            sim.b = inner.data(name="b.json")
            sim.c = data("c.npy")
            sim.d = d("d.txt")
            sim.again = cx.data("a.csv")
            sim.e = chaox.data("e.csv")
            sim.computed = cx.data(f"{sim.seed}.csv")
            sim.other = other.data("not-chaox.csv")

        def step(sim, dt):
            pass
        """
    )
    info = cx.inspect_source(code)
    assert info.ok
    assert info.data == {"a.csv": 6, "b.json": 10, "c.npy": 11, "d.txt": 12, "e.csv": 14}
    assert list(info.data) == ["a.csv", "b.json", "c.npy", "d.txt", "e.csv"]
    assert cx.inspect_source("from chaox import *\nX = data('star.csv')\n").data == {"star.csv": 2}
    assert cx.inspect_source("def data(x): ...\nX = data('own.csv')\n").data == {}


def test_check_warns_about_each_missing_file_and_marks_it(data_dir):
    code = sim(
        """
        def setup(sim):
            sim.table = np.loadtxt(cx.data("table.csv"), delimiter=",", skiprows=1)
            if sim.seed == 12345:
                cx.data("rare.csv")
                cx.data("data/bad.csv")

        def step(sim, dt):
            cx.metric("x", 1)
        """
    )
    result = cx.check(code, data_dir=data_dir)
    assert result["ok"] is True
    assert result["problems"] == [
        {
            "severity": "warning",
            "message": "sim.py reads data file 'rare.csv', which this simulation doesn't have",
            "line": 6,
            "phase": "load",
            "data_file": "rare.csv",
        },
        {
            "severity": "warning",
            "message": "sim.py reads data file 'data/bad.csv', which this simulation doesn't have "
            "(names are flat: letters, digits, '.', '_' and '-', not ending in '.')",
            "line": 7,
            "phase": "load",
            "data_file": "data/bad.csv",
        },
    ]


def test_check_without_the_files_warns_and_fails_with_the_marked_error():
    result = cx.check(READER, filename="model.py")
    assert result["ok"] is False
    warning, other, error = result["problems"]
    assert other["data_file"] == "weights.npy" and other["line"] == 7 and other["severity"] == "warning"
    assert warning == {
        "severity": "warning",
        "message": "model.py reads data file 'table.csv', which this simulation doesn't have",
        "line": 3,
        "phase": "load",
        "data_file": "table.csv",
    }
    assert error["severity"] == "error" and error["phase"] == "load" and error["data_file"] == "table.csv"
    assert error["message"].startswith("FileNotFoundError: no data file named 'table.csv'")


def test_check_with_the_files_passes(data_dir):
    result = cx.check(READER, data_dir=data_dir)
    assert result["ok"] is True and result["problems"] == [], result["problems"]


def test_other_check_errors_have_no_data_file(data_dir):
    result = cx.check(sim("def setup(sim): 1 / 0\ndef step(sim, dt): pass\n"), data_dir=data_dir)
    assert [("data_file" in p) for p in result["problems"]] == [False]


# --- The CLI ---


def run_cli(args, capsys):
    code = main([str(a) for a in args])
    out, err = capsys.readouterr()
    return code, out, err


def test_cli_reads_data_next_to_the_file_by_default(data_dir, capsys):
    sim_file = data_dir.parent / "model.py"
    sim_file.write_text(READER)
    code, out, err = run_cli(["run", sim_file, "--seed", "1", "--out", data_dir.parent / "run", "--json"], capsys)
    assert code == 0, err
    manifest = json.loads(out)
    assert manifest["summary"]["total"] == 18.0
    assert [f["name"] for f in manifest["data"]["files"]] == ["table.csv", "weights.npy"]
    code, out, _ = run_cli(["run", sim_file, "--out", data_dir.parent / "run2"], capsys)
    assert code == 0 and "data: table.csv (12 bytes), weights.npy" in out
    code, out, _ = run_cli(["check", sim_file], capsys)
    assert code == 0 and out.startswith("ok")


def test_cli_data_option(data_dir, tmp_path, capsys):
    elsewhere = tmp_path / "elsewhere"
    elsewhere.mkdir()
    sim_file = elsewhere / "model.py"
    sim_file.write_text(READER)
    code, out, _ = run_cli(["check", sim_file], capsys)
    assert code == 1 and "warning (load): line 3: model.py reads data file 'table.csv'" in out
    code, out, _ = run_cli(["check", sim_file, "--data", data_dir], capsys)
    assert code == 0, out
    code, _, err = run_cli(["run", sim_file, "--data", data_dir, "--out", tmp_path / "r", "--quiet"], capsys)
    assert code == 0, err
    code, _, err = run_cli(["run", sim_file, "--data", tmp_path / "nope"], capsys)
    assert code == 2 and "--data" in err and "not a directory" in err
    code, _, err = run_cli(["check", sim_file, "--data", sim_file], capsys)
    assert code == 2 and "not a directory" in err


def test_cli_without_data_fails_the_run_with_the_error(tmp_path, capsys):
    sim_file = tmp_path / "model.py"
    sim_file.write_text(READER)
    (tmp_path / "data").write_text("a file, not a directory: no data files")
    code, _, err = run_cli(["run", sim_file, "--out", tmp_path / "r", "--quiet"], capsys)
    assert code == 1 and "no data file named 'table.csv'" in err
    manifest = json.loads((tmp_path / "r" / "run.json").read_text())
    assert manifest["error"]["data_file"] == "table.csv" and "data" not in manifest
