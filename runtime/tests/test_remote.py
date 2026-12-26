"""``chaox push`` and ``chaox pull`` against a stand-in for a Chaox server's ``/mcp`` (Streamable HTTP, JSON-RPC).

The stand-in keeps simulations, versions and data files in memory, checks the bearer token and its scopes as the
server does (read: get_simulation, get_data_file; write: save_simulation, put_data_file), answers as JSON or as a
server-sent event stream, and serves data files at signed links that need no token.
"""

from __future__ import annotations

import base64
import contextlib
import hashlib
import json
import os
import re
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

import pytest

from chaox.cli import main
from conftest import sim

TOKEN = "chx_readwrite"
SCOPES = {"chx_readwrite": {"read", "write"}, "chx_write": {"write"}, "chx_read": {"read"}}
SOURCE = sim(
    """
    params = cx.params(n=cx.integer(5, min=1, max=50))
    cx.settings(steps=3)

    def setup(sim):
        pass

    def step(sim, dt):
        cx.metric("n", sim.params.n)
    """
)
TABLE = "city,people\nOslo,700000\n"
BINARY = bytes(range(256)) * 4  # not UTF-8: goes as base64
BIG = ("x" * 99 + "\n").encode() * 3000  # 300 KB of text: more than get_data_file returns as text


class FakeChaox(ThreadingHTTPServer):
    daemon_threads = True

    def __init__(self, mode: str = "json"):
        super().__init__(("127.0.0.1", 0), Handler)
        self.mode = mode  # json | sse | redirect:<url> | 404
        self.base = f"http://127.0.0.1:{self.server_address[1]}"
        self.sims: dict[str, dict[str, Any]] = {}
        self.calls: list[tuple[str, dict[str, Any]]] = []  # (tool, arguments)
        self.requests: list[dict[str, Any]] = []  # every request: path, method, headers
        self.lock = threading.Lock()

    # --- The store, as the tool layer keeps it ---

    def current(self, sid: str) -> dict[str, Any]:
        return self.sims[sid]["versions"][-1]

    def version(self, sid: str, number: int | None) -> dict[str, Any] | None:
        versions = self.sims[sid]["versions"]
        if number is None:
            return versions[-1]
        return next((v for v in versions if v["version"] == number), None)

    @staticmethod
    def entry(name: str, data: bytes) -> dict[str, Any]:
        return {"name": name, "size": len(data), "sha256": hashlib.sha256(data).hexdigest()}

    def tool(self, name: str, args: dict[str, Any], scopes: set[str]) -> dict[str, Any]:
        needs = "write" if name in ("save_simulation", "put_data_file") else "read"
        if needs not in scopes:
            raise Refusal("forbidden", f"This API key lacks the '{needs}' scope.")
        if name == "save_simulation":
            sid = args.get("simulation_id")
            if sid is None:
                sid = f"sim-{len(self.sims) + 1}"
                self.sims[sid] = {
                    "name": args["name"],
                    "description": args.get("description"),
                    "public": False,
                    "versions": [{"version": 1, "code": args["code"], "files": {}, "locked": False}],
                }
            else:
                if sid not in self.sims:
                    raise Refusal("not-found", "No such simulation.")
                saved = self.sims[sid]
                if args.get("new_version"):
                    if saved["public"]:
                        raise Refusal("forbidden", "A new version of a public simulation is published in the web app.")
                    last = saved["versions"][-1]
                    last["locked"] = True
                    saved["versions"].append(
                        {
                            "version": last["version"] + 1,
                            "code": args["code"],
                            "files": dict(last["files"]),
                            "locked": False,
                        }
                    )
                else:
                    self.current(sid)["code"] = args["code"]
                saved["name"] = args["name"]
                if "description" in args:
                    saved["description"] = args["description"]
            return {
                "simulation_id": sid,
                "version": self.current(sid)["version"],
                "url": f"{self.base}/simulations/{sid}",
                "params_schema": [],
            }
        sid = args.get("simulation_id")
        if sid not in self.sims:
            raise Refusal("not-found", "No such simulation.")
        if name == "get_simulation":
            version = self.version(sid, args.get("version"))
            if version is None:
                raise Refusal("not-found", "No such version.")
            saved = self.sims[sid]
            return {
                "id": sid,
                "name": saved["name"],
                "description": saved["description"],
                "readme": None,
                "code": version["code"],
                "version": version["version"],
                "versions": [{"version": v["version"], "locked": v["locked"]} for v in saved["versions"]],
                "params_schema": [],
                "data_files": [self.entry(n, d) for n, d in sorted(version["files"].items())],
                "public": saved["public"],
                "workspace": "me",
                "url": f"{self.base}/simulations/{sid}",
            }
        if name == "put_data_file":
            data = args["text"].encode() if "text" in args else base64.b64decode(args["base64"], validate=True)
            version = self.current(sid)
            version["files"][args["name"]] = data
            return {
                "simulation_id": sid,
                "version": version["version"],
                "file": self.entry(args["name"], data),
                "data_files": [self.entry(n, d) for n, d in sorted(version["files"].items())],
            }
        if name == "get_data_file":
            version = self.version(sid, args.get("version"))
            data = (version or {}).get("files", {}).get(args["name"])
            if data is None:
                raise Refusal("not-found", "No such file.")
            limit = args.get("max_bytes", 65536)
            answer = {**self.entry(args["name"], data), "truncated": len(data) > limit}
            with contextlib.suppress(UnicodeDecodeError):
                answer["text"] = data[:limit].decode()
            answer["download_url"] = f"{self.base}/dl/{sid}/{version['version']}/{args['name']}?sig=s"
            return answer
        raise Refusal("invalid-input", f"Unknown tool {name}.")

    def tools(self) -> list[str]:
        return [tool for tool, _ in self.calls]


