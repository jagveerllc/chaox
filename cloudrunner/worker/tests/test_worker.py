from __future__ import annotations

import json
import os
import re
import signal
import subprocess
import sys
import threading
import time
from pathlib import Path
from typing import Any

import pytest

from chaox_worker import client as client_mod
from chaox_worker import files
from chaox_worker import worker as worker_mod
from conftest import FAKE_CHAOX, SRC, FakeRunner, run_spec

LINUX = sys.platform.startswith("linux")


def test_completed_run_uploads_the_recording_and_finishes(make_worker):
    changes = [{"step": 12, "params": {"n": 4}}]
    w, runner = make_worker(run_spec(steps=30, changes=changes))
    assert w.run() == 0
    # The C4 files only, run.json last (it commits the recording); notes.txt stays behind.
    names = [p.split("/files/", 1)[1] for m, p, _ in runner.requests if m == "PUT"]
    assert names[-1] == "run.json"
    assert sorted(names) == ["frames/000000.cxf.gz", "logs.jsonl", "metrics.csv", "run.json", "sim.py"]
    assert runner.finish == {"exitCode": 0}
    assert runner.progress and runner.progress[-1] == 30
    summary = json.loads(runner.uploads["run.json"])["summary"]
    # Inputs reach chaox.run as given.
    assert summary["params"] == {"n": 3} and summary["seed"] == 7 and summary["dt"] == 0.5
    assert summary["changes"] == changes
    assert summary["time_limit"] == 30 and summary["max_frames"] == 2000 and summary["filename"] == "sim.py"
    # chaox stops recording before the upload limit (here its own default is the smaller).
    assert summary["limits"] == {"max_recording_bytes": 256_000_000}
    # Deterministic hashing, BLAS threads sized to the task's CPU (2000m: 2).
    assert summary["hashseed"] == "0" and summary["threads"] == "2"


def test_the_simulation_never_sees_the_token(make_worker, monkeypatch):
    monkeypatch.setenv("CHAOX_TOKEN", "cxr_secret")  # as if inherited
    w, runner = make_worker(run_spec())
    worker_mod.make_non_dumpable()
    assert w.run() == 0
    seen = json.loads(runner.uploads["run.json"])["summary"]["seen"]
    assert seen["env"] is False
    # On Linux the worker is non-dumpable: its /proc/<pid>/environ is closed to the simulation.
    assert seen["parent_environ"] in (None, False)


def test_time_limit_status_comes_from_the_recording(make_worker):
    w, runner = make_worker(run_spec(source="slow"))
    assert w.run() == 0
    assert json.loads(runner.uploads["run.json"])["status"] == "time_limit"


@pytest.mark.parametrize(("source", "code", "phase"), [("params", 2, "params"), ("load", 1, "load")])
def test_failure_before_recording(make_worker, source, code, phase):
    w, runner = make_worker(run_spec(source=source))
    assert w.run() == code
    assert runner.uploads == {}
    assert runner.finish["exitCode"] == code and runner.finish["error"]["phase"] == phase


def test_refused_parameters_record_nothing(make_worker):
    # chaox reports refused parameters as a failed result: nothing ran, so nothing is uploaded.
    w, runner = make_worker(run_spec(source="refused"))
    assert w.run() == 2
    assert runner.uploads == {}
    assert runner.finish == {
        "exitCode": 2,
        "error": {"phase": "params", "message": "n must be at most 5000", "line": 1, "step": None},
    }


@pytest.mark.parametrize("what", ["nan", "huge", "deep"])
def test_an_error_that_cant_be_passed_on_doesnt_hide_the_runs_end(make_worker, what):
    # The cloudrunner refuses such an error. Without another word from the worker the run would end as lost, uncharged.
    w, runner = make_worker(run_spec(source=f"error {what}"))
    assert w.run() == 3
    assert runner.uploads == {}
    assert runner.finish["exitCode"] == 3 and runner.finish["reason"] == "exited", runner.finish


def test_a_runtime_crash_once_the_simulation_ran_is_its_end_with_the_reason(make_worker):
    # chaox failing while writing the recording (exit 3), here because summary() gave NaN: the simulation's code ran
    # (and may be why), so it is charged like any run ("exited"), and the exception says what happened.
    w, runner = make_worker(run_spec(source="nan"))
    assert w.run() == 3
    assert runner.uploads == {}
    assert runner.finish["reason"] == "exited"
    assert (
        runner.finish["message"]
        == "the runtime failed: ValueError: Out of range float values are not JSON compliant: nan"
    )


