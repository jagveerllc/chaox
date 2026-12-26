"""``chaox view``: the read-only server for recordings (chaox._view) and its command."""

from __future__ import annotations

import base64
import contextlib
import hashlib
import html
import http.client
import json
import os
import re
import signal
import socket
import stat
import subprocess
import sys
import threading
import time
from pathlib import Path

import pytest

import chaox as cx
from chaox import _view, _watch
from chaox._view import ViewServer, find_runs
from chaox._watch import Watcher
from chaox.cli import main
from conftest import sim

SOURCE = sim(
    """
    params = cx.params(n=cx.integer(8, min=1, max=50))
    cx.settings(steps=12, dt=0.5)

    def setup(sim):
        sim.x = sim.rng.uniform(0, 1, (sim.params.n, 2))

    def step(sim, dt):
        sim.x = (sim.x + sim.rng.normal(0, 0.1, sim.x.shape)) % 1
        cx.points("dots", sim.x, bounds=(0, 0, 1, 1))
        cx.metric("mean", float(sim.x.mean()))
        cx.log("stepped")

    def summary(sim):
        return {"mean": float(sim.x.mean())}
    """
)
FILES = ["run.json", "sim.py", "metrics.csv", "logs.jsonl", "frames/000000.cxf.gz"]
posix_only = pytest.mark.skipif(not hasattr(os, "symlink") or sys.platform == "win32", reason="needs POSIX links")


def record(directory: Path, seed: int = 1, source: str = SOURCE) -> Path:
    cx.run(source, seed=seed, directory=directory)
    return directory


class Client:
    def __init__(self, server: ViewServer):
        self.server = server
        self.port = server.server_address[1]
        self.base = f"/{server.token}/"

    def get(self, path: str, method: str = "GET", host: str | None = "default", headers: dict | None = None):
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=10)
        try:
            conn.putrequest(method, path, skip_host=True, skip_accept_encoding=True)
            if host is not None:
                conn.putheader("Host", f"127.0.0.1:{self.port}" if host == "default" else host)
            for name, value in (headers or {}).items():
                conn.putheader(name, value)
            conn.endheaders()
            response = conn.getresponse()
            return response.status, {k.lower(): v for k, v in response.getheaders()}, response.read()
        finally:
            conn.close()


@contextlib.contextmanager
def serving(root: Path):
    server = ViewServer(root.resolve(), 0)
    thread = threading.Thread(target=server.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True)
    thread.start()
    try:
        yield Client(server)
    finally:
        server.shutdown()
        server.server_close()
        thread.join(5)


def view_config(page: bytes) -> dict:
    match = re.search(rb'<meta name="chaox-view" content="([^"]*)">', page)
    assert match, "the page has no chaox-view settings"
    return json.loads(html.unescape(match.group(1).decode("utf-8")))


def test_one_run_is_served_read_only_with_the_player(tmp_path):
    run = record(tmp_path / "run")
    with serving(run) as client:
        status, headers, page = client.get(client.base)
        assert status == 200 and headers["content-type"].startswith("text/html")
        config = view_config(page)
        assert config == {"run": "run", "dir": str(run.resolve()), "list": None}
        # The page runs only its own inline script, by hash, and gets an opaque origin.
        script = re.search(rb"<script>(.*)</script>", page, re.S).group(1)
        digest = base64.b64encode(hashlib.sha256(script).digest()).decode()
        csp = headers["content-security-policy"]
        assert csp.startswith("sandbox allow-scripts;") and f"script-src 'sha256-{digest}'" in csp
        assert "connect-src 'self'" in csp and "unsafe-eval" not in csp
        assert headers["cache-control"] == "no-store" and headers["x-content-type-options"] == "nosniff"
        assert headers["referrer-policy"] == "no-referrer"
        for name in FILES:
            status, headers, body = client.get(client.base + name)
            assert status == 200, name
            assert body == (run / name).read_bytes()
            assert headers["content-security-policy"].startswith("sandbox; default-src 'none'")
            assert int(headers["content-length"]) == len(body)
        assert client.get(client.base + "run.json")[1]["content-type"] == "application/json"
        assert client.get(client.base + "frames/000000.cxf.gz")[1]["content-type"] == "application/gzip"
        status, headers, body = client.get(client.base + "run.json", method="HEAD")
        assert status == 200 and body == b"" and int(headers["content-length"]) == (run / "run.json").stat().st_size
        # The query string doesn't matter.
        assert client.get(client.base + "run.json?x=1")[0] == 200
        # A run that called a model has its calls in llm.jsonl (C18).
        assert client.get(client.base + "llm.jsonl")[0] == 404
        (run / "llm.jsonl").write_text('{"i": 0}\n')
        status, headers, body = client.get(client.base + "llm.jsonl")
        assert status == 200 and body == b'{"i": 0}\n' and headers["content-type"] == "application/x-ndjson"