class Refusal(Exception):
    def __init__(self, code: str, message: str):
        super().__init__(message)
        self.code = code


class Handler(BaseHTTPRequestHandler):
    server: FakeChaox

    def log_message(self, *args):  # quiet
        pass

    def _send(self, status: int, body: bytes = b"", kind: str = "application/json", headers: dict | None = None):
        self.send_response(status)
        if body or status != 202:
            self.send_header("Content-Type", kind)
        for k, v in (headers or {}).items():
            self.send_header(k, v)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _record(self):
        with self.server.lock:
            self.server.requests.append({"path": self.path, "method": self.command, "headers": dict(self.headers)})

    def do_GET(self):
        self._record()
        match = re.fullmatch(r"/dl/([^/]+)/(\d+)/([^/?]+)\?sig=s", self.path)
        if not match:
            return self._send(404, b"{}")
        version = self.server.version(match.group(1), int(match.group(2)))
        data = version["files"].get(match.group(3)) if version else None
        if data is None:
            return self._send(404, b"{}")
        if getattr(self.server, "corrupt_downloads", False):
            data = data[:-1] + b"!"
        return self._send(200, data, "application/octet-stream")

    def do_POST(self):
        self._record()
        mode = self.server.mode
        if mode.startswith("redirect:"):
            return self._send(307, b"", headers={"Location": mode.removeprefix("redirect:")})
        if self.path != "/mcp" or mode == "404":
            return self._send(404, b'{"title": "Not Found"}')
        auth = self.headers.get("Authorization", "")
        token = auth.removeprefix("Bearer ") if auth.startswith("Bearer ") else None
        if token not in SCOPES:
            return self._send(401, b'{"title": "Unauthorized"}', headers={"WWW-Authenticate": "Bearer"})
        message = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        if "id" not in message:
            return self._send(202)
        if message["method"] == "initialize":
            result = {
                "protocolVersion": "2025-06-18",
                "serverInfo": {"name": "chaox", "version": "0.4.0"},
                "capabilities": {},
            }
        elif message["method"] == "tools/call":
            name, args = message["params"]["name"], message["params"]["arguments"]
            with self.server.lock:
                self.server.calls.append((name, args))
                try:
                    structured = self.server.tool(name, args, SCOPES[token])
                    result = {"content": [{"type": "text", "text": "ok"}], "structuredContent": structured}
                except Refusal as refusal:
                    error = {"code": refusal.code, "message": str(refusal)}
                    if getattr(self.server, "escape_in_errors", False):
                        error["message"] += "\x1b[31m red \x07"
                    result = {
                        "content": [{"type": "text", "text": str(refusal)}],
                        "structuredContent": {"error": error},
                        "isError": True,
                    }
        else:
            reply = {"jsonrpc": "2.0", "id": message["id"], "error": {"code": -32601, "message": "Method not found"}}
            return self._send(200, json.dumps(reply).encode())
        reply = json.dumps({"jsonrpc": "2.0", "id": message["id"], "result": result}).encode()
        if mode == "sse":
            note = b'event: message\ndata: {"jsonrpc":"2.0","method":"notifications/message","params":{}}\n\n'
            return self._send(200, note + b"event: message\ndata: " + reply + b"\n\n", "text/event-stream")
        return self._send(200, reply)


