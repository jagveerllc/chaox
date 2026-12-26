"""Smoke test of a running cloudrunner through its signed API: a check, a run to completion, a cancel.

Runs where it can reach the cloudrunner and knows CALLBACK_SECRET, for example inside the compose container
(standard library only):

    docker compose exec -T cloudrunner /opt/chaox/bin/python -I - < cloudrunner/scripts/smoke.py

It prints the run's id; its recording is under runs/<id>/ in the bucket. Callbacks go to CALLBACK_BASE_URL as
usual (a backend that doesn't know the run answers 404, which the cloudrunner only logs).
"""

import hashlib
import hmac
import json
import os
import sys
import time
import urllib.error
import urllib.request
import uuid

BASE = os.environ.get("CLOUDRUNNER_URL", "http://127.0.0.1:8080")
SECRET = os.environ["CALLBACK_SECRET"]

SIM = """import numpy as np
import chaox as cx

params = cx.params(n=cx.integer(100, min=2, max=1000))
cx.settings(steps=50, dt=0.1)


def setup(sim):
    sim.pos = sim.rng.uniform(0, 100, (sim.params.n, 2))


def step(sim, dt):
    sim.pos = (sim.pos + sim.rng.normal(0, 1, sim.pos.shape)) % 100
    cx.points("walkers", sim.pos, bounds=(0, 0, 100, 100))
    cx.metric("mean x", float(sim.pos[:, 0].mean()))
"""


def call(method: str, path: str, body: dict | None = None, secret: str = SECRET) -> tuple[int, dict]:
    data = b"" if body is None else json.dumps(body).encode()
    ts = str(int(time.time()))
    sig = hmac.new(secret.encode(), f"{method}\n{path}\n{ts}\n".encode() + data, hashlib.sha256).hexdigest()
    req = urllib.request.Request(
        BASE + path,
        data=data if body is not None else None,
        method=method,
        headers={"Content-Type": "application/json", "X-Chaox-Timestamp": ts, "X-Chaox-Signature": sig},
    )
    try:
        with urllib.request.urlopen(req, timeout=60) as resp:
            raw = resp.read()
            return resp.status, json.loads(raw) if raw else {}
    except urllib.error.HTTPError as e:
        raw = e.read()
        return e.code, json.loads(raw) if raw else {}


def wait(run_id: str, want: set[str], timeout: float = 120) -> dict:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        code, st = call("GET", f"/run/{run_id}")
        if code == 200 and st["status"] in want:
            return st
        time.sleep(0.5)
    raise SystemExit(f"run {run_id} never reached {want}: {st}")


def main() -> int:
    for path in ("/check", "/run"):
        code, _ = call("POST", path, {}, secret="not the secret")
        assert code == 401, f"a request signed with another secret must be refused, got {code}"
    code, _ = call("POST", "/run", {"runId": str(uuid.uuid4())})
    assert code == 400, f"an incomplete run request must be refused, got {code}"

    start = time.monotonic()
    code, res = call("POST", "/check", {"checkId": str(uuid.uuid4()), "source": SIM, "params": {"n": 10}})
    assert code == 200 and res.get("ok") is True, (code, res)
    print(f"check: ok in {time.monotonic() - start:.1f}s, channels {res['channels']['order']}")

    run_id = str(uuid.uuid4())
    start = time.monotonic()
    request = {
        "runId": run_id,
        "kind": "quick",
        "source": SIM,
        "params": {"n": 200},
        "seed": 1,
        "steps": None,
        "dt": None,
        "maxFrames": 2000,
        "timeLimitSeconds": 60,
        "cpuMillicores": 1000,
        "memoryMb": 1024,
    }
    code, res = call("POST", "/run", request)
    assert code == 202 and res == {"runId": run_id, "status": "queued"}, (code, res)
    st = wait(run_id, {"completed", "time_limit", "failed", "error"})
    assert st["status"] == "completed" and st["stepsCompleted"] == 50 and st["outputUri"].endswith(run_id), st
    print(
        f"run {run_id}: {st['status']} in {time.monotonic() - start:.1f}s, {st['durationSeconds']}s billed, "
        f"{st['cpuMillicores']}m CPU, {st['outputUri']}"
    )

    slow = SIM.replace("cx.settings(steps=50", "cx.settings(steps=100000").replace(
        "def step(sim, dt):\n", "def step(sim, dt):\n    import time; time.sleep(0.05)\n"
    )
    cancel_id = str(uuid.uuid4())
    request.update(runId=cancel_id, source=slow)
    assert call("POST", "/run", request)[0] == 202
    wait(cancel_id, {"running"})
    # The replica holding the run answers 200 with its final status (docs/CONTRACTS.md, DELETE /run/{runId}).
    code, stopped = call("DELETE", f"/run/{cancel_id}")
    assert code == 200 and stopped["status"] == "canceled" and stopped.get("startedAt"), (code, stopped)
    assert wait(cancel_id, {"canceled"}, 10)["status"] == "canceled"
    print(f"run {cancel_id}: canceled")
    print(f"RUN_ID={run_id}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