def test_only_the_files_of_a_recording_are_served(tmp_path):
    run = record(tmp_path / "run")
    (run / "mcp.json").write_text("{}")
    (run / "secret.txt").write_text("secret")
    (run / "frames" / "notes.txt").write_text("notes")
    (run / "frames" / "000001.cxf").write_text("x")
    (run / "sub").mkdir()
    (run / "sub" / "run.json").write_text("{}")
    (tmp_path / "outside.txt").write_text("outside")
    with serving(run) as client:
        for path in [
            "mcp.json",
            "secret.txt",
            "frames/notes.txt",
            "frames/000001.cxf",
            "frames/1.cxf.gz",
            "frames/",
            "sub/run.json",
            "RUN.JSON",
            "../outside.txt",
            "frames/../run.json",
            "./run.json",
            "%2e%2e/outside.txt",
            "%72un.json",
            "frames%2f000000.cxf.gz",
            "run.json/",
            "\\run.json",
            "frames//000000.cxf.gz",
        ]:
            assert client.get(client.base + path)[0] == 404, path
        assert client.get(f"/{client.server.token}//run.json")[0] == 404
        assert client.get("/run.json")[0] == 404


def test_every_url_needs_the_token(tmp_path):
    run = record(tmp_path / "run")
    with serving(run) as client:
        token = client.server.token
        assert len(token) >= 43 and re.fullmatch(r"[A-Za-z0-9_-]+", token)
        for path in ["/", "/run.json", f"/{token[:-1]}/run.json", f"/{token}x/run.json", f"/x{token}/", "/favicon.ico"]:
            status, _, body = client.get(path)
            assert status == 404, path
            assert token.encode() not in body
        status, headers, _ = client.get(f"/{token}")
        assert status == 301 and headers["location"] == f"/{token}/"
        assert client.get(f"/{token}/run.json")[0] == 200
        with serving(run) as other:
            assert other.server.token != token
            assert other.get(f"/{token}/run.json")[0] == 404


def test_only_this_host_and_only_reads(tmp_path):
    run = record(tmp_path / "run")
    with serving(run) as client:
        path = client.base + "run.json"
        # A page on another site whose name resolves to 127.0.0.1 (DNS rebinding) names its own host.
        assert client.get(path, host=f"evil.example:{client.port}")[0] == 403
        assert client.get(path, host="127.0.0.1:1")[0] == 403
        assert client.get(path, host=None)[0] == 403
        assert client.get(path, host=f"localhost:{client.port}")[0] == 200
        for method in ["POST", "PUT", "PATCH", "DELETE", "OPTIONS"]:
            status, headers, _ = client.get(path, method=method)
            assert status == 405 and headers["allow"] == "GET, HEAD", method
        assert client.get(path, method="BREW")[0] == 501


