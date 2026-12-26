import json
import os
import subprocess
import sys
import threading
import time
from pathlib import Path

import pytest

from chaox_eval.sandbox import Sandbox

PY = sys.executable
ISOLATION = Sandbox().isolation


def run(sandbox: Sandbox, tmp_path: Path, code: str, timeout: float = 30):
    return sandbox.run([PY, "-c", code], cwd=tmp_path / "work", timeout=timeout, io_dir=tmp_path / "io")


def gone(pid: int, within: float = 5.0) -> bool:
    deadline = time.monotonic() + within
    while time.monotonic() < deadline:
        try:
            os.kill(pid, 0)
        except ProcessLookupError:
            return True
        except PermissionError:
            return False
        time.sleep(0.05)
    return False


def test_output_and_exit_code(sandbox: Sandbox, tmp_path: Path) -> None:
    result = run(sandbox, tmp_path, "import sys; print('out'); print('err', file=sys.stderr); sys.exit(3)")
    assert result.returncode == 3 and not result.timed_out and not result.ok
    assert result.stdout.strip() == "out" and result.stderr.strip() == "err"


def test_secrets_stay_out_of_the_environment(sandbox: Sandbox, tmp_path: Path, monkeypatch) -> None:
    monkeypatch.setenv("ANTHROPIC_API_KEY", "sk-zz91f-value")
    monkeypatch.setenv("GEMINI_API_KEY", "gm-zz91f-value")
    result = run(sandbox, tmp_path, "import os, json; print(json.dumps(dict(os.environ)))")
    assert result.ok, result.stderr
    assert "zz91f" not in result.stdout
    env = json.loads(result.stdout)
    assert env["HOME"] == env["TMPDIR"] == str((tmp_path / "work").resolve())
    assert not any("KEY" in name or "TOKEN" in name for name in env)


def _environ_of(pid: int) -> str:
    if sys.platform.startswith("linux"):
        return Path(f"/proc/{pid}/environ").read_bytes().replace(b"\0", b"\n").decode()
    return subprocess.run(["ps", "eww", "-o", "command=", "-p", str(pid)], capture_output=True, text=True).stdout


def test_commands_run_under_a_host_whose_environment_never_had_a_key(tmp_path: Path, monkeypatch) -> None:
    # The host is started from scratch, so even a key in the harness's own environment doesn't reach it.
    monkeypatch.setenv("GEMINI_API_KEY", "gm-zz91f-value")
    sandbox = Sandbox(isolation="none")
    try:
        result = run(sandbox, tmp_path, "import os; print(os.getppid())")
        assert result.ok, result.stderr
        host = sandbox._client().proc.pid
        assert int(result.stdout) == host != os.getpid()
        environ = _environ_of(host)
        assert "PATH=/usr/bin:/bin" in environ and "zz91f" not in environ and "GEMINI_API_KEY" not in environ
    finally:
        sandbox.close()


def test_timeout_kills_the_process_group(sandbox: Sandbox, tmp_path: Path) -> None:
    child = "subprocess.Popen([sys.executable, '-c', 'import time; time.sleep(60)'])"
    code = f"import subprocess, sys, time; {child}; time.sleep(60)"
    result = run(sandbox, tmp_path, code, timeout=2)
    assert result.timed_out and result.returncode is None
    assert result.seconds < 20


def test_what_a_command_leaves_behind_is_killed_when_it_exits(sandbox: Sandbox, tmp_path: Path) -> None:
    # The command exits at once, leaving a grandchild that would sleep for a minute.
    code = (
        "import subprocess, sys\n"
        "p = subprocess.Popen([sys.executable, '-c', 'import time; time.sleep(60)'])\n"
        "open('pid.txt', 'w').write(str(p.pid))\n"
    )
    result = run(sandbox, tmp_path, code)
    assert result.ok, result.stderr
    pid = int((tmp_path / "work" / "pid.txt").read_text())
    if ISOLATION == "unshare":
        pytest.skip("the pid is in the command's own PID namespace; the namespace dies with the command")
    assert gone(pid), "the grandchild outlived the command"


ESCAPE = (
    "import os, subprocess, sys\n"
    "child = ('import os, time\\n'\n"
    "         'try:\\n    os.setsid()\\nexcept OSError:\\n    os.setpgid(0, 0)\\n'\n"
    "         'time.sleep(60)')\n"
    "p = subprocess.Popen([sys.executable, '-c', child])\n"
    "open('pid.txt', 'w').write(str(p.pid))\n"
    "import time; time.sleep(1)\n"
)


@pytest.mark.parametrize("isolation", ["none", ISOLATION])
def test_processes_that_leave_the_group_are_killed_too(tmp_path: Path, isolation: str) -> None:
    # A grandchild that starts its own session or process group escapes killpg; the marker finds it.
    sandbox = Sandbox(isolation=isolation)
    try:
        result = run(sandbox, tmp_path, ESCAPE)
    finally:
        sandbox.close()
    assert result.ok, result.stderr
    pid = int((tmp_path / "work" / "pid.txt").read_text())
    if isolation == "unshare":
        pytest.skip("the pid is in the command's own PID namespace; the namespace dies with the command")
    assert gone(pid), "the grandchild that left the process group outlived the command"