@contextlib.contextmanager
def serving(mode: str = "json"):
    server = FakeChaox(mode)
    thread = threading.Thread(target=server.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True)
    thread.start()
    try:
        yield server
    finally:
        server.shutdown()
        server.server_close()
        thread.join(5)


@pytest.fixture
def chaox(monkeypatch, tmp_path):
    for name in ("HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy", "ALL_PROXY", "all_proxy"):
        monkeypatch.delenv(name, raising=False)
    monkeypatch.chdir(tmp_path)
    with serving() as server:
        monkeypatch.setenv("CHAOX_URL", server.base)
        monkeypatch.setenv("CHAOX_TOKEN", TOKEN)
        yield server


@pytest.fixture
def project(tmp_path) -> Path:
    (tmp_path / "data").mkdir()
    (tmp_path / "data" / "cities.csv").write_text(TABLE)
    (tmp_path / "data" / "weights.bin").write_bytes(BINARY)
    (tmp_path / "data" / "not a data file.txt").write_text("left out")
    path = tmp_path / "walk.py"
    path.write_text(SOURCE)
    return path


def cli(args, capsys):
    code = main([str(a) for a in args])
    out, err = capsys.readouterr()
    return code, out, err


def link(directory: Path) -> dict[str, Any]:
    [entry] = json.loads((directory / ".chaox" / "remote.json").read_text())["links"]
    return entry


# --- push ---


def test_push_creates_a_private_simulation_with_its_data_files(chaox, project, capsys):
    code, out, err = cli(["push", project], capsys)
    assert code == 0, err
    assert out.startswith(f"Pushed walk.py to {chaox.base}: 'walk', simulation sim-1, version 1 (new simulation).")
    assert "Data files: put cities.csv, weights.bin." in out
    assert f"{chaox.base}/simulations/sim-1" in out and "It is private" in out
    saved = chaox.sims["sim-1"]
    assert saved["versions"][0]["code"] == SOURCE and saved["name"] == "walk"
    assert saved["versions"][0]["files"] == {"cities.csv": TABLE.encode(), "weights.bin": BINARY}
    # Text as text, bytes as base64.
    puts = {args["name"]: args for tool, args in chaox.calls if tool == "put_data_file"}
    assert puts["cities.csv"]["text"] == TABLE and "base64" in puts["weights.bin"]
    # The handshake, then the tools; every request to /mcp carries the token, and nothing else was asked.
    assert chaox.tools() == ["save_simulation", "put_data_file", "put_data_file"]
    assert all(r["path"] == "/mcp" and r["headers"]["Authorization"] == f"Bearer {TOKEN}" for r in chaox.requests)
    assert all(r["headers"]["Accept"] == "application/json, text/event-stream" for r in chaox.requests)
    entry = link(project.parent)
    assert entry["server"] == chaox.base and entry["file"] == "walk.py" and entry["simulation_id"] == "sim-1"
    assert entry["code_sha256"] == hashlib.sha256(SOURCE.encode()).hexdigest()
    assert set(entry["data"]) == {"cities.csv", "weights.bin"}


def test_push_again_updates_the_same_simulation_with_only_what_changed(chaox, project, capsys):
    assert cli(["push", project, "--name", "Random walk"], capsys)[0] == 0
    chaox.calls.clear()
    code, out, _ = cli(["push", project], capsys)
    assert code == 0 and "(unchanged)" in out and "2 unchanged" in out
    assert chaox.tools() == ["get_simulation"]

    project.write_text(SOURCE + "\n# more\n")
    (project.parent / "data" / "cities.csv").write_text(TABLE + "Bergen,290000\n")
    chaox.calls.clear()
    code, out, _ = cli(["push", project], capsys)
    assert code == 0 and "'Random walk', simulation sim-1, version 1 (updated)" in out
    assert "put cities.csv; 1 unchanged" in out
    assert chaox.tools() == ["get_simulation", "save_simulation", "put_data_file"]
    assert chaox.current("sim-1")["code"].endswith("# more\n") and len(chaox.sims) == 1