def test_files_are_readable_by_the_sandboxed_page_only(tmp_path):
    run = record(tmp_path / "run")
    with serving(run) as client:
        path = client.base + "run.json"
        # The player page has an opaque origin, so its fetches say Origin: null.
        headers = client.get(path, headers={"Origin": "null"})[1]
        assert headers["access-control-allow-origin"] == "null" and headers["vary"] == "Origin"
        assert "access-control-allow-origin" not in client.get(path, headers={"Origin": "https://evil.example"})[1]
        assert "access-control-allow-origin" not in client.get(path)[1]


@posix_only
def test_symbolic_links_are_never_followed(tmp_path):
    outside = tmp_path / "outside"
    outside.mkdir()
    (outside / "secret.py").write_text("secret = 1\n")
    other = record(tmp_path / "other", seed=2)
    run = record(tmp_path / "run")
    (run / "sim.py").unlink()
    (run / "sim.py").symlink_to(outside / "secret.py")
    (run / "metrics.csv").unlink()
    (run / "metrics.csv").symlink_to(other / "metrics.csv")
    os.rename(run / "frames", run / "frames-real")
    (run / "frames").symlink_to(run / "frames-real", target_is_directory=True)
    with serving(run) as client:
        for name in ["sim.py", "metrics.csv", "frames/000000.cxf.gz"]:
            assert client.get(client.base + name)[0] == 404, name
        assert client.get(client.base + "run.json")[0] == 200
    # A run.json that is a link isn't a run.
    (run / "run.json").rename(run / "run-real.json")
    (run / "run.json").symlink_to(run / "run-real.json")
    assert not _view._is_run(run)


@posix_only
def test_a_link_in_place_of_a_file_or_a_directory_of_runs_is_left_out(tmp_path):
    root = tmp_path / "root"
    record(root / "runs" / "a")
    elsewhere = record(tmp_path / "elsewhere" / "b")
    (root / "runs" / "linked").symlink_to(elsewhere, target_is_directory=True)
    (root / "linked-runs").symlink_to(tmp_path / "elsewhere", target_is_directory=True)
    assert find_runs(root.resolve())[0] == ["runs/a"]
    with serving(root) as client:
        assert client.get(client.base + "r/runs/a/run.json")[0] == 200
        for path in ["r/runs/linked/run.json", "r/linked-runs/b/run.json", "r/runs/linked/"]:
            assert client.get(client.base + path)[0] == 404, path
        # Swapped for a link after the server found it: still refused.
        os.rename(root / "runs" / "a", root / "runs" / "a-real")
        (root / "runs" / "a").symlink_to(root / "runs" / "a-real", target_is_directory=True)
        assert client.get(client.base + "r/runs/a/run.json")[0] == 404


@posix_only
def test_a_fifo_in_place_of_a_file_does_not_hang_the_server(tmp_path):
    run = record(tmp_path / "run")
    (run / "logs.jsonl").unlink()
    os.mkfifo(run / "logs.jsonl")
    with serving(run) as client:
        assert client.get(client.base + "logs.jsonl")[0] == 404
        assert client.get(client.base + "run.json")[0] == 200