def test_output_is_cut_to_its_tail(sandbox: Sandbox, tmp_path: Path) -> None:
    result = run(sandbox, tmp_path, "print('x' * 200_000); print('END')")
    assert result.stdout.startswith("[...]") and result.stdout.rstrip().endswith("END")
    assert len(result.stdout) < 70_000


def test_file_size_limit(tmp_path: Path) -> None:
    small = Sandbox(max_file_bytes=10_000)
    try:
        code = "with open('big', 'wb') as f:\n    f.write(b'x' * 100_000)"
        result = small.run([PY, "-c", code], cwd=tmp_path / "w", timeout=30)
        assert not result.ok and "File too large" in result.stderr
    finally:
        small.close()


def test_kill_all_stops_running_commands_and_refuses_new_ones(tmp_path: Path) -> None:
    sandbox = Sandbox(isolation="none")
    try:
        results = []
        worker = threading.Thread(
            target=lambda: results.append(run(sandbox, tmp_path / "a", "import time; time.sleep(60)"))
        )
        worker.start()
        time.sleep(1.5)
        start = time.monotonic()
        sandbox.kill_all()
        worker.join(timeout=20)
        assert results and not results[0].ok and time.monotonic() - start < 10
        later = run(sandbox, tmp_path / "b", "print('hi')")
        assert not later.ok and later.stderr == "stopped"
    finally:
        sandbox.close()


@pytest.mark.skipif(ISOLATION != "sandbox-exec", reason="needs macOS sandbox-exec")
def test_sandbox_exec_blocks_writes_outside_the_network_and_reads_under_home(tmp_path: Path) -> None:
    home = tmp_path / "home"
    (home / "secrets").mkdir(parents=True)
    (home / "secrets" / "token.txt").write_text("zz91f")
    (home / "tools").mkdir()
    (home / "tools" / "ok.txt").write_text("fine")
    sandbox = Sandbox(home=home, readable=[home / "tools"])
    outside = tmp_path / "outside.txt"
    code = (
        "import os, socket\n"
        f"try:\n    open({str(outside)!r}, 'w').write('x')\n    print('wrote')\nexcept OSError:\n    print('blocked')\n"
        "open('inside.txt', 'w').write('ok')\n"
        "try:\n    socket.create_connection(('127.0.0.1', 9), timeout=2)\n"
        "except OSError as e:\n    print('net', e.errno)\n"
        f"try:\n    print('read', open({str(home / 'secrets' / 'token.txt')!r}).read())\n"
        "except OSError:\n    print('read blocked')\n"
        f"print('tools', open({str(home / 'tools' / 'ok.txt')!r}).read())\n"
    )
    try:
        result = run(sandbox, tmp_path, code)
    finally:
        sandbox.close()
    assert result.ok, result.stderr
    assert "blocked" in result.stdout and not outside.exists()
    assert (tmp_path / "work" / "inside.txt").read_text() == "ok"
    assert "net 1" in result.stdout  # EPERM: refused by the sandbox, not by the port
    assert "read blocked" in result.stdout and "zz91f" not in result.stdout
    assert "tools fine" in result.stdout


@pytest.mark.skipif(ISOLATION != "unshare", reason="needs Linux user namespaces")
def test_unshare_hides_other_processes(sandbox: Sandbox, tmp_path: Path) -> None:
    code = "import os; print(sorted(int(p) for p in os.listdir('/proc') if p.isdigit()))"
    result = run(sandbox, tmp_path, code)
    assert result.ok, result.stderr
    assert os.getpid() not in json.loads(result.stdout) and len(json.loads(result.stdout)) < 10


def test_describe(sandbox: Sandbox) -> None:
    assert Sandbox(isolation="none").describe().endswith("(no OS isolation available or it was turned off)")
    assert sandbox.describe().startswith("sandbox host")


def test_the_host_home_is_removed_on_close_and_stale_ones_are_cleaned(tmp_path: Path) -> None:
    from chaox_eval.sandbox import HOST_HOME_TAG, clean_stale_homes

    sandbox = Sandbox(isolation="none")
    assert run(sandbox, tmp_path, "print(1)").ok
    home = sandbox._client().home
    assert (home / HOST_HOME_TAG).read_text() == str(os.getpid())
    sandbox.close()
    assert not home.exists()

    dead = subprocess.Popen([sys.executable, "-c", "pass"])
    dead.wait()
    made = {name: tmp_path / f"chaox-eval-host-{name}" for name in ("old", "dead", "alive", "used")}
    for path in made.values():
        path.mkdir()
    (made["dead"] / HOST_HOME_TAG).write_text(str(dead.pid))
    (made["alive"] / HOST_HOME_TAG).write_text(str(os.getpid()))
    (made["used"] / HOST_HOME_TAG).write_text(str(dead.pid))
    (made["used"] / "something.txt").write_text("not ours to delete")
    (tmp_path / "chaox-eval-other").mkdir()
    removed = clean_stale_homes(tmp_path)
    assert sorted(p.name for p in removed) == ["chaox-eval-host-dead", "chaox-eval-host-old"]
    assert made["alive"].exists() and made["used"].exists() and (tmp_path / "chaox-eval-other").exists()