def test_push_refuses_to_replace_code_changed_on_the_server(chaox, project, capsys):
    assert cli(["push", project], capsys)[0] == 0
    chaox.current("sim-1")["code"] = SOURCE + "\n# edited in the web app\n"
    project.write_text(SOURCE + "\n# edited here\n")
    code, _, err = cli(["push", project], capsys)
    assert code == 1
    assert "'walk' changed on" in err and "chaox pull sim-1 --out other.py" in err and "--force" in err
    assert chaox.current("sim-1")["code"].endswith("# edited in the web app\n")
    code, _, _ = cli(["push", project, "--force"], capsys)
    assert code == 0 and chaox.current("sim-1")["code"].endswith("# edited here\n")


def test_push_refuses_to_replace_a_data_file_changed_on_the_server(chaox, project, capsys):
    assert cli(["push", project], capsys)[0] == 0
    theirs = TABLE + "Oslo,700000\n"
    chaox.current("sim-1")["files"]["cities.csv"] = theirs.encode()
    chaox.current("sim-1")["files"]["theirs.csv"] = b"a\n1\n"
    # Not changed here: their file stays, and is theirs to pull.
    chaox.calls.clear()
    code, _, err = cli(["push", project], capsys)
    assert code == 1 and err.count("cities.csv changed on") == 1 and "chaox pull sim-1 --out other/walk.py" in err
    assert chaox.tools() == ["get_simulation"]
    assert chaox.current("sim-1")["files"]["cities.csv"] == theirs.encode()
    # The same change on both sides is no conflict, and --force replaces.
    (project.parent / "data" / "cities.csv").write_text(theirs)
    assert cli(["push", project], capsys)[0] == 0
    chaox.current("sim-1")["files"]["cities.csv"] = TABLE.encode()
    assert cli(["push", project, "--force"], capsys)[0] == 0
    assert chaox.current("sim-1")["files"]["cities.csv"] == theirs.encode()
    assert "theirs.csv" in chaox.current("sim-1")["files"]


def test_a_push_that_fails_half_way_is_continued_by_the_next(chaox, project, capsys, monkeypatch):
    put = chaox.tool

    def full(name, args, scopes):
        if name == "put_data_file" and args["name"] == "weights.bin":
            raise Refusal("limit", "The simulation's data files are full.")
        return put(name, args, scopes)

    monkeypatch.setattr(chaox, "tool", full)
    code, _, err = cli(["push", project], capsys)
    assert code == 1 and "the code is saved, but not weights.bin: push again to send the rest" in err
    assert link(project.parent)["simulation_id"] == "sim-1" and set(link(project.parent)["data"]) == {"cities.csv"}
    # An edit before the next push isn't a conflict, and there is still one simulation.
    project.write_text(SOURCE + "\n# more\n")
    monkeypatch.setattr(chaox, "tool", put)
    code, out, err = cli(["push", project], capsys)
    assert code == 0, err
    assert "put weights.bin; 1 unchanged" in out and list(chaox.sims) == ["sim-1"]


def test_push_new_version_requires_private_simulation(chaox, project, capsys):
    assert cli(["push", project], capsys)[0] == 0
    chaox.sims["sim-1"]["public"] = True
    code, _, err = cli(["push", project, "--new-version"], capsys)
    assert code == 1 and "web app" in err and "edit the draft" in err
    assert not chaox.current("sim-1")["locked"]


def test_push_new_version_create_and_id(chaox, project, capsys):
    assert cli(["push", project], capsys)[0] == 0
    project.write_text(SOURCE + "\n# v2\n")
    code, out, _ = cli(["push", project, "--new-version"], capsys)
    assert code == 0 and "version 2 (updated)" in out
    assert [v["locked"] for v in chaox.sims["sim-1"]["versions"]] == [True, False]
    # The new version starts with the files: nothing to put again.
    assert "2 unchanged" in out
    # --create makes another simulation; the link then points at it.
    assert cli(["push", project, "--create", "--name", "Copy"], capsys)[0] == 0
    assert set(chaox.sims) == {"sim-1", "sim-2"} and link(project.parent)["simulation_id"] == "sim-2"
    # --id pushes to a simulation the file wasn't linked to.
    other = project.parent / "other.py"
    other.write_text(SOURCE + "\n# other\n")
    assert cli(["push", other, "--id", "sim-1", "--data", project.parent / "data"], capsys)[0] == 0
    assert chaox.current("sim-1")["code"].endswith("# other\n")