def test_a_directory_of_runs_is_listed(tmp_path):
    root = tmp_path / "project"
    record(root / ".chaox" / "runs" / "20261106-100000-walk", seed=1)
    failing = sim(
        """
        def setup(sim):
            pass

        def step(sim, dt):
            raise ValueError("boom")
        """
    )
    record(root / ".chaox" / "runs" / "20261106-110000-boom", source=failing)
    record(root / "sweeps" / "s1" / "runs" / "0", seed=3)  # four levels down: still found
    record(root / "a" / "b" / "c" / "d" / "e", seed=4)  # five: too deep
    record(root / "bad name", seed=5)  # a name a URL doesn't carry as is
    (root / "empty").mkdir()
    runs, skipped = find_runs(root.resolve())
    assert runs == [".chaox/runs/20261106-100000-walk", ".chaox/runs/20261106-110000-boom", "sweeps/s1/runs/0"]
    assert skipped == 1
    with serving(root) as client:
        status, headers, page = client.get(client.base)
        assert status == 200 and headers["content-type"].startswith("text/html")
        # The list runs no script at all.
        csp = headers["content-security-policy"]
        assert csp.startswith("sandbox; default-src 'none'") and "script-src" not in csp
        text = page.decode()
        assert "3 runs (1 more left out" in text
        links = re.findall(r'href="([^"]+)"', text)
        assert sorted(links) == sorted(f"{client.base}r/{run_id}/" for run_id in runs)
        assert '<td class="failed">failed</td>' in text and '<td class="completed">completed</td>' in text
        for run_id in runs:
            status, headers, player = client.get(f"{client.base}r/{run_id}/")
            assert status == 200 and headers["content-security-policy"].startswith("sandbox allow-scripts;")
            assert view_config(player) == {
                "run": run_id,
                "dir": str((root / run_id).resolve()),
                "list": client.base,
            }
            for name in FILES:
                assert client.get(f"{client.base}r/{run_id}/{name}")[0] == 200, (run_id, name)
        for path in ["r/", "r/nope/", "r/.chaox/runs/", "r/.chaox/", "r/empty/run.json", "r/a/b/c/d/e/run.json", "x/"]:
            assert client.get(client.base + path)[0] == 404, path
        # A run that finishes later shows up, and its files are served.
        record(root / ".chaox" / "runs" / "20261106-120000-late", seed=6)
        assert b"20261106-120000-late" in client.get(client.base)[2]
        assert client.get(client.base + "r/.chaox/runs/20261106-120000-late/run.json")[0] == 200


def test_the_list_shows_run_json_as_text(tmp_path):
    root = tmp_path / "runs"
    run = record(root / "a")
    manifest = json.loads((run / "run.json").read_text())
    manifest.update(
        filename="<script>alert(1)</script>.py",
        status="<b>odd</b>",
        params={"x": "<img src=x onerror=alert(1)>"},
        summary={"<i>k</i>": "&amp;"},
    )
    (run / "run.json").write_text(json.dumps(manifest))
    (root / "b").mkdir()
    (root / "b" / "run.json").write_text("not json")
    with serving(root) as client:
        text = client.get(client.base)[2].decode()
        assert "<script" not in text and "<img" not in text and "<b>" not in text and "<i>" not in text
        assert "&lt;script&gt;alert(1)&lt;/script&gt;.py" in text and "&amp;amp;" in text
        assert ">unreadable<" in text
        page = client.get(client.base + "r/a/")[2]
        assert view_config(page)["run"] == "a"


def test_the_player_page_is_the_mcp_page_with_the_view_settings():
    template, script_hash = _view.player_page()
    page = _view.view_page(template, "runs/a", Path("/tmp/x"), "/t/")
    assert page.replace(re.search(r'<meta name="chaox-view"[^>]*>', page).group(0), "") == template
    assert view_config(page.encode()) == {"run": "runs/a", "dir": str(Path("/tmp/x/runs/a")), "list": "/t/"}
    assert script_hash.startswith("sha256-")
    with pytest.raises(RuntimeError):
        _view.view_page("<html></html>", "a", Path("/tmp"), None)


def test_the_browser_is_opened_through_a_file_only_this_user_reads(tmp_path, monkeypatch, capsys):
    run = record(tmp_path / "run")
    opened = []

    def fake_open(url):
        path = Path(url.removeprefix("file://"))
        opened.append((url, path.read_text(), stat.S_IMODE(path.stat().st_mode), path))
        return True

    monkeypatch.setattr(_view.webbrowser, "open", fake_open)
    monkeypatch.setattr(ViewServer, "serve_forever", lambda self, poll_interval=0.5: None)
    assert _view.serve(run.resolve(), 0) == 0
    out = capsys.readouterr().out
    url = re.search(r"http://127\.0\.0\.1:\d+/[A-Za-z0-9_-]+/", out).group(0)
    [(file_url, content, mode, path)] = opened
    assert file_url.startswith("file://") and url not in file_url
    assert html.escape(url, quote=True) in content and 'http-equiv="refresh"' in content
    if sys.platform != "win32":
        assert mode == 0o600
    assert not path.exists()