@pytest.mark.parametrize("code", [0, 1, 2, 3, 4, 5, 42, 255])
def test_the_simulation_exiting_on_its_own_without_a_recording_is_its_end(make_worker, code):
    # BILL F2: os._exit(N) mid-run leaves no recording, whatever N is: the simulation's doing, so "exited" (charged).
    w, runner = make_worker(run_spec(source=f"exitcode {code}"))
    assert w.run() == 3
    assert runner.uploads == {}
    assert runner.finish["exitCode"] == 3 and runner.finish["reason"] == "exited", runner.finish
    assert f"code {code}" in runner.finish["message"] or runner.finish["message"].startswith("the runtime failed")
    if code != 3:
        assert "the answer is 42" in runner.finish["message"], "with the end of its output, as before"


@pytest.mark.parametrize("signum", [signal.SIGTERM, signal.SIGABRT, signal.SIGSEGV, signal.SIGINT, signal.SIGKILL])
def test_the_simulation_killed_by_any_signal_is_its_end(make_worker, signum):
    # BILL F2: its code can kill itself with any signal (os.abort(), a crash in a library it called): "killed",
    # which the cloudrunner charges whatever the signal.
    w, runner = make_worker(run_spec(source=f"signal {int(signum)}"))
    assert w.run() == 3
    assert runner.uploads == {}
    assert runner.finish["reason"] == "killed" and runner.finish["signal"] == int(signum), runner.finish