@pytest.mark.parametrize(
    ("args", "message"),
    [
        (["--new-version"], "--new-version saves a new version of a simulation pushed before"),
        (["--create", "--id", "sim-1"], "give one of them"),
        (["--publish"], "an API key can't publish a simulation"),
    ],
)
def test_push_usage_errors_send_nothing(chaox, project, capsys, args, message):
    code, _, err = cli(["push", project, *args], capsys)
    assert code == 2 and message in err
    assert chaox.calls == []


def test_push_of_a_file_that_does_not_load_sends_nothing(chaox, tmp_path, capsys):
    broken = tmp_path / "broken.py"
    broken.write_text("import chaox as cx\ndef setup(sim)\n")
    code, _, err = cli(["push", broken], capsys)
    assert code == 1 and "broken.py doesn't load: line 2" in err and "nothing was pushed" in err
    assert chaox.requests == []


def test_a_data_file_too_large_to_push_stops_it_before_anything_is_sent(chaox, project, capsys):
    (project.parent / "data" / "huge.bin").write_bytes(b"\0" * (5 * 1024 * 1024 + 1))
    code, _, err = cli(["push", project], capsys)
    assert code == 1 and "huge.bin is 5.2 MB" in err and "Nothing was pushed" in err
    assert chaox.requests == []


def test_a_token_without_the_read_scope_pushes_over_what_it_last_pushed(chaox, project, capsys, monkeypatch):
    assert cli(["push", project], capsys)[0] == 0
    monkeypatch.setenv("CHAOX_TOKEN", "chx_write")
    (project.parent / "data" / "cities.csv").write_text(TABLE + "Bergen,290000\n")
    project.write_text(SOURCE + "\n# blind\n")
    chaox.calls.clear()
    code, _, err = cli(["push", project], capsys)
    assert code == 0, err
    assert "can't read simulation sim-1 first" in err and "lacks the 'read' scope" in err
    assert chaox.tools() == ["get_simulation", "save_simulation", "put_data_file"]
    # A new simulation needs no read.
    assert cli(["push", project, "--create"], capsys)[0] == 0


# --- pull ---


def test_pull_writes_the_code_and_the_data_files(chaox, project, tmp_path, capsys):
    (project.parent / "data" / "big.txt").write_bytes(BIG)
    assert cli(["push", project, "--name", "Random walk"], capsys)[0] == 0
    chaox.requests.clear()
    out_dir = tmp_path / "elsewhere"
    code, out, err = cli(["pull", "sim-1", "--out", out_dir / "walk.py"], capsys)
    assert code == 0, err
    assert (
        f"Pulled 'Random walk' (simulation sim-1, version 1) from {chaox.base}: {out_dir / 'walk.py'} written." in out
    )
    assert (out_dir / "walk.py").read_text() == SOURCE
    assert (out_dir / "data" / "cities.csv").read_text() == TABLE
    assert (out_dir / "data" / "weights.bin").read_bytes() == BINARY
    assert (out_dir / "data" / "big.txt").read_bytes() == BIG
    # The file too large for get_data_file's text, and the binary one, came from their signed links, without the
    # token; everything else went to /mcp with it.
    downloads = [r for r in chaox.requests if r["path"].startswith("/dl/")]
    assert sorted(r["path"].split("/")[4].split("?")[0] for r in downloads) == ["big.txt", "weights.bin"]
    assert all("Authorization" not in r["headers"] for r in downloads)
    assert all(r["headers"].get("Authorization") == f"Bearer {TOKEN}" for r in chaox.requests if r["path"] == "/mcp")
    assert link(out_dir)["simulation_id"] == "sim-1"
    # The pulled file pushes back to the same simulation.
    (out_dir / "walk.py").write_text(SOURCE + "\n# from elsewhere\n")
    assert cli(["push", out_dir / "walk.py"], capsys)[0] == 0
    assert chaox.current("sim-1")["code"].endswith("# from elsewhere\n") and len(chaox.sims) == 1