def test_view_usage_errors(tmp_path, capsys):
    assert main(["view", str(tmp_path / "missing")]) == 2
    assert "not a directory" in capsys.readouterr().err
    (tmp_path / "file").write_text("x")
    assert main(["view", str(tmp_path / "file")]) == 2
    assert main(["view", str(tmp_path), "--port", "70000"]) == 2
    with socket.socket() as busy:
        busy.bind(("127.0.0.1", 0))
        busy.listen()
        port = busy.getsockname()[1]
        assert main(["view", str(tmp_path), "--port", str(port), "--no-browser"]) == 2
        assert f"--port {port}" in capsys.readouterr().err


@pytest.mark.skipif(sys.platform == "win32", reason="sends SIGINT")
def test_chaox_view_serves_until_ctrl_c(tmp_path):
    run = record(tmp_path / "run")
    process = subprocess.Popen(
        [sys.executable, "-m", "chaox", "view", str(run), "--no-browser"],
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
    )
    try:
        url = None
        for line in process.stdout:
            match = re.search(r"http://127\.0\.0\.1:(\d+)(/[A-Za-z0-9_-]+/)", line)
            if match:
                url = match
                break
        assert url, "no address printed"
        conn = http.client.HTTPConnection("127.0.0.1", int(url.group(1)), timeout=10)
        conn.request("GET", url.group(2) + "run.json")
        response = conn.getresponse()
        assert response.status == 200 and json.loads(response.read())["status"] == "completed"
        conn.close()
        process.send_signal(signal.SIGINT)
        assert process.wait(10) == 0
        assert "stopped" in process.stderr.read()
    finally:
        if process.poll() is None:
            process.kill()
            process.wait()


# --- chaox view --watch ---


def wait_for(predicate, timeout: float = 60.0, what: str = "the watcher"):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        value = predicate()
        if value:
            return value
        time.sleep(0.05)
    raise AssertionError(f"timed out waiting for {what}")


@contextlib.contextmanager
def watching(sim_path: Path, root: Path, params=None, **options):
    logs: list[str] = []
    watcher = Watcher(
        sim_path.resolve(), root.resolve(), params=params or (lambda source, name: None), log=logs.append, **options
    )
    server = ViewServer(root.resolve(), 0, watch=watcher)
    watcher.start()
    thread = threading.Thread(target=server.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True)
    thread.start()
    try:
        yield Client(server), watcher, logs
    finally:
        watcher.stop()
        server.shutdown()
        server.server_close()
        thread.join(5)


def newest(watcher, after: str | None = None):
    return wait_for(lambda: (run := watcher.state()["run"]) and run != after and run, what=f"a run after {after}")


def run_names(root: Path) -> list[str]:
    return sorted(p.name for p in root.iterdir() if p.is_dir())