@pytest.fixture
def broken_runtime(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    """The simulation process imports a chaox that fails (``fail`` raises, ``segv`` kills itself, ``kill`` SIGKILLs
    itself) before the simulation's code could run: a broken image."""

    def install(how: str) -> None:
        package = tmp_path / f"broken-{how}" / "chaox"
        package.mkdir(parents=True)
        body = {
            "fail": "raise ImportError('libfoo.so.1: cannot open shared object file')\n",
            "segv": "import os, signal\nos.kill(os.getpid(), signal.SIGSEGV)\n",
            "kill": "import os, signal\nos.kill(os.getpid(), signal.SIGKILL)\n",
        }[how]
        (package / "__init__.py").write_text(body)
        real_env = worker_mod.child_env

        def env(spec: dict[str, Any], workspace: Path) -> dict[str, str]:
            out = real_env(spec, workspace)
            out["PYTHONPATH"] = os.pathsep.join([str(package.parent), str(SRC)])
            return out

        monkeypatch.setattr(worker_mod, "child_env", env)

    return install


@pytest.mark.parametrize(("how", "reason"), [("fail", "internal"), ("segv", "internal"), ("kill", "killed")])
def test_an_end_before_the_simulation_started_is_the_images(make_worker, broken_runtime, how, reason):
    # The runtime can't be imported, or crashes importing: the image's fault, not charged ("internal"). SIGKILL is out
    # of memory at the run's own limit (which the run chose), so it stays "killed".
    w, runner = make_worker(run_spec())
    broken_runtime(how)
    assert w.run() == 3
    assert runner.finish["reason"] == reason, runner.finish
    if how == "fail":
        assert runner.finish["message"].startswith("the runtime failed: ImportError: libfoo.so.1")
    if how == "segv":
        assert runner.finish["message"].startswith(f"the runtime was killed by signal {int(signal.SIGSEGV)} before")


def test_a_step_past_the_time_limit_is_killed(make_worker, monkeypatch):
    monkeypatch.setattr(worker_mod, "time_limit_grace", lambda limit: 0.5)
    w, runner = make_worker(run_spec(source="hang", timeLimitSeconds=1))
    start = time.monotonic()
    assert w.run() == 3
    assert time.monotonic() - start < 10
    message = "a step or summary() ran past the time limit"
    assert runner.finish == {"exitCode": 3, "reason": "time_limit", "message": message}
    assert runner.uploads == {}
    assert "time limit" in (w.workspace / "termination-log").read_text()


def test_a_killed_simulation_is_reported_with_its_signal(make_worker):
    w, runner = make_worker(run_spec(source="kill"))
    assert w.run() == 3
    assert runner.finish["reason"] == "killed" and runner.finish["signal"] == 9


def test_exiting_without_a_recording_is_the_simulations_end(make_worker):
    w, runner = make_worker(run_spec(source="exit"))
    assert w.run() == 3
    assert runner.finish["reason"] == "exited" and "without a recording" in runner.finish["message"]


def test_a_recording_over_the_output_limit_is_not_uploaded(make_worker):
    w, runner = make_worker(run_spec(source="big", maxOutputBytes=1 << 20))
    assert w.run() == 3
    assert runner.finish["reason"] == "output_limit" and runner.uploads == {}


def test_a_file_over_its_own_cap_is_not_uploaded(make_worker, monkeypatch):
    monkeypatch.setitem(files.FILE_LIMITS, "run.json", 100)
    w, runner = make_worker(run_spec())
    assert w.run() == 3
    assert runner.finish["reason"] == "output_limit" and runner.finish["message"].startswith("run.json is ")
    assert runner.uploads == {}


def test_the_file_caps_match_the_cloudrunner():
    go = (Path(__file__).parents[2] / "internal/runs/recording.go").read_text()
    caps = {
        "maxRunJSONBytes": files.FILE_LIMITS["run.json"],
        "maxSimPyBytes": files.FILE_LIMITS["sim.py"],
        "maxFrameBytes": files.FRAME_FILE_LIMIT,
    }
    for name, size in caps.items():
        assert re.search(rf"\b{name}\s+(?:int64\s+)?= {size >> 20} << 20\b", go), name


@pytest.mark.parametrize(
    ("name", "status", "reason", "message"),
    [
        ("metrics.csv", 413, "output_limit", "the run's output may be at most 1 MB"),
        ("run.json", 422, "exited", "the recording was refused: run.json lists a file that was not uploaded"),
    ],
)
def test_a_refused_upload_ends_the_run_with_the_cloudrunners_reason(make_worker, name, status, reason, message):
    w, runner = make_worker(run_spec())
    runner.upload_answers[name] = [(status, json.dumps({"error": message.split(": ")[-1]}).encode())]
    assert w.run() == 3
    assert runner.finish["reason"] == reason and runner.finish["message"] == message
    assert name not in runner.uploads


def test_an_upload_conflict_is_only_success_when_the_file_is_stored(make_worker):
    w, runner = make_worker(run_spec())
    # The earlier attempt is still being stored, then failed: this one stores the file.
    runner.upload_answers["sim.py"] = [(409, b'{"error":"sim.py is being uploaded"}')]
    # An earlier attempt's answer was lost.
    runner.upload_answers["metrics.csv"] = [(409, b'{"error":"already uploaded","code":"already-uploaded"}')]
    assert w.run() == 0
    assert "sim.py" in runner.uploads and "metrics.csv" not in runner.uploads
    assert runner.finish == {"exitCode": 0}


def test_slow_progress_does_not_hold_up_the_time_limit(make_worker, monkeypatch):
    monkeypatch.setattr(client_mod, "PROGRESS_TIMEOUT", 0.2)
    monkeypatch.setattr(worker_mod, "time_limit_grace", lambda limit: 1)
    w, runner = make_worker(run_spec(steps=10_000, timeLimitSeconds=1))
    runner.progress_delay = 20
    began = time.monotonic()
    assert w.run() == 3
    assert time.monotonic() - began < 10 and runner.finish["reason"] == "time_limit"


def test_check_posts_its_result(make_worker):
    w, runner = make_worker(run_spec(kind="check", source="ok", timeLimitSeconds=10, seed=None))
    assert w.run() == 0
    assert runner.check_result["ok"] is True and runner.check_result["seed"] == 0
    assert runner.check_result["chaox"] == "0.0.0+fake"
    assert runner.check_result["summary"]["seen"]["env"] is False
    assert runner.check_result["summary"]["static"] is False
    assert runner.finish == {"exitCode": 0} and runner.uploads == {}


def test_a_static_check_stays_static(make_worker):
    w, runner = make_worker(run_spec(kind="check", source="ok", timeLimitSeconds=10, static=True))
    assert w.run() == 0
    assert runner.check_result["summary"]["static"] is True


def test_a_check_whose_code_crashes_says_so(make_worker):
    # The simulation's code started (the check's marker too): a crash is the simulation's, not the image's.
    w, runner = make_worker(run_spec(kind="check", source=f"signal {int(signal.SIGSEGV)}", timeLimitSeconds=10))
    assert w.run() == 3
    assert runner.check_result is None
    assert runner.finish["reason"] == "killed" and runner.finish["signal"] == int(signal.SIGSEGV), runner.finish


def test_check_time_limit_covers_the_whole_check(make_worker):
    w, runner = make_worker(run_spec(kind="check", source="hang", timeLimitSeconds=1))
    start = time.monotonic()
    assert w.run() == 3
    assert time.monotonic() - start < 6
    assert runner.check_result is None and runner.finish["reason"] == "time_limit"


def test_sigterm_stops_the_simulation_without_reporting(make_worker):
    w, runner = make_worker(run_spec(source="hang", timeLimitSeconds=300))
    threading.Timer(1.0, w.on_signal, args=(signal.SIGTERM, None)).start()
    start = time.monotonic()
    assert w.run() == 143
    assert time.monotonic() - start < 10
    assert runner.finish is None


@pytest.mark.skipif(not LINUX, reason="RLIMIT_AS is enforced on Linux only")
def test_process_executor_memory_cap(make_worker):
    # The process executor has no cgroup per run: the simulation's address space is capped instead, so allocating
    # past it raises MemoryError inside the simulation.
    w, runner = make_worker(run_spec(source="alloc 600", limitMemory=True, memoryMb=256))
    assert w.run() == 0
    assert json.loads(runner.uploads["run.json"])["summary"]["alloc"] == "MemoryError"
    w, runner = make_worker(run_spec(source="alloc 100", limitMemory=True, memoryMb=256))
    assert w.run() == 0
    assert json.loads(runner.uploads["run.json"])["summary"]["alloc"] == "ok"
    # Kubernetes (limitMemory false): the cgroup limits it, not the worker.
    w, runner = make_worker(run_spec(source="alloc 600", limitMemory=False, memoryMb=256))
    assert w.run() == 0
    assert json.loads(runner.uploads["run.json"])["summary"]["alloc"] == "ok"


def test_recording_files_skips_everything_else(tmp_path):
    out = tmp_path / "out"
    (out / "frames" / "sub").mkdir(parents=True)
    for name in [
        "run.json",
        "sim.py",
        "metrics.csv",
        "frames/000001.cxf.gz",
        "frames/000000.cxf.gz",
        "frames/1.cxf.gz",
        "frames/000002.cxf.gz.tmp",
        "input.json",
        "frames/sub/000003.cxf.gz",
    ]:
        (out / name).write_text("x")
    fd = files.open_dir(str(out))
    try:
        found = files.recording_files(fd)
        names = [f.name for f in found]
        assert names == ["sim.py", "metrics.csv", "frames/000000.cxf.gz", "frames/000001.cxf.gz", "run.json"]
        assert all(f.size == 1 for f in found)
    finally:
        os.close(fd)


@pytest.mark.parametrize("name", ["sim.py", "run.json", "metrics.csv"])
def test_a_recording_file_swapped_for_a_symlink_is_never_read(make_worker, name):
    # The simulation points a recording file at a secret (in a pod, the worker's /proc/1/environ): nothing is read
    # through the link, nothing is uploaded, and the run ends as an internal error.
    w, runner = make_worker(run_spec(source=f"symlink {name}"))
    assert w.run() == 3
    assert runner.uploads == {} and "not usable" in runner.finish["message"]


def test_a_recording_file_swapped_for_a_fifo_does_not_hang_the_worker(make_worker):
    w, runner = make_worker(run_spec(source="fifo"))
    start = time.monotonic()
    assert w.run() == 3
    assert time.monotonic() - start < 10 and runner.uploads == {}


def test_a_symlinked_frames_directory_is_refused(tmp_path):
    out = tmp_path / "out"
    out.mkdir()
    (tmp_path / "elsewhere").mkdir()
    (tmp_path / "elsewhere" / "000000.cxf.gz").write_text("secret")
    (out / "frames").symlink_to(tmp_path / "elsewhere")
    (out / "run.json").write_text("{}")
    fd = files.open_dir(str(out))
    try:
        with pytest.raises(OSError):
            files.recording_files(fd)
    finally:
        os.close(fd)


def test_a_symlinked_result_is_not_read(make_worker, tmp_path):
    w, _ = make_worker(run_spec())
    (w.workspace / "result.json").symlink_to(tmp_path / "secret")
    (tmp_path / "secret").write_text('{"error": {"message": "secret"}}')
    assert w.read_result() is None


def test_limited_reader_stops_at_the_size_it_was_given(tmp_path):
    p = tmp_path / "f"
    p.write_bytes(b"0123456789")
    f = files.open_regular("f", files.open_dir(str(tmp_path)))
    p.write_bytes(b"0123456789 and more appended later")  # the file grows after it was opened
    r = f.reader()
    assert r.read() == b"0123456789" and r.read() == b""
    r.seek(0)
    assert r.read(4) == b"0123"
    f.close()


def test_child_env_is_built_from_scratch(tmp_path, monkeypatch):
    monkeypatch.setenv("CHAOX_TOKEN", "cxr_secret")
    monkeypatch.setenv("AWS_SECRET_ACCESS_KEY", "aws")
    monkeypatch.setenv("PYTHONPATH", "/evil")
    env = worker_mod.child_env({"cpuMillicores": 500}, tmp_path)
    assert set(env) == {
        "PATH",
        "HOME",
        "TMPDIR",
        "LANG",
        "PYTHONHASHSEED",
        "PYTHONDONTWRITEBYTECODE",
        "PYTHONUNBUFFERED",
        "OPENBLAS_NUM_THREADS",
        "OMP_NUM_THREADS",
        "MKL_NUM_THREADS",
        "NUMEXPR_NUM_THREADS",
    }
    assert env["OPENBLAS_NUM_THREADS"] == "1" and env["HOME"] == str(tmp_path / "home")


def test_time_limit_grace_matches_the_cloudrunner():
    # cloudrunner/internal/runs: clamp(limit / 10, 5 s, 60 s)
    assert worker_mod.time_limit_grace(10) == 5
    assert worker_mod.time_limit_grace(300) == 30
    assert worker_mod.time_limit_grace(3600) == 60


def _main(env: dict[str, str], tmp_path: Path) -> subprocess.CompletedProcess[str]:
    full = {
        "PATH": os.environ["PATH"],
        "PYTHONPATH": str(SRC),
        "WORKSPACE": str(tmp_path),
        "RESULT_FILE": str(tmp_path / "termination-log"),
        **env,
    }
    return subprocess.run(
        [sys.executable, "-m", "chaox_worker"], env=full, capture_output=True, text=True, timeout=60, check=False
    )


def test_main_needs_its_environment(tmp_path):
    p = _main({}, tmp_path)
    assert p.returncode == 3 and "CHAOX_TOKEN" in p.stderr
    p = _main({"CHAOX_RUNNER_URL": "file:///etc/passwd", "CHAOX_TASK": "run-x", "CHAOX_TOKEN": "t"}, tmp_path)
    assert p.returncode == 3


def test_main_gives_up_on_a_refused_token(tmp_path):
    runner = FakeRunner(run_spec())
    runner.refuse_token = True
    try:
        p = _main({"CHAOX_RUNNER_URL": runner.url, "CHAOX_TASK": "run-x", "CHAOX_TOKEN": "cxr_test"}, tmp_path)
    finally:
        runner.close()
    assert p.returncode == 3 and "HTTP 401" in p.stderr
    assert "lost contact" in (tmp_path / "termination-log").read_text()
    # It asked once: a refused token isn't retried.
    assert [r[1] for r in runner.requests] == ["/v1/tasks/run-x/input"]


def test_main_reads_the_token_from_stdin(tmp_path):
    # The process executor hands the token on stdin, never in the environment.
    runner = FakeRunner(run_spec())
    try:
        env = {
            "PATH": os.environ["PATH"],
            "PYTHONPATH": str(SRC),
            "WORKSPACE": str(tmp_path),
            "CHAOX_RUNNER_URL": runner.url,
            "CHAOX_TASK": "run-x",
        }
        subprocess.run(
            [sys.executable, "-m", "chaox_worker"],
            input="cxr_test\n",
            env=env,
            capture_output=True,
            text=True,
            timeout=60,
            check=False,
        )
    finally:
        runner.close()
    assert runner.claimed  # it fetched the input with the token from stdin


# The worker as main() runs it, in its own process, with the fake chaox for its simulation.
_LAUNCH = """
import os, sys
from chaox_worker import worker as w
real = w.child_env
def env(spec, workspace):
    out = real(spec, workspace)
    out["PYTHONPATH"] = os.environ["FAKE_CHAOX_PATH"]
    return out
w.child_env = env
sys.exit(w.main())
"""


def _start_worker(tmp_path: Path, runner: FakeRunner) -> subprocess.Popen[str]:
    env = {
        "PATH": os.environ["PATH"],
        "PYTHONPATH": str(SRC),
        "WORKSPACE": str(tmp_path),
        "CHAOX_RUNNER_URL": runner.url,
        "CHAOX_TASK": "run-x",
        "CHAOX_TOKEN": "cxr_test",
        "FAKE_CHAOX_PATH": os.pathsep.join([str(FAKE_CHAOX), str(SRC)]),
    }
    return subprocess.Popen(
        [sys.executable, "-c", _LAUNCH], env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True
    )


@pytest.mark.skipif(not LINUX, reason="the sender of a signal is known on Linux only (sigwaitinfo)")
def test_a_stop_signal_from_the_simulation_is_ignored(tmp_path):
    # BILL F2's sibling: in Kubernetes the worker is PID 1, and the simulation runs as the same user. Its SIGTERM to the
    # worker must not end its run as if the platform had stopped it (an uncharged end): the run goes on and completes.
    runner = FakeRunner(run_spec(source="stopworker", steps=5))
    try:
        proc = _start_worker(tmp_path, runner)
        _, err = proc.communicate(timeout=60)
    finally:
        runner.close()
    assert proc.returncode == 0, err
    assert runner.finish == {"exitCode": 0}
    assert "ignored signal 15" in err and "ignored signal 2" in err


@pytest.mark.skipif(not LINUX, reason="the sender of a signal is known on Linux only (sigwaitinfo)")
def test_a_stop_signal_from_the_executor_stops_the_worker(tmp_path):
    # The worker's parent (the process executor; in Kubernetes the kubelet, pid 0) stops it as before.
    runner = FakeRunner(run_spec(source="hang", timeLimitSeconds=300))
    try:
        proc = _start_worker(tmp_path, runner)
        deadline = time.monotonic() + 30
        while not (tmp_path / "out").exists() and time.monotonic() < deadline:
            time.sleep(0.05)
        time.sleep(0.5)  # the simulation is running
        proc.send_signal(signal.SIGTERM)
        _, err = proc.communicate(timeout=30)
    finally:
        runner.close()
    assert proc.returncode == 143, err
    assert runner.finish is None


# --- Data files (C16) -------------------------------------------------------------------------------------------------


def _listed(files: dict[str, bytes]) -> list[dict]:
    import hashlib

    return [{"name": n, "size": len(b), "sha256": hashlib.sha256(b).hexdigest()} for n, b in files.items()]


def test_data_files_are_fetched_checked_and_read_only_before_the_simulation_starts(make_worker):
    files = {"cities.csv": b"name,pop\nA,1\n", "empty.txt": b""}
    w, runner = make_worker(run_spec(data=_listed(files)))
    runner.data = dict(files)
    assert w.run() == 0
    assert sorted(runner.data_requests) == ["cities.csv", "empty.txt"]
    seen = json.loads(runner.uploads["run.json"])["summary"]["data"]
    assert seen["files"] == {"cities.csv": "name,pop\nA,1\n", "empty.txt": ""}
    if os.geteuid() != 0:  # root ignores file modes
        assert seen["can_add"] is False and seen["can_write"] is False
    # The data directory is the workspace's, and the input the child got never had the storage keys or the list.
    spec = json.loads((w.workspace / "input.json").read_text())
    assert spec["dataDir"] == str(w.workspace / "data") and "data" not in spec


def test_a_check_gets_its_data_files_too(make_worker):
    files = {"a.json": b'{"x": 1}'}
    w, runner = make_worker(run_spec(kind="check", data=_listed(files)))
    runner.data = dict(files)
    assert w.run() == 0
    assert runner.check_result["data"]["files"] == {"a.json": '{"x": 1}'}


def test_without_data_files_the_simulation_gets_no_data_dir(make_worker):
    w, runner = make_worker(run_spec())
    assert w.run() == 0
    assert json.loads(runner.uploads["run.json"])["summary"]["data"] is None
    assert not (w.workspace / "data").exists()


@pytest.mark.parametrize(
    ("served", "why"),
    [
        (b"name,pop\nB,2\n", "doesn't match its sha256"),
        (b"name,pop\nA,1\n" + b"x" * 10, "could not be fetched"),  # longer than its size
        (b"name", "could not be fetched"),  # shorter
        (None, "could not be fetched"),  # gone from storage (404)
    ],
)
def test_a_data_file_that_isnt_what_the_input_says_ends_the_task_before_any_code_runs(make_worker, served, why):
    w, runner = make_worker(run_spec(data=_listed({"cities.csv": b"name,pop\nA,1\n"})))
    if served is not None:
        runner.data = {"cities.csv": served}
    assert w.run() == 3
    assert runner.finish["exitCode"] == 3 and runner.finish["reason"] == "internal"
    assert why in runner.finish["message"] and "cities.csv" in runner.finish["message"]
    assert runner.uploads == {} and not (w.workspace / "out").exists(), "the simulation never started"
    assert runner.token not in runner.finish["message"]


@pytest.mark.parametrize(
    "entry",
    [
        {"name": "../escape.csv", "size": 1, "sha256": "0" * 64},
        {"name": "dir/a.csv", "size": 1, "sha256": "0" * 64},
        {"name": "a.csv\n", "size": 1, "sha256": "0" * 64},
        {"name": "a.", "size": 1, "sha256": "0" * 64},
        {"name": "a.csv", "size": -1, "sha256": "0" * 64},
        {"name": "a.csv", "size": True, "sha256": "0" * 64},
        {"name": "a.csv", "size": 1, "sha256": "ABC"},
        "a.csv",
    ],
)
def test_an_invalid_data_entry_is_refused_without_writing_outside_the_data_directory(make_worker, entry):
    w, runner = make_worker(run_spec(data=[entry]))
    runner.data = {"../escape.csv": b"x", "dir/a.csv": b"x", "a.csv": b"x"}
    assert w.run() == 3
    assert runner.finish["reason"] == "internal" and runner.data_requests == []
    assert not (w.workspace.parent / "escape.csv").exists()
    assert sorted(os.listdir(w.workspace / "data")) == []


def test_a_data_file_listed_twice_is_refused(make_worker):
    files = _listed({"a.csv": b"1"})
    w, runner = make_worker(run_spec(data=files + files))
    runner.data = {"a.csv": b"1"}
    assert w.run() == 3
    assert "listed twice" in runner.finish["message"]


def test_failure_note_does_not_follow_simulation_link(make_worker, tmp_path):
    w, _ = make_worker(run_spec())
    target = tmp_path / "keep"
    target.write_text("unchanged")
    (w.workspace / "termination-log").symlink_to(target)
    w.write_note("failure")
    assert target.read_text() == "unchanged"


def test_finished_child_group_is_stopped_before_upload(make_worker, monkeypatch):
    w, runner = make_worker(run_spec())
    signals = []
    original = os.killpg

    def observe(group, signum):
        assert not runner.uploads
        signals.append(signum)
        original(group, signum)

    monkeypatch.setattr(os, "killpg", observe)
    assert w.run() == 0
    assert signals == [signal.SIGKILL]


@pytest.mark.skipif(not LINUX, reason="orphans go to the worker on Linux only (PR_SET_CHILD_SUBREAPER)")
def test_nothing_that_the_simulation_started_outlives_it(tmp_path):
    runner = FakeRunner(run_spec(source="leave"))
    try:
        proc = _start_worker(tmp_path, runner)
        _, err = proc.communicate(timeout=60)
    finally:
        runner.close()
    assert proc.returncode == 0, err
    assert runner.finish == {"exitCode": 0}
    left = [int(pid) for pid in (tmp_path / "left").read_text().split()]
    assert len(left) == 2
    for pid in left:
        assert not Path(f"/proc/{pid}").exists()


@pytest.mark.parametrize("pid", [1, 4242])
def test_only_as_pid_1_everything_is_stopped_at_once(monkeypatch, pid):
    # In a container that is all of the task. Anywhere else it would be every process of the user.
    signals = []
    monkeypatch.setattr(os, "getpid", lambda: pid)
    monkeypatch.setattr(os, "kill", lambda *args: signals.append(args))
    monkeypatch.setattr(os, "waitpid", lambda *_: (_ for _ in ()).throw(ChildProcessError))
    worker_mod.stop_descendants()
    assert signals == ([(-1, signal.SIGKILL)] if pid == 1 else [])