def test_pull_names_the_file_after_the_simulation_and_takes_its_address(chaox, project, tmp_path, capsys):
    assert cli(["push", project, "--name", "Random Walk: 2D!"], capsys)[0] == 0
    pulled = tmp_path / "pulled"
    pulled.mkdir()
    os.chdir(pulled)
    code, _, _ = cli(["pull", f"{chaox.base}/simulations/sim-1"], capsys)
    assert code == 0 and (pulled / "random_walk_2d.py").read_text() == SOURCE
    # An address on another server isn't followed with this token.
    code, _, err = cli(["pull", "https://elsewhere.example/simulations/sim-1"], capsys)
    assert code == 2 and "the token goes only to its own server" in err


def test_pull_keeps_local_changes_unless_forced(chaox, project, tmp_path, capsys):
    assert cli(["push", project], capsys)[0] == 0
    copy = tmp_path / "copy" / "walk.py"
    assert cli(["pull", "sim-1", "--out", copy], capsys)[0] == 0
    # Changed on the server only: the pulled file is updated.
    chaox.current("sim-1")["code"] = SOURCE + "\n# server\n"
    code, out, _ = cli(["pull", "sim-1", "--out", copy], capsys)
    assert code == 0 and "updated" in out and copy.read_text().endswith("# server\n")
    # Changed here too: refused, then replaced with --force.
    copy.write_text(SOURCE + "\n# mine\n")
    chaox.current("sim-1")["code"] = SOURCE + "\n# server again\n"
    code, _, err = cli(["pull", "sim-1", "--out", copy], capsys)
    assert code == 1 and "has changes of its own" in err and copy.read_text().endswith("# mine\n")
    assert cli(["pull", "sim-1", "--out", copy, "--force"], capsys)[0] == 0
    assert copy.read_text().endswith("# server again\n")
    # A data file changed here is kept, and nothing is written.
    (copy.parent / "data" / "cities.csv").write_text("mine\n")
    chaox.current("sim-1")["files"]["cities.csv"] = b"theirs\n"
    chaox.current("sim-1")["code"] = SOURCE + "\n# third\n"
    code, _, err = cli(["pull", "sim-1", "--out", copy], capsys)
    assert code == 1 and "cities.csv has changes of its own" in err
    assert (
        copy.read_text().endswith("# server again\n") and (copy.parent / "data" / "cities.csv").read_text() == "mine\n"
    )


def test_pull_of_an_older_version_then_push_needs_force(chaox, project, tmp_path, capsys):
    assert cli(["push", project], capsys)[0] == 0
    project.write_text(SOURCE + "\n# v2\n")
    assert cli(["push", project, "--new-version"], capsys)[0] == 0
    old = tmp_path / "old" / "walk.py"
    code, out, _ = cli(["pull", "sim-1", "--version", "1", "--out", old], capsys)
    assert code == 0 and "version 1" in out and old.read_text() == SOURCE
    old.write_text(SOURCE + "\n# from v1\n")
    code, _, err = cli(["push", old], capsys)
    assert code == 1 and "changed on" in err


def test_a_download_that_does_not_match_writes_nothing(chaox, project, tmp_path, capsys):
    assert cli(["push", project], capsys)[0] == 0
    chaox.corrupt_downloads = True
    out = tmp_path / "x" / "walk.py"
    code, _, err = cli(["pull", "sim-1", "--out", out], capsys)
    assert code == 1 and "isn't the one the server lists" in err
    assert not out.exists() and not (out.parent / "data").exists()


def test_a_data_file_name_a_simulation_cannot_read_is_left_out(chaox, project, tmp_path, capsys):
    assert cli(["push", project], capsys)[0] == 0
    chaox.current("sim-1")["files"]["../evil.csv"] = b"evil\n"
    out = tmp_path / "x" / "walk.py"
    code, _, err = cli(["pull", "sim-1", "--out", out], capsys)
    assert code == 0 and "left out data files whose names a simulation can't read: ../evil.csv" in err
    assert not (tmp_path / "x" / "evil.csv").exists() and not (tmp_path / "evil.csv").exists()