def test_watch_serves_the_newest_run_and_follows_each_save(tmp_path):
    model = tmp_path / "model.py"
    model.write_text(SOURCE)
    root = tmp_path / "runs"
    fail = {"now": False}

    def params(source, name):
        if fail["now"]:
            raise ValueError("-p 'n=3': unknown parameter 'n' (parameters: m)")
        return {"n": 3}

    with watching(model, root, params=params, seed=5, steps=6) as (client, watcher, logs):
        assert newest(watcher) == "0001"
        status, headers, body = client.get(client.base + "watch.json", headers={"Origin": "null"})
        assert status == 200 and headers["content-type"] == "application/json"
        assert headers["access-control-allow-origin"] == "null" and headers["cache-control"] == "no-store"
        assert json.loads(body) == {
            "run": "0001",
            "running": False,
            "message": None,
            "file": "model.py",
            "page": client.base + "r/0001/",
        }
        # The root goes to the newest run's page, which follows the next.
        status, headers, _ = client.get(client.base)
        assert status == 302 and headers["location"] == client.base + "r/0001/"
        status, _, page = client.get(client.base + "r/0001/")
        assert status == 200
        assert view_config(page) == {
            "run": "model.py · run 1",
            "dir": str((root / "0001").resolve()),
            "list": None,
            "watch": {
                "url": client.base + "watch.json",
                "run": "0001",
                "file": "model.py",
                "path": str(model.resolve()),
            },
        }
        run = json.loads(client.get(client.base + "r/0001/run.json")[2])
        assert run["seed"] == 5 and run["steps"] == 6 and run["params"] == {"n": 3} and run["filename"] == "model.py"

        # A save runs it again (same seed), and the newest run changes.
        model.write_text(SOURCE.replace("0.1, sim.x.shape", "0.2, sim.x.shape") + "\n# changed\n")
        assert newest(watcher, "0001") == "0002"
        second = json.loads(client.get(client.base + "r/0002/run.json")[2])
        assert second["seed"] == 5 and second["code_sha256"] != run["code_sha256"]
        assert any("model.py changed: running it again (run 0002)" in line for line in logs)

        # A save -p no longer fits isn't run: the page is told why, and the newest run stays.
        fail["now"] = True
        model.write_text(SOURCE + "\n# renamed\n")
        wait_for(lambda: watcher.state()["message"], what="the message")
        state = json.loads(client.get(client.base + "watch.json")[2])
        assert state["message"] == "Not run: -p 'n=3': unknown parameter 'n' (parameters: m)"
        assert state["run"] == "0002" and state["running"] is False
        # Nothing a request sends changes anything.
        assert client.get(client.base + "watch.json", method="POST")[0] == 405
        assert client.get("/watch.json")[0] == 404


def test_watch_waits_for_the_first_run(tmp_path):
    model = tmp_path / "model.py"
    model.write_text(SOURCE.replace("def setup(sim):", "import time\n\ndef setup(sim):\n    time.sleep(3)"))
    with watching(model, tmp_path / "runs", seed=1) as (client, watcher, _logs):
        wait_for(lambda: watcher.state()["running"], what="the first run to start")
        status, headers, page = client.get(client.base)
        assert status == 200 and headers["content-security-policy"].startswith("sandbox allow-scripts;")
        assert view_config(page)["watch"]["run"] is None
        assert json.loads(client.get(client.base + "watch.json")[2])["page"] is None
        # The run going isn't served until it has ended.
        assert client.get(client.base + "r/0001/")[0] == 404
        newest(watcher)
        assert client.get(client.base + "r/0001/")[0] == 200


def test_a_save_stops_the_run_going(tmp_path):
    model = tmp_path / "model.py"
    model.write_text(SOURCE.replace("def setup(sim):", "import time\n\ndef setup(sim):\n    time.sleep(120)"))
    root = tmp_path / "runs"
    with watching(model, root, seed=1) as (_client, watcher, _logs):
        wait_for(lambda: watcher.state()["running"] and (root / "0001").is_dir(), what="the first run")
        model.write_text(SOURCE)
        assert newest(watcher) == "0002"
        # The stale run was stopped and what it left removed.
        wait_for(lambda: not (root / "0001").exists(), what="run 0001 to go")
        assert run_names(root) == ["0002"]


