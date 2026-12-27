from __future__ import annotations

import json
import os
import sys
import threading
import time
import urllib.parse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

import pytest

from chaox_worker import worker as worker_mod
from chaox_worker.client import Client

HERE = Path(__file__).parent
SRC = HERE.parent / "src"
FAKE_CHAOX = HERE / "fake_chaox"


def _refuse(constant: str) -> None:
    """A NaN isn't JSON to the cloudrunner."""
    raise ValueError(constant)


class FakeRunner:
    """The cloudrunner's worker API, recording what the worker sends."""

    def __init__(self, spec: dict[str, Any], token: str = "cxr_test") -> None:
        self.spec = spec
        self.token = token
        self.requests: list[tuple[str, str, bytes]] = []
        self.uploads: dict[str, bytes] = {}
        self.progress: list[int] = []
        self.finish: dict[str, Any] | None = None
        self.check_result: dict[str, Any] | None = None
        self.claimed = False
        self.refuse_token = False
        # What an upload answers first, by file: (status, body) pairs, used up one by one before it is stored.
        self.upload_answers: dict[str, list[tuple[int, bytes]]] = {}
        self.progress_delay = 0.0
        # Data files (C16): what GET data/{name} answers (missing names are 404), and how often each was asked for.
        self.data: dict[str, bytes] = {}
        self.data_requests: list[str] = []
        # LLM batches (C18): what the worker sent, and how the cloudrunner answers (status, body).
        self.llm_bodies: list[dict[str, Any]] = []
        self.llm_answer = lambda body: (
            200,
            {
                "results": [
                    {"text": f"answer to {p}", "model": "m", "inputTokens": 2, "outputTokens": 3}
                    for p in body["prompts"]
                ]
            },
        )
        runner = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args: Any) -> None:
                pass

            def _reply(self, code: int, body: bytes = b"") -> None:
                self.send_response(code)
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def _handle(self) -> None:
                length = int(self.headers.get("Content-Length") or 0)
                body = self.rfile.read(length) if length else b""
                runner.requests.append((self.command, self.path, body))
                if runner.refuse_token or self.headers.get("Authorization") != f"Bearer {runner.token}":
                    return self._reply(401, b'{"error":"invalid or expired task token"}')
                prefix = "/v1/tasks/run-x/"
                if not self.path.startswith(prefix):
                    return self._reply(404)
                what = self.path[len(prefix) :]
                if what == "input":
                    if runner.claimed:
                        return self._reply(409, b'{"error":"the input was already fetched"}')
                    runner.claimed = True
                    return self._reply(200, json.dumps(runner.spec).encode())
                if what.startswith("data/"):
                    name = urllib.parse.unquote(what[len("data/") :])
                    runner.data_requests.append(name)
                    if name not in runner.data:
                        return self._reply(404, b'{"error":"the data file is no longer in storage"}')
                    return self._reply(200, runner.data[name])
                if what == "progress":
                    time.sleep(runner.progress_delay)
                    runner.progress.append(json.loads(body)["stepsCompleted"])
                elif what.startswith("files/"):
                    name = what[len("files/") :]
                    if runner.upload_answers.get(name):
                        return self._reply(*runner.upload_answers[name].pop(0))
                    runner.uploads[name] = body
                elif what == "check-result":
                    runner.check_result = json.loads(body)
                elif what == "finish":
                    if len(body) > 64 << 10:
                        return self._reply(413, b'{"error":"body too large"}')
                    try:
                        runner.finish = json.loads(body, parse_constant=_refuse)
                    except ValueError:
                        return self._reply(400, b'{"error":"invalid JSON body"}')
                elif what == "llm":
                    runner.llm_bodies.append(json.loads(body))
                    status, answer = runner.llm_answer(json.loads(body))
                    return self._reply(status, json.dumps(answer).encode())
                return self._reply(204)

            do_GET = do_POST = do_PUT = _handle

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.url = f"http://127.0.0.1:{self.server.server_address[1]}"
        threading.Thread(target=self.server.serve_forever, daemon=True).start()

    def close(self) -> None:
        self.server.shutdown()
        self.server.server_close()


def run_spec(**overrides: Any) -> dict[str, Any]:
    spec = {
        "kind": "quick",
        "id": "123e4567-e89b-12d3-a456-426614174000",
        "source": "ok",
        "filename": "sim.py",
        "params": {"n": 3},
        "seed": 7,
        "steps": 5,
        "dt": 0.5,
        "maxFrames": 2000,
        "timeLimitSeconds": 30,
        "memoryMb": 1024,
        "cpuMillicores": 2000,
        "limitMemory": False,
        "maxOutputBytes": 1 << 30,
    }
    spec.update(overrides)
    return spec


@pytest.fixture
def make_worker(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    """Builds a Worker against a FakeRunner; its simulation process imports the fake chaox."""
    runners: list[FakeRunner] = []
    real_env = worker_mod.child_env

    def env_with_fake_chaox(spec: dict[str, Any], workspace: Path) -> dict[str, str]:
        env = real_env(spec, workspace)
        env["PYTHONPATH"] = os.pathsep.join([str(FAKE_CHAOX), str(SRC)])
        return env

    monkeypatch.setattr(worker_mod, "child_env", env_with_fake_chaox)

    def make(spec: dict[str, Any]) -> tuple[worker_mod.Worker, FakeRunner]:
        runner = FakeRunner(spec)
        runners.append(runner)
        workspace = tmp_path / f"ws{len(runners)}"
        workspace.mkdir()
        client = Client(runner.url, "run-x", runner.token, retry_for=1)
        return worker_mod.Worker(client, workspace, result_file=str(workspace / "termination-log")), runner

    yield make
    for r in runners:
        r.close()


assert sys.version_info >= (3, 11)