def test_pull_of_a_simulation_that_is_not_there(chaox, capsys):
    code, _, err = cli(["pull", "sim-9"], capsys)
    assert code == 1 and "No such simulation." in err


# --- The connection ---


def test_server_sent_event_answers(chaox, project, tmp_path, capsys):
    chaox.mode = "sse"
    assert cli(["push", project], capsys)[0] == 0
    assert cli(["pull", "sim-1", "--out", tmp_path / "sse" / "walk.py"], capsys)[0] == 0
    assert (tmp_path / "sse" / "walk.py").read_text() == SOURCE


def test_tokens_are_checked(chaox, project, capsys, monkeypatch):
    monkeypatch.setenv("CHAOX_TOKEN", "chx_wrong")
    code, _, err = cli(["push", project], capsys)
    assert code == 1 and "refused the token in CHAOX_TOKEN" in err
    monkeypatch.delenv("CHAOX_TOKEN")
    code, _, err = cli(["push", project], capsys)
    assert code == 1 and "needs an API key" in err
    monkeypatch.setenv("CHAOX_TOKEN", "chx_read")
    code, _, err = cli(["push", project], capsys)
    assert code == 1 and "lacks the 'write' scope" in err
    monkeypatch.setenv("CHAOX_TOKEN", "chx a\nb")
    assert cli(["push", project], capsys)[0] == 2


@pytest.mark.parametrize(
    ("url", "message"),
    [
        (None, "set CHAOX_URL"),
        ("ftp://chaox.example.com", "isn't a server address"),
        ("chaox.example.com", "isn't a server address"),
        ("http://chaox.example.com", "a token is only sent over https://"),
        ("https://me:secret@chaox.example.com", "leave the user name and password out"),
        ("https://chaox.example.com/?x=1", "without a query"),
    ],
)
def test_server_addresses(chaox, project, capsys, monkeypatch, url, message):
    if url is None:
        monkeypatch.delenv("CHAOX_URL")
    else:
        monkeypatch.setenv("CHAOX_URL", url)
    code, _, err = cli(["push", project], capsys)
    assert code == 2 and message in err
    assert chaox.requests == []


def test_the_address_may_name_mcp_itself(chaox, project, capsys, monkeypatch):
    monkeypatch.setenv("CHAOX_URL", chaox.base + "/mcp/")
    assert cli(["push", project], capsys)[0] == 0
    assert link(project.parent)["server"] == chaox.base


def test_redirects_are_not_followed(chaox, project, capsys, monkeypatch):
    with serving() as elsewhere:
        chaox.mode = f"redirect:{elsewhere.base}/mcp"
        code, _, err = cli(["push", project], capsys)
        assert code == 1 and f"redirects to {elsewhere.base}/mcp" in err and "doesn't follow redirects" in err
        assert elsewhere.requests == []


def test_an_address_that_is_not_an_mcp_endpoint(chaox, project, capsys):
    chaox.mode = "404"
    code, _, err = cli(["push", project], capsys)
    assert code == 1 and f"{chaox.base}/mcp isn't an MCP endpoint (HTTP 404)" in err


def test_a_server_that_cannot_be_reached(chaox, project, capsys, monkeypatch):
    monkeypatch.setenv("CHAOX_URL", "http://127.0.0.1:9")
    code, _, err = cli(["push", project], capsys)
    assert code == 1 and "can't be reached" in err


def test_server_text_is_printed_without_control_characters(chaox, capsys):
    chaox.escape_in_errors = True
    code, _, err = cli(["pull", "sim-9"], capsys)
    assert code == 1 and "No such simulation.[31m red" in err and "\x1b" not in err and "\x07" not in err


def test_json_output(chaox, project, tmp_path, capsys):
    code, out, _ = cli(["push", project, "--json"], capsys)
    pushed = json.loads(out)
    assert code == 0 and pushed["simulation_id"] == "sim-1" and pushed["created"] is True
    assert [f["name"] for f in pushed["data"]["put"]] == ["cities.csv", "weights.bin"]
    code, out, _ = cli(["pull", "sim-1", "--out", tmp_path / "j" / "walk.py", "--json"], capsys)
    pulled = json.loads(out)
    assert code == 0 and pulled["code"] == "new" and len(pulled["data"]["written"]) == 2