def test_only_the_newest_runs_are_kept(tmp_path, monkeypatch):
    monkeypatch.setattr(_watch, "KEEP", 2)
    model = tmp_path / "model.py"
    model.write_text(SOURCE)
    root = tmp_path / "runs"
    # Folders that were there before, named like runs but not made here, are never removed.
    for name in ("0001", "2010", "2011"):
        (root / name).mkdir(parents=True)
        (root / name / "photo.jpg").write_bytes(b"mine")
    with watching(model, root, seed=1) as (_client, watcher, _logs):
        run = newest(watcher)
        for i in range(3):
            model.write_text(SOURCE + "\n" + "#" * (i + 1) + "\n")
            run = newest(watcher, run)
        assert run == "2015"
        kept = ["0001", "2010", "2011", "2014", "2015"]
        wait_for(lambda: run_names(root) == kept, what="the old runs to go")
    # The next watcher knows which runs the last one made.
    with watching(model, root, seed=1) as (_client, watcher, _logs):
        assert newest(watcher) == "2016"
        wait_for(lambda: run_names(root) == [*kept[:3], "2015", "2016"], what="the old run to go")


def test_a_run_without_a_recording_says_why(tmp_path):
    model = tmp_path / "model.py"
    model.write_text(SOURCE.replace("def setup(sim):", "import os\n\ndef setup(sim):\n    os._exit(3)"))
    root = tmp_path / "runs"
    with watching(model, root, seed=1) as (client, watcher, _logs):
        message = wait_for(lambda: watcher.state()["message"], what="the message")
        assert "Run 0001: The run's process ended (exit code 3) without writing its recording." in message
        assert watcher.state()["run"] is None
        assert not (root / "0001").exists()
        assert json.loads(client.get(client.base + "watch.json")[2])["message"] == message


def test_view_watch_usage_errors(tmp_path, capsys):
    model = tmp_path / "model.py"
    model.write_text(SOURCE)
    assert main(["view", str(model)]) == 2
    assert "not a directory" in capsys.readouterr().err
    assert main(["view", str(tmp_path), "-p", "n=3"]) == 2
    assert "-p goes with --watch" in capsys.readouterr().err
    assert main(["view", str(tmp_path), "--seed", "3"]) == 2
    assert "--seed goes with --watch" in capsys.readouterr().err
    assert main(["view", "--watch", str(tmp_path)]) == 2
    assert "no such file" in capsys.readouterr().err
    assert main(["view", "--watch", str(model), "--data", str(tmp_path / "missing")]) == 2
    assert "not a directory" in capsys.readouterr().err


@pytest.mark.skipif(sys.platform == "win32", reason="sends SIGINT")
def test_chaox_view_watch_runs_the_file_until_ctrl_c(tmp_path):
    model = tmp_path / "model.py"
    model.write_text(SOURCE)
    process = subprocess.Popen(
        [sys.executable, "-m", "chaox", "view", "--watch", "model.py", "-p", "n=3", "--seed", "2", "--no-browser"],
        cwd=tmp_path,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
    )
    try:
        url = None
        for line in process.stdout:
            match = re.search(r"http://127\.0\.0\.1:(\d+)(/[A-Za-z0-9_-]+/)", line)
            if match:
                url = match
                break
        assert url, "no address printed"

        def state():
            conn = http.client.HTTPConnection("127.0.0.1", int(url.group(1)), timeout=10)
            try:
                conn.request("GET", url.group(2) + "watch.json")
                return json.loads(conn.getresponse().read())
            finally:
                conn.close()

        wait_for(lambda: state()["run"] == "0001", what="the first run")
        run = json.loads((tmp_path / ".chaox" / "watch" / "model" / "0001" / "run.json").read_text())
        assert run["params"] == {"n": 3} and run["seed"] == 2
        # -p names a parameter the file no longer has: not run, and the page says why.
        model.write_text(SOURCE.replace("n=cx.integer", "m=cx.integer").replace("params.n", "params.m"))
        message = wait_for(lambda: state()["message"], what="the message")
        assert message == "Not run: -p 'n=3': unknown parameter 'n' (parameters: m)"
        process.send_signal(signal.SIGINT)
        assert process.wait(15) == 0
        err = process.stderr.read()
        assert "running model.py (run 0001)" in err and "not run: -p 'n=3'" in err and "stopped" in err
    finally:
        if process.poll() is None:
            process.kill()
            process.wait()
