"""chaox mcp, the local MCP server: the C12 tools through the MCP SDK's in-process client, and over stdio."""

from __future__ import annotations

import asyncio
import base64
import json
import os
import subprocess
import sys
import textwrap
import time
from contextlib import asynccontextmanager
from pathlib import Path

import pytest

pytest.importorskip("mcp")

from mcp import Client, StdioServerParameters
from mcp.client.extension import advertise

import chaox as cx
from chaox._results import inline_recording
from chaox.mcp._contract import contract
from chaox.mcp._project import Project, normalize_notes
from chaox.mcp._tools import LocalTools, Settings
from chaox.mcp.server import build_server

RUNTIME = Path(__file__).resolve().parents[1]
EXAMPLES = RUNTIME / "examples"
APPS = advertise("io.modelcontextprotocol/ui", {"mimeTypes": ["text/html;profile=mcp-app"]})
pytestmark = pytest.mark.anyio


@pytest.fixture
def anyio_backend():
    return "asyncio"


@asynccontextmanager
async def connect(root: Path, *, apps: bool = True, mode: str = "legacy", **settings):
    tools = LocalTools(Project(root), Settings(**settings))
    async with Client(build_server(tools), mode=mode, extensions=[APPS] if apps else None) as client:
        yield client


async def call(client, name: str, arguments: dict | None = None):
    result = await client.call_tool(name, arguments or {})
    return result.structured_content, result.content[0].text, result.is_error


def sim(body: str) -> str:
    return "import numpy as np\nimport chaox as cx\n" + textwrap.dedent(body).lstrip("\n")


COUNTER = sim(
    """
    params = cx.params(n=cx.integer(10, min=1, max=100), rate=0.5)
    cx.settings(steps=300, dt=0.5)

    def setup(sim):
        sim.x = 0.0

    def step(sim, dt):
        sim.x += sim.params.rate * dt
        cx.metric("x", sim.x)
        cx.metric("n", sim.params.n)
        cx.points("dots", np.column_stack([np.arange(sim.params.n), np.full(sim.params.n, sim.x)]))
    """
)


def alive(pid: int) -> bool:
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    return True


def wait_dead(pid: int, seconds: float = 10.0) -> bool:
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        if not alive(pid):
            return True
        time.sleep(0.05)
    return False


# --- The contract ---


async def test_tools_list_is_the_contract(tmp_path):
    async with connect(tmp_path) as client:
        listed = await client.list_tools()
        assert client.instructions == contract()["instructions"]
    got = [tool.model_dump(by_alias=True, exclude_none=True, mode="json") for tool in listed.tools]
    assert got == contract()["tools"]


def test_the_packaged_contract_is_shared_mcp_tools_json():
    packaged = RUNTIME / "src" / "chaox" / "mcp" / "tools.json"
    shared = RUNTIME.parent / "shared" / "mcp" / "tools.json"
    if not shared.exists():
        pytest.skip("not in a repository checkout")
    assert packaged.read_bytes() == shared.read_bytes(), "run python3 runtime/scripts/sync-mcp.py"


async def test_modern_protocol_clients_get_the_same_tools(tmp_path):
    async with connect(tmp_path, mode="auto") as client:
        listed = await client.list_tools()
        content, _, error = await call(client, "get_guide", {"topic": "rules"})
    assert [t.name for t in listed.tools] == [t["name"] for t in contract()["tools"]]
    assert not error and content["text"].startswith("## Rules")


async def test_resources_player_and_guide(tmp_path):
    async with connect(tmp_path) as client:
        listed = await client.list_resources()
        player = (await client.read_resource("ui://chaox/player")).contents[0]
        guide = (await client.read_resource("chaox://guide/channels")).contents[0]
        whole = (await client.read_resource("chaox://guide")).contents[0]
        with pytest.raises(Exception, match="No resource"):
            await client.read_resource("chaox://guide/nothing")
    assert [r.uri for r in listed.resources] == [r["uri"] for r in contract()["resources"]]
    assert player.mime_type == "text/html;profile=mcp-app"
    assert player.text.startswith("<!doctype html>") and "<script>" in player.text and "src=" not in player.text
    # Recordings come inline, so the player declares no outside origins.
    assert player.meta == {"ui": {"csp": {"connectDomains": [], "resourceDomains": []}, "prefersBorder": True}}
    assert guide.mime_type == "text/markdown" and guide.text.startswith("## Channels")
    assert whole.text.startswith("# Writing Chaox simulations")


# --- get_guide, search_examples ---


async def test_guide_topics(tmp_path):
    async with connect(tmp_path) as client:
        overview, text, error = await call(client, "get_guide")
        assert not error and overview["topic"] == "overview" and text == overview["text"]
        assert overview["text"].startswith("# Writing Chaox simulations")
        for topic, heading in contract()["guide"]["topics"].items():
            content, _, error = await call(client, "get_guide", {"topic": topic})
            assert not error
            assert content["text"].startswith(f"## {heading}\n")
            assert "\n## " not in content["text"]  # one section only
        content, text, error = await call(client, "get_guide", {"topic": "everything"})
    assert error and content["error"]["code"] == "invalid-input" and "topic" in text


async def test_search_examples(tmp_path):
    async with connect(tmp_path) as client:
        found, text, _ = await call(client, "search_examples", {"query": "simpy queue", "limit": 3})
        listed, _, _ = await call(client, "search_examples", {"limit": 20})
        none, _, _ = await call(client, "search_examples", {"query": "zzzqqq"})
        bad, _, error = await call(client, "search_examples", {"limit": 0})
    assert found["examples"][0]["id"] == "bank_queue"
    assert found["examples"][0]["packages"] == ["numpy", "simpy"]
    assert found["examples"][0]["code"] == (EXAMPLES / "bank_queue.py").read_text()
    assert "```python" in text
    assert len(listed["examples"]) == len(list(EXAMPLES.glob("*.py")))
    assert none == {"examples": []}
    assert error and bad["error"]["code"] == "invalid-input"
    assert all(e["data_files"] == [] for e in listed["examples"] if e["id"] != "migration")


async def test_an_example_that_reads_a_data_file_comes_with_it_and_runs_once_saved_with_it(tmp_path):
    cities = (EXAMPLES / "data" / "cities.csv").read_text()
    # The example imports pandas, which a run's child imports without bytecode in a fresh venv (uv compiles none): on
    # a loaded machine that took over a quick run's 60 s, so this run gets 180 s and is followed past one call's 25 s.
    async with connect(tmp_path, quick_seconds=180) as client:
        found, text, _ = await call(client, "search_examples", {"query": "migration"})
        example = found["examples"][0]
        assert example["id"] == "migration"
        assert example["data_files"] == [{"name": "cities.csv", "size": len(cities.encode()), "text": cities}]
        # The text content carries the payload too, for clients that pass only the text to the model.
        assert "It reads data files (cities.csv): save it, then put_data_file each one before you run it." in text
        assert f"cities.csv ({len(cities.encode())} bytes):\n```text\n{cities.rstrip()}\n```" in text
        assert f"```python\n{example['code'].rstrip()}\n```" in text
        # What an agent does with it: save the example, put its files, run it.
        saved, _, _ = await call(client, "save_simulation", {"code": example["code"], "name": example["title"]})
        for file in example["data_files"]:
            put, _, error = await call(
                client,
                "put_data_file",
                {"simulation_id": saved["simulation_id"], "name": file["name"], "text": file["text"]},
            )
            assert not error, put
        run, _, _ = await call(client, "run_simulation", {"simulation_id": saved["simulation_id"], "steps": 5})
        for _ in range(8):
            if run["status"] not in ("queued", "running"):
                break
            run, _, _ = await call(client, "get_run", {"run_id": run["run_id"], "wait_seconds": 25})
    assert run["status"] == "completed", run["error"]


def test_example_data_files_are_given_as_text_base64_or_by_size(tmp_path):
    from chaox.mcp._content import MAX_EXAMPLE_DATA_BYTES, _data_file

    (tmp_path / "a.csv").write_text("x\n1\n")
    (tmp_path / "w.bin").write_bytes(b"\x93NUMPY\x00\xff")
    (tmp_path / "nul.txt").write_bytes(b"a\x00b")
    (tmp_path / "big.csv").write_bytes(b"x" * (MAX_EXAMPLE_DATA_BYTES + 1))
    (tmp_path / "link.csv").symlink_to(tmp_path / "a.csv")

    assert _data_file(tmp_path / "a.csv") == {"name": "a.csv", "size": 4, "text": "x\n1\n"}
    assert _data_file(tmp_path / "w.bin") == {"name": "w.bin", "size": 8, "base64": "k05VTVBZAP8="}
    assert _data_file(tmp_path / "nul.txt") == {"name": "nul.txt", "size": 3, "base64": "YQBi"}
    assert _data_file(tmp_path / "big.csv") == {"name": "big.csv", "size": MAX_EXAMPLE_DATA_BYTES + 1}
    assert _data_file(tmp_path / "link.csv") is None and _data_file(tmp_path / "none.csv") is None


# --- check_simulation ---


async def test_check(tmp_path):
    async with connect(tmp_path) as client:
        good, text, error = await call(client, "check_simulation", {"code": (EXAMPLES / "boids.py").read_text()})
        broken, broken_text, _ = await call(client, "check_simulation", {"code": "import chaox as cx\nx = (1 +\n"})
        params, _, _ = await call(client, "check_simulation", {"code": COUNTER, "params": {"n": 1000}})
        big, _, big_error = await call(client, "check_simulation", {"code": "#" * (256 * 1024 + 1)})
    assert not error and good["ok"] and good["params"][0]["name"] == "n" and text.startswith("ok")
    assert good["channels"]["order"] == ["flock", "polarisation", "mean speed"]
    assert not broken["ok"] and broken["problems"][0]["line"] == 2 and "SyntaxError" in broken_text
    assert not params["ok"] and params["problems"][0]["phase"] == "params"
    assert big_error and big["error"]["code"] == "too-large"


async def test_a_check_that_hangs_is_killed_with_what_it_started(tmp_path):
    pid_file = tmp_path / "child.pid"
    code = sim(
        f"""
        import subprocess, time
        def setup(sim):
            child = subprocess.Popen(["sleep", "60"])
            open({str(pid_file)!r}, "w").write(str(child.pid))
            time.sleep(60)
        def step(sim, dt):
            pass
        """
    )
    # The budget covers the child's start too: a fresh interpreter importing numpy and chaox without bytecode
    # (PYTHONDONTWRITEBYTECODE, and uv doesn't compile a new venv) took over 2 s on a loaded machine, so setup()
    # never got to start its process. 6 s leaves room for that; the check still has to be killed at its limit.
    budget = 6
    started = time.monotonic()
    async with connect(tmp_path / "p", check_seconds=budget) as client:
        result, _, error = await call(client, "check_simulation", {"code": code})
    assert time.monotonic() - started < budget + 13
    assert not error and not result["ok"]
    assert result["problems"][0]["phase"] == "limit" and f"longer than {budget} s" in result["problems"][0]["message"]
    assert pid_file.exists(), f"setup() didn't start its process within the check's {budget} s (a very slow start?)"
    assert wait_dead(int(pid_file.read_text())), "the process the check started outlived it"


# --- run_simulation, get_run, get_run_data ---


async def test_a_missing_argument_with_a_few_values_says_what_they_are(tmp_path):
    async with connect(tmp_path) as client:
        result, text, error = await call(client, "get_run_data", {"run_id": "r1"})
    assert error and result["error"]["code"] == "invalid-input"
    assert result["error"]["message"] == (
        'Invalid arguments for get_run_data: \'what\' is a required property: "metrics" or "logs".'
    )
    assert text == f"Error (invalid-input): {result['error']['message']}"


async def test_a_quick_run_returns_its_result_and_recording(tmp_path):
    async with connect(tmp_path) as client:
        run, text, error = await call(client, "run_simulation", {"code": COUNTER, "seed": 7, "params": {"n": 5}})
        again, _, _ = await call(client, "get_run", {"run_id": run["run_id"]})
    assert not error
    assert run["status"] == "completed" and run["kind"] == "quick" and run["simulation_id"] is None
    assert (run["steps"], run["steps_completed"], run["t"], run["seed"]) == (300, 300, 150.0, 7)
    assert run["params"] == {"n": 5, "rate": 0.5}
    assert run["summary"] == {"x": 75.0, "n": 5.0}
    x = run["metrics"]["x"]
    assert (x["last"], x["min"], x["max"]) == (75.0, 0.25, 75.0)
    assert len(x["points"]) == 100 and x["points"][0] == [1, 0.25] and x["points"][-1] == [300, 75.0]
    assert run["channels"]["order"] == ["x", "n", "dots"]
    assert run["params_schema"][0] == {"name": "n", "kind": "integer", "default": 10, "min": 1, "max": 100}
    files = run["recording"]["inline"]
    assert set(files) == {
        "run.json",
        "sim.py",
        "metrics.csv",
        "logs.jsonl",
        "frames/000000.cxf.gz",
        "frames/000001.cxf.gz",
        "frames/000002.cxf.gz",
        "frames/000003.cxf.gz",
    }
    assert json.loads(base64.b64decode(files["run.json"]))["status"] == "completed"
    assert base64.b64decode(files["sim.py"]).decode() == COUNTER
    run_dir = Path(run["path"])
    assert run_dir.parent == (tmp_path / "runs").resolve() and (run_dir / "run.json").is_file()
    assert json.loads((run_dir / "mcp.json").read_text())["status"] == "finished"
    assert text.startswith(f"Run {run['run_id']}: completed, 300 of 300 steps") and "  x: 75;" in text
    assert "base64" not in text and len(text) < 3000
    assert again["status"] == "completed" and again["metrics"] == run["metrics"]


async def test_no_inline_recording_without_mcp_apps(tmp_path):
    async with connect(tmp_path, apps=False) as client:
        run, _, _ = await call(client, "run_simulation", {"code": COUNTER, "steps": 10})
    assert run["status"] == "completed" and run["recording"] is None


async def test_a_recording_over_5_mb_is_not_inlined(tmp_path):
    code = sim(
        """
        def setup(sim):
            pass
        def step(sim, dt):
            cx.points("noise", sim.rng.uniform(0, 1, (20000, 2)))
        """
    )
    async with connect(tmp_path) as client:
        run, text, _ = await call(client, "run_simulation", {"code": code, "steps": 60, "seed": 1})
    assert run["status"] == "completed" and run["recording"] is None
    assert "too large to show inline" in text and f"chaox view {run['path']}" in text


async def test_runs_continue_in_the_background(tmp_path):
    code = sim(
        """
        import time
        def setup(sim):
            pass
        def step(sim, dt):
            time.sleep(0.05)
            cx.metric("step", sim.step)
        """
    )
    async with connect(tmp_path) as client:
        run, text, _ = await call(client, "run_simulation", {"code": code, "steps": 40, "wait_seconds": 0})
        assert run["status"] == "running" and run["recording"] is None and run["metrics"] == {}
        assert "get_run" in text
        # On a busy host the simulation process may take more than a second to start.
        # Still require a real progress update while the run is active.
        deadline = time.monotonic() + 15
        while True:
            await asyncio.sleep(0.1)
            polled, _, _ = await call(client, "get_run", {"run_id": run["run_id"]})
            if polled["steps_completed"] or polled["status"] != "running" or time.monotonic() >= deadline:
                break
        done, _, _ = await call(client, "get_run", {"run_id": run["run_id"], "wait_seconds": 25})
        data, _, _ = await call(client, "get_run_data", {"run_id": run["run_id"], "what": "metrics"})
    assert polled["status"] == "running" and 0 < polled["steps_completed"] < 40
    assert done["status"] == "completed" and done["steps_completed"] == 40
    assert data["rows"] == 40


async def test_failed_runs_are_results_not_tool_errors(tmp_path):
    raises = sim(
        """
        def setup(sim):
            sim.k = 3
        def step(sim, dt):
            if sim.step == sim.k:
                raise ValueError("boom")
            cx.metric("k", sim.step)
        """
    )
    async with connect(tmp_path) as client:
        failed, text, error = await call(client, "run_simulation", {"code": raises, "steps": 10})
        syntax, _, _ = await call(client, "run_simulation", {"code": "import chaox as cx\ndef setup(sim:\n"})
        params, ptext, perror = await call(client, "run_simulation", {"code": COUNTER, "params": {"n": 1000}})
    assert not error and failed["status"] == "failed" and failed["steps_completed"] == 3
    assert failed["error"]["phase"] == "step" and failed["error"]["line"] == 7 and "boom" in failed["error"]["message"]
    assert failed["recording"] is not None  # the player shows how far it got
    assert "Error (step, after 3 steps, line 7): ValueError: boom" in text
    assert syntax["status"] == "failed" and syntax["error"]["phase"] == "load" and syntax["error"]["line"] == 2
    assert not perror and params["status"] == "failed" and params["error"]["phase"] == "params"
    assert params["recording"] is None and "n" in ptext


async def test_time_limits(tmp_path):
    slow = sim(
        """
        import time
        def setup(sim):
            pass
        def step(sim, dt):
            time.sleep(0.2)
            cx.metric("s", sim.step)
        """
    )
    stuck = sim(
        """
        import time
        def setup(sim):
            pass
        def step(sim, dt):
            time.sleep(1000)
        """
    )
    async with connect(tmp_path, quick_seconds=1, grace_seconds=1) as client:
        limited, _, _ = await call(client, "run_simulation", {"code": slow, "steps": 1000})
        killed, text, _ = await call(client, "run_simulation", {"code": stuck, "steps": 5})
    assert limited["status"] == "time_limit" and 0 < limited["steps_completed"] < 1000
    assert limited["recording"] is not None and limited["metrics"]["s"]["points"]
    assert killed["status"] == "error" and "ran longer than" in killed["error"]["message"]
    assert "stopped" in text


async def test_runs_at_once_are_limited(tmp_path):
    code = sim(
        """
        import time
        def setup(sim):
            pass
        def step(sim, dt):
            time.sleep(0.1)
        """
    )
    async with connect(tmp_path, max_runs=1) as client:
        first, _, _ = await call(client, "run_simulation", {"code": code, "steps": 30, "wait_seconds": 0})
        second, text, error = await call(client, "run_simulation", {"code": code, "steps": 1})
        await call(client, "get_run", {"run_id": first["run_id"], "wait_seconds": 25})
        third, _, third_error = await call(client, "run_simulation", {"code": code, "steps": 1})
    assert error and second["error"]["code"] == "limit-reached" and "--max-runs" in text
    assert not third_error and third["status"] == "completed"


async def test_run_data(tmp_path):
    async with connect(tmp_path) as client:
        run, _, _ = await call(client, "run_simulation", {"code": COUNTER, "seed": 1})
        rid = run["run_id"]
        csv_data, text, _ = await call(client, "get_run_data", {"run_id": rid, "what": "metrics"})
        json_data, _, _ = await call(
            client, "get_run_data", {"run_id": rid, "what": "metrics", "names": ["x"], "every": 100, "format": "json"}
        )
        capped, _, _ = await call(client, "get_run_data", {"run_id": rid, "what": "metrics", "max_rows": 7})
        logs, _, _ = await call(client, "get_run_data", {"run_id": rid, "what": "logs", "format": "json"})
        missing, _, missing_error = await call(client, "get_run_data", {"run_id": "nope", "what": "logs"})
    lines = csv_data["data"].splitlines()
    assert csv_data["format"] == "csv" and csv_data["rows"] == 600 and not csv_data["truncated"]
    assert lines[0] == "step,t,name,value" and lines[1] == "1,0.5,x,0.25" and len(lines) == 601
    assert text.startswith("600 metrics rows:")
    assert json_data["data"] == [
        {"step": 100, "t": 50.0, "name": "x", "value": 25.0},
        {"step": 200, "t": 100.0, "name": "x", "value": 50.0},
        {"step": 300, "t": 150.0, "name": "x", "value": 75.0},
    ]
    assert capped["rows"] == 7 and capped["truncated"]
    assert logs == {"format": "json", "rows": 0, "truncated": False, "data": []}
    assert missing_error and missing["error"]["code"] == "not-found"


async def test_run_data_csv_starts_no_spreadsheet_formula(tmp_path):
    code = "import chaox as cx\n\ndef setup(sim):\n    cx.log('=1+1')\n\ndef step(sim, dt):\n    cx.metric('@x', -2)\n"
    async with connect(tmp_path) as client:
        run, _, _ = await call(client, "run_simulation", {"code": code, "steps": 1})
        metrics, _, _ = await call(client, "get_run_data", {"run_id": run["run_id"], "what": "metrics"})
        logs, _, _ = await call(client, "get_run_data", {"run_id": run["run_id"], "what": "logs"})
    assert metrics["data"].splitlines()[1].split(",")[2:] in (["'@x", "-2.0"], ["'@x", "-2"])
    assert logs["data"].splitlines()[1].endswith(",'=1+1")


async def test_compare_runs(tmp_path):
    async with connect(tmp_path) as client:
        a, _, _ = await call(client, "run_simulation", {"code": COUNTER, "seed": 1, "params": {"rate": 0.5}})
        b, _, _ = await call(client, "run_simulation", {"code": COUNTER, "seed": 2, "params": {"rate": 1.0}})
        ids = [a["run_id"], b["run_id"]]
        result, text, error = await call(client, "compare_runs", {"run_ids": ids})
        picked, _, _ = await call(client, "compare_runs", {"run_ids": ids[::-1], "metrics": ["x", "none"], "points": 3})
        bare, _, _ = await call(client, "compare_runs", {"run_ids": ids, "points": 0})
        twice, twice_text, twice_error = await call(client, "compare_runs", {"run_ids": [ids[0], ids[0]]})
        missing, _, missing_error = await call(client, "compare_runs", {"run_ids": [ids[0], "nope"]})
        one, _, one_error = await call(client, "compare_runs", {"run_ids": [ids[0]]})
    assert not error
    assert [run["run_id"] for run in result["runs"]] == ids
    assert [run["seed"] for run in result["runs"]] == [1, 2]
    assert result["params"] == {"rate": [0.5, 1.0]}
    assert result["same_params"] == {"n": 10}
    assert list(result["metrics"]) == ["x", "n"] and result["metrics_total"] == 2
    x = result["metrics"]["x"]
    assert x["last"] == [75.0, 150.0] and x["max"] == [75.0, 150.0]
    assert [len(points) for points in x["points"]] == [20, 20]
    assert x["points"][0][0] == a["metrics"]["x"]["points"][0] and x["points"][0][-1] == [300, 75.0]
    assert "Parameters that differ: rate." in text and "| x (last) |" in text.splitlines()[4]
    # Picked metrics in the order asked, unknown ones left out; three points: first, middle and last of the 100.
    assert [run["run_id"] for run in picked["runs"]] == ids[::-1]
    assert list(picked["metrics"]) == ["x"] and picked["metrics_total"] == 2
    hundred = b["metrics"]["x"]["points"]
    assert picked["metrics"]["x"]["points"][0] == [hundred[0], hundred[50], hundred[99]]
    assert bare["metrics"]["n"]["points"] == [[], []]
    assert twice_error and twice["error"]["code"] == "invalid-input" and "twice" in twice_text
    assert missing_error and missing["error"]["code"] == "not-found"
    assert one_error and one["error"]["code"] == "invalid-input"


def test_compare_picks_points_and_compares_params_as_json():
    from chaox._compare import compare, pick_points

    points = [[i, float(i)] for i in range(100)]
    assert pick_points(points, 100) == points and pick_points(points, 0) == []
    assert pick_points(points, 1) == [[99, 99.0]]
    # round(i * 99 / 3) half to even: 0, 33, 66, 99.
    assert pick_points(points, 4) == [points[0], points[33], points[66], points[99]]
    runs = [
        {"run_id": "a", "params": {"n": 1, "flag": True, "mode": "x"}, "metrics": {}},
        {"run_id": "b", "params": {"n": 1.0, "flag": 1, "extra": 2}, "metrics": {"m": {"last": 1}}},
    ]
    result, text = compare(runs, None, 20)
    assert result["same_params"] == {"n": 1}
    assert result["params"] == {"extra": [None, 2], "flag": [True, 1], "mode": ["x", None]}
    assert result["metrics"]["m"]["last"] == [None, 1] and result["metrics"]["m"]["points"] == [None, []]
    assert "Parameters that differ: extra, flag, mode." in text


async def test_large_run_data_goes_to_a_file(tmp_path):
    code = sim(
        """
        def setup(sim):
            pass
        def step(sim, dt):
            for i in range(10):
                cx.metric(f"metric number {i}", sim.rng.normal())
        """
    )
    async with connect(tmp_path) as client:
        run, _, _ = await call(client, "run_simulation", {"code": code, "steps": 2000, "seed": 2})
        data, text, _ = await call(
            client, "get_run_data", {"run_id": run["run_id"], "what": "metrics", "max_rows": 100000}
        )
    assert data["rows"] == 20000 and "data" not in data
    path = Path(data["path"])
    assert path.parent == Path(run["path"]) / "data" and path.read_text().count("\n") == 20001
    assert str(path) in text


async def test_run_ids_stay_inside_the_runs_directory(tmp_path):
    (tmp_path / "outside").mkdir()
    (tmp_path / "outside" / "run.json").write_text("{}")
    async with connect(tmp_path / "project") as client:
        for run_id in ("../outside", "..", "a/../../outside", "/etc", ".hidden"):
            result, _, error = await call(client, "get_run", {"run_id": run_id})
            assert error and result["error"]["code"] == "not-found", run_id


def test_inline_recordings_take_c4_files_only(tmp_path):
    secret = tmp_path / "secret.txt"
    secret.write_text("private")
    run = tmp_path / "run"
    (run / "frames").mkdir(parents=True)
    (run / "run.json").write_text("{}")
    (run / "frames" / "000000.cxf.gz").symlink_to(secret)
    linked = {"frames": {"chunks": [{"file": "frames/000000.cxf.gz"}]}}
    assert inline_recording(run, linked) is None
    assert inline_recording(run, {"metrics": {"file": "../secret.txt"}}) is None
    assert set(inline_recording(run, {})) == {"run.json"}


# --- Saved simulations ---


async def test_save_list_get_and_run_saved_simulations(tmp_path):
    async with connect(tmp_path) as client:
        saved, text, error = await call(
            client, "save_simulation", {"code": COUNTER, "name": "Counter test", "description": "Counts up."}
        )
        sid = saved["simulation_id"]
        assert not error and saved["version"] == 1 and saved["params_schema"][0]["name"] == "n"
        assert sid.startswith("counter-test-") and str(tmp_path / "simulations" / sid) in text
        edited = COUNTER.replace("rate=0.5", "rate=0.25")
        same, _, _ = await call(
            client, "save_simulation", {"code": edited, "name": "Counter test", "simulation_id": sid}
        )
        newer, _, _ = await call(
            client,
            "save_simulation",
            {"code": COUNTER, "name": "Counter", "simulation_id": sid, "new_version": True, "readme": "# Notes"},
        )
        listed, _, _ = await call(client, "list_simulations", {"query": "counter"})
        nothing, _, _ = await call(client, "list_simulations", {"query": "boids"})
        public, _, _ = await call(client, "list_simulations", {"scope": "public"})
        current, current_text, _ = await call(client, "get_simulation", {"simulation_id": sid})
        first, _, _ = await call(client, "get_simulation", {"simulation_id": sid, "version": 1})
        by_id, _, _ = await call(client, "run_simulation", {"simulation_id": sid, "version": 1, "steps": 4})
        draft, _, _ = await call(client, "run_simulation", {"simulation_id": sid, "code": edited, "steps": 4})
        missing, _, missing_error = await call(client, "get_simulation", {"simulation_id": sid, "version": 9})
        unknown, _, unknown_error = await call(client, "run_simulation", {"simulation_id": "no-such-sim"})
        broken, broken_text, broken_error = await call(client, "save_simulation", {"code": "def (", "name": "x"})
    assert same["version"] == 1 and newer["version"] == 2
    assert [s["id"] for s in listed["simulations"]] == [sid] and listed["simulations"][0]["name"] == "Counter"
    assert listed["simulations"][0]["description"] == "Counts up." and not listed["simulations"][0]["public"]
    assert nothing["simulations"] == [] and public["simulations"] == []
    assert current["version"] == 2 and current["code"] == COUNTER and current["readme"] == "# Notes"
    assert "README:\n```markdown\n# Notes\n```\n" in current_text
    assert current_text.endswith(f"```python\n{COUNTER.rstrip()}\n```")
    assert [(v["version"], v["locked"]) for v in current["versions"]] == [(1, True), (2, False)]
    assert first["code"] == edited and first["params_schema"][1] == {"name": "rate", "kind": "number", "default": 0.25}
    assert by_id["simulation_id"] == sid and by_id["params"]["rate"] == 0.25
    assert draft["simulation_id"] == sid and draft["status"] == "completed"
    assert missing_error and missing["error"]["code"] == "not-found" and "versions: 1, 2" in missing["error"]["message"]
    assert unknown_error and unknown["error"]["code"] == "not-found"
    assert broken_error and broken["error"]["code"] == "invalid-input" and "line 1" in broken_text
    assert json.loads((tmp_path / "simulations" / sid / "meta.json").read_text())["version"] == 2


async def test_list_simulations_filters_by_packages_and_data_files_of_the_shown_version(tmp_path):
    graph = "import networkx as nx\n" + COUNTER
    queue = COUNTER.replace("import numpy as np\n", "import numpy as np\nfrom simpy import Environment\n")
    async with connect(tmp_path) as client:

        async def save(code: str, name: str, **more) -> str:
            saved, _, error = await call(client, "save_simulation", {"code": code, "name": name, **more})
            assert not error, saved
            return saved["simulation_id"]

        async def ids(arguments: dict) -> list[str]:
            listed, _, error = await call(client, "list_simulations", arguments)
            assert not error, listed
            return sorted(s["id"] for s in listed["simulations"])

        a = await save(graph, "Graph")
        b = await save(queue, "Queue")
        await call(client, "put_data_file", {"simulation_id": b, "name": "arrivals.csv", "text": "t\n1\n"})
        # A locked version 1 that imports networkx and has no files, and a current version 2 that has neither: the
        # filters read version 1, the one a gallery shows.
        c = await save(graph, "Locked")
        await save(COUNTER, "Locked", simulation_id=c, new_version=True)
        await call(client, "put_data_file", {"simulation_id": c, "name": "v2.csv", "text": "x\n"})

        everything = await ids({})
        numpy = await ids({"packages": ["numpy"]})
        graphs = await ids({"packages": ["networkx", "numpy", "networkx"]})
        queues = await ids({"packages": ["simpy"], "query": "queue"})
        mesa = await ids({"packages": ["mesa"]})
        with_files = await ids({"has_data_files": True})
        without = await ids({"has_data_files": False, "packages": ["networkx"]})
        public = await ids({"scope": "public", "packages": ["numpy"]})
        listed, _, _ = await call(client, "list_simulations", {})
        unknown, _, unknown_error = await call(client, "list_simulations", {"packages": ["tensorflow"]})
    assert everything == numpy == sorted([a, b, c])
    assert graphs == sorted([a, c]) and queues == [b] and mesa == [] and public == []
    assert with_files == [b] and without == sorted([a, c])
    assert all(s["thumbnail_url"] is None for s in listed["simulations"]), "the local server has no thumbnails"
    assert unknown_error and unknown["error"]["code"] == "invalid-input"


async def test_notes_go_on_the_version_new_version_locks(tmp_path):
    async with connect(tmp_path) as client:
        saved, _, _ = await call(client, "save_simulation", {"code": COUNTER, "name": "Counter"})
        sid = saved["simulation_id"]
        alone, _, alone_error = await call(
            client, "save_simulation", {"code": COUNTER, "name": "Counter", "simulation_id": sid, "notes": "Soon."}
        )
        creating, _, creating_error = await call(
            client, "save_simulation", {"code": COUNTER, "name": "Counter", "new_version": True, "notes": "Nothing."}
        )
        too_long, _, too_long_error = await call(
            client,
            "save_simulation",
            {"code": COUNTER, "name": "Counter", "simulation_id": sid, "new_version": True, "notes": "n" * 2001},
        )
        await call(
            client,
            "save_simulation",
            {
                "code": COUNTER,
                "name": "Counter",
                "simulation_id": sid,
                "new_version": True,
                "notes": "  First cut.\r\nCounts up.\x00  ",
            },
        )
        await call(
            client, "save_simulation", {"code": COUNTER, "name": "Counter", "simulation_id": sid, "new_version": True}
        )
        got, text, _ = await call(client, "get_simulation", {"simulation_id": sid})
    assert alone_error and alone["error"]["code"] == "invalid-input" and "new_version" in alone["error"]["message"]
    assert creating_error and creating["error"]["code"] == "invalid-input"
    assert too_long_error and too_long["error"]["code"] == "invalid-input"
    assert [(v["version"], v["notes"]) for v in got["versions"]] == [
        (1, "First cut.\nCounts up."),
        (2, None),
        (3, None),
    ]
    assert "Version notes (newest first):\n  v1: First cut.\n    Counts up.\n" in text


def test_notes_are_stored_as_plain_text():
    assert normalize_notes(None) is None and normalize_notes(" \r\n\t") is None
    assert normalize_notes("Tab\there\x00, bell\x07, DEL\x7f.") == "Tab\there, bell, DEL."
    assert normalize_notes("n" * 2000) == "n" * 2000
    with pytest.raises(ValueError, match="at most 2000"):
        normalize_notes("n" * 2001)


async def test_invalid_input_is_a_tool_error(tmp_path):
    async with connect(tmp_path) as client:
        neither, text, error = await call(client, "run_simulation", {"steps": 5})
        extra, _, extra_error = await call(client, "get_run", {"run_id": "x", "verbose": True})
        wrong, _, wrong_error = await call(client, "run_simulation", {"code": COUNTER, "wait_seconds": 500})
    assert error and neither["error"]["code"] == "invalid-input" and "code" in text
    assert extra_error and extra["error"]["code"] == "invalid-input"
    assert wrong_error and wrong["error"]["detail"][0]["path"] == "wait_seconds"


async def test_pathological_code_doesnt_break_the_server(tmp_path):
    deep = "x = a" + ".b" * 100000
    async with connect(tmp_path) as client:
        saved, _, save_error = await call(client, "save_simulation", {"code": deep, "name": "deep"})
        checked, _, check_error = await call(client, "check_simulation", {"code": deep})
        guide, _, _ = await call(client, "get_guide", {"topic": "sim"})
    assert save_error and saved["error"]["code"] == "invalid-input"
    assert not check_error and not checked["ok"]
    assert guide["topic"] == "sim"


def test_an_unwritable_project_directory_is_reported(tmp_path):
    blocker = tmp_path / "file"
    blocker.write_text("not a directory")
    tools = LocalTools(Project(blocker / ".chaox"))
    import anyio

    result, text, error = anyio.run(tools.call, "run_simulation", {"code": COUNTER, "steps": 1})
    assert error and result["error"]["code"] == "unavailable" and "--dir" in text


# --- The command ---


def test_chaox_mcp_over_stdio_and_runs_stop_with_it(tmp_path):
    pid_file = tmp_path / "sim.pid"
    code = sim(
        f"""
        import os, time
        def setup(sim):
            open({str(pid_file)!r}, "w").write(str(os.getpid()))
        def step(sim, dt):
            time.sleep(1)
        """
    )
    params = StdioServerParameters(
        command=sys.executable, args=["-m", "chaox", "mcp", "--dir", str(tmp_path / "p")], cwd=str(tmp_path)
    )

    async def session():
        async with Client(params, mode="legacy", extensions=[APPS]) as client:
            tools = await client.list_tools()
            assert len(tools.tools) == len(contract()["tools"])
            guide, _, _ = await call(client, "get_guide", {"topic": "settings"})
            assert guide["text"].startswith("## Settings")
            run, _, _ = await call(client, "run_simulation", {"code": code, "kind": "batch", "wait_seconds": 0})
            assert run["status"] == "running"
            deadline = time.monotonic() + 20
            while not pid_file.exists() and time.monotonic() < deadline:
                time.sleep(0.1)

    import anyio

    anyio.run(session)
    # The server exited with the client, and killed the run it had going.
    assert wait_dead(int(pid_file.read_text()), 15)


def test_chaox_mcp_needs_the_extra(monkeypatch, capsys):
    from chaox.cli import main

    for name in list(sys.modules):
        if name == "mcp" or name.startswith("mcp.") or name == "chaox.mcp.server":
            monkeypatch.delitem(sys.modules, name)
    monkeypatch.setitem(sys.modules, "mcp", None)
    assert main(["mcp"]) == 2
    assert "pip install 'chaox[mcp]'" in capsys.readouterr().err


def test_import_chaox_needs_no_mcp():
    out = subprocess.run(
        [
            sys.executable,
            "-c",
            "import sys, chaox, chaox.mcp; print(sorted(m for m in sys.modules if m.startswith('mcp')))",
        ],
        capture_output=True,
        text=True,
        check=True,
    )
    assert out.stdout.strip() == "[]"


# --- Review fixes: stopping, links, hostile run directories, caps, other servers, cleanup ---


def _start_server(root: Path, temp: Path) -> subprocess.Popen:
    """chaox mcp over stdio, driven by hand (initialize, then one run_simulation call), with its own TMPDIR."""
    temp.mkdir(parents=True, exist_ok=True)
    return subprocess.Popen(
        [sys.executable, "-m", "chaox", "mcp", "--dir", str(root)],
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.DEVNULL,
        cwd=root.parent,
        env={**os.environ, "TMPDIR": str(temp)},
    )


def _rpc(server: subprocess.Popen, message: dict) -> None:
    server.stdin.write((json.dumps({"jsonrpc": "2.0", **message}) + "\n").encode())
    server.stdin.flush()


def _sleeper(pid_file: Path) -> str:
    return sim(
        f"""
        import os, subprocess, time
        def setup(sim):
            child = subprocess.Popen(["sleep", "300"])
            open({str(pid_file)!r}, "w").write(f"{{os.getpid()}} {{child.pid}}")
        def step(sim, dt):
            time.sleep(1)
        """
    )


def _start_a_run(server: subprocess.Popen, code: str, pid_file: Path) -> list[int]:
    _rpc(
        server,
        {
            "id": 1,
            "method": "initialize",
            "params": {
                "protocolVersion": "2025-06-18",
                "capabilities": {},
                "clientInfo": {"name": "t", "version": "1"},
            },
        },
    )
    server.stdout.readline()
    _rpc(server, {"method": "notifications/initialized"})
    arguments = {"code": code, "kind": "batch", "wait_seconds": 0}
    _rpc(server, {"id": 2, "method": "tools/call", "params": {"name": "run_simulation", "arguments": arguments}})
    server.stdout.readline()
    deadline = time.monotonic() + 30
    while not pid_file.exists() and time.monotonic() < deadline:
        time.sleep(0.1)
    return [int(pid) for pid in pid_file.read_text().split()]


@pytest.mark.skipif(os.name != "posix", reason="signals and process groups")
@pytest.mark.parametrize("signal_name", ["SIGTERM", "SIGHUP", "SIGKILL"])
def test_a_stopped_or_killed_server_takes_its_runs_with_it(tmp_path, signal_name):
    import signal

    pid_file = tmp_path / "pids"
    temp = tmp_path / "tmp"
    server = _start_server(tmp_path / "p", temp)
    try:
        pids = _start_a_run(server, _sleeper(pid_file), pid_file)
        assert all(alive(pid) for pid in pids)
        assert [p.name[:10] for p in temp.iterdir()] == ["chaox-mcp-"]  # the job's request, with the code
        # SIGTERM and SIGHUP: the server kills its runs. SIGKILL: each run's lifeline does.
        server.send_signal(getattr(signal, signal_name))
        server.wait(10)
        assert all(wait_dead(pid, 15) for pid in pids), "a run (or what it started) outlived the server"
        assert list(temp.iterdir()) == [], "the job's temporary directory (its code) was left behind"
    finally:
        server.kill()


def _link(path: Path, target: Path) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.symlink_to(target)


async def test_saved_simulations_are_never_read_through_links(tmp_path):
    secret = tmp_path / "secret.txt"
    secret.write_text("private")
    root = tmp_path / "p"
    async with connect(root) as client:
        saved, _, _ = await call(client, "save_simulation", {"code": COUNTER, "name": "Linked"})
        sid = saved["simulation_id"]
        sim_dir = root / "simulations" / sid
        (sim_dir / "README.md").unlink(missing_ok=True)
        _link(sim_dir / "README.md", secret)
        got, text, error = await call(client, "get_simulation", {"simulation_id": sid})
        assert not error and got["readme"] is None and "private" not in json.dumps(got) + text
        (sim_dir / "versions" / "1" / "sim.py").unlink()
        _link(sim_dir / "versions" / "1" / "sim.py", secret)
        linked_code, _, code_error = await call(client, "get_simulation", {"simulation_id": sid})
        assert code_error and linked_code["error"]["code"] == "not-found"
        ran, _, run_error = await call(client, "run_simulation", {"simulation_id": sid})
        assert run_error and ran["error"]["code"] == "not-found"
        # A simulation directory that is a link: neither listed nor read nor written.
        elsewhere = tmp_path / "elsewhere"
        elsewhere.mkdir()
        (elsewhere / "meta.json").write_text(json.dumps({"id": "evil", "name": "Evil", "version": 1, "versions": []}))
        _link(root / "simulations" / "evil", elsewhere)
        listed, _, _ = await call(client, "list_simulations", {})
        evil, _, evil_error = await call(client, "get_simulation", {"simulation_id": "evil"})
        overwrite, _, overwrite_error = await call(
            client, "save_simulation", {"code": COUNTER, "name": "x", "simulation_id": "evil"}
        )
    assert [s["id"] for s in listed["simulations"]] == [sid]
    assert evil_error and evil["error"]["code"] == "not-found"
    assert overwrite_error and overwrite["error"]["code"] == "not-found"
    assert sorted(p.name for p in elsewhere.iterdir()) == ["meta.json"]


async def test_project_roots_that_are_links_are_refused(tmp_path):
    elsewhere = tmp_path / "elsewhere"
    elsewhere.mkdir()
    root = tmp_path / "p"
    _link(root / "runs", elsewhere)
    _link(root / "simulations", elsewhere)
    async with connect(root) as client:
        run, run_text, run_error = await call(client, "run_simulation", {"code": COUNTER, "steps": 2})
        listed, _, list_error = await call(client, "list_simulations", {})
        saved, _, save_error = await call(client, "save_simulation", {"code": COUNTER, "name": "x"})
    assert run_error and run["error"]["code"] == "unavailable" and "symbolic link" in run_text
    assert list_error and listed["error"]["code"] == "unavailable"
    assert save_error and saved["error"]["code"] == "unavailable"
    assert list(elsewhere.iterdir()) == []


def _hostile_run(root: Path, name: str, run: dict, files: dict[str, bytes] | None = None) -> str:
    path = root / "runs" / name
    path.mkdir(parents=True)
    (path / "run.json").write_text(json.dumps(run))
    for file, data in (files or {}).items():
        (path / file).parent.mkdir(parents=True, exist_ok=True)
        (path / file).write_bytes(data)
    return name


NESTED_300: dict = {}
for _ in range(300):
    NESTED_300 = {"x": NESTED_300}

BASE_RUN = {
    "format": "chaox-run/1",
    "status": "completed",
    "steps": 3,
    "steps_completed": 3,
    "t": 3.0,
    "seed": 1,
    "params": {},
    "channels": {"order": [], "items": {}},
}


async def test_hostile_run_directories_give_results_or_tool_errors(tmp_path):
    root = tmp_path / "p"
    deep = "[" * 5000 + "]" * 5000
    cases = {
        "chunks-not-a-list": ({**BASE_RUN, "frames": {"chunks": 5}, "metrics": {"file": 7}, "logs": []}, {}),
        "bad-csv": (BASE_RUN, {"metrics.csv": b'step,t,name,value\n1,1.0,\x00x,1\n2,"unterminated\n' + b"x" * 200000}),
        "long-log-line": (
            BASE_RUN,
            {"logs.jsonl": b'{"message": "' + b"x" * 2_000_000 + b'"}\n{"level": "info", "message": "ok"}\n'},
        ),
        "deep-summary": (BASE_RUN, {}),
        "huge-summary": ({**BASE_RUN, "summary": {f"k{i}": "v" * 1000 for i in range(100)}}, {}),
        # Deeper than the MCP SDK's serializer goes (about 255 levels), but well within what JSON parses.
        "nested-300": ({**BASE_RUN, "summary": {"s": NESTED_300}, "params": {"p": NESTED_300}}, {}),
        "wrong-types": (
            {
                **BASE_RUN,
                "steps": "many",
                "t": "late",
                "seed": [1],
                "params": [1, 2],
                "summary": "big",
                "error": {"message": 5},
                "channels": {"items": {"a": {"kind": 3}}, "order": "a"},
            },
            {},
        ),
    }
    for name, (run, files) in cases.items():
        _hostile_run(root, name, run, files)
    (root / "runs" / "deep-summary" / "run.json").write_text(
        json.dumps(BASE_RUN)[:-1] + f', "summary": {{"x": {deep}}}}}'
    )
    async with connect(root) as client:
        for name in cases:
            for tool_name, arguments in (
                ("get_run", {"run_id": name}),
                ("get_run_data", {"run_id": name, "what": "metrics"}),
                ("get_run_data", {"run_id": name, "what": "logs", "format": "json"}),
            ):
                result = await client.call_tool(tool_name, arguments)  # a JSON-RPC error would raise here
                assert result.structured_content is not None, (name, tool_name)
                if result.is_error:
                    assert result.structured_content["error"]["code"] == "unavailable", (name, tool_name)
        huge, huge_text, _ = await call(client, "get_run", {"run_id": "huge-summary"})
        nested, _, nested_error = await call(client, "get_run", {"run_id": "nested-300"})
        logs, _, _ = await call(client, "get_run_data", {"run_id": "long-log-line", "what": "logs", "format": "json"})
        rows, _, _ = await call(client, "get_run_data", {"run_id": "bad-csv", "what": "metrics", "format": "json"})
    assert 0 < len(huge["summary"]) < 100 and len(json.dumps(huge["summary"])) <= 16 * 1024
    assert not nested_error and "nested too deeply" in json.dumps(nested["summary"])
    assert "nested too deeply" in json.dumps(nested["params"])
    assert "of 100 entries" in huge_text and len(huge_text) < 30000
    assert logs["data"] == [{"step": None, "t": None, "level": "info", "message": "ok"}]
    assert rows["rows"] == 1 and rows["data"][0]["step"] == 1


async def test_a_run_another_server_owns_is_running_not_lost(tmp_path):
    code = sim(
        """
        import time
        def setup(sim):
            pass
        def step(sim, dt):
            time.sleep(0.1)
            cx.metric("s", sim.step)
        """
    )
    root = tmp_path / "p"
    async with connect(root) as first, connect(root) as second:
        run, _, _ = await call(first, "run_simulation", {"code": code, "steps": 30, "wait_seconds": 0})
        elsewhere, text, _ = await call(second, "get_run", {"run_id": run["run_id"]})
        assert elsewhere["status"] == "running" and "Another chaox mcp server" in text
        done, _, _ = await call(second, "get_run", {"run_id": run["run_id"], "wait_seconds": 25})
    assert done["status"] == "completed" and done["metrics"]["s"]["last"] == 29.0


async def test_metric_summaries_are_computed_once_when_a_run_ends(tmp_path):
    async with connect(tmp_path) as client:
        run, _, _ = await call(client, "run_simulation", {"code": COUNTER, "seed": 1})
        record = json.loads((Path(run["path"]) / "mcp.json").read_text())
        assert record["cache"]["metrics"] == run["metrics"] and record["owner_pid"] == os.getpid()
        # A stale cache (the files changed) isn't used.
        record["cache"]["metrics"] = {"x": {"last": -1, "min": -1, "max": -1, "mean": -1, "points": []}}
        (Path(run["path"]) / "mcp.json").write_text(json.dumps(record))
        cached, _, _ = await call(client, "get_run", {"run_id": run["run_id"]})
        (Path(run["path"]) / "metrics.csv").write_text("step,t,name,value\n1,0.5,y,2\n")
        incomplete, _, _ = await call(client, "get_run", {"run_id": run["run_id"]})
        # The new file conflicts with the previous manifest until that is replaced too.
        manifest = Path(run["path"]) / "run.json"
        metadata = json.loads(manifest.read_text())
        metadata["metrics"].update(rows=1, names=["y"])
        manifest.write_text(json.dumps(metadata))
        recomputed, _, _ = await call(client, "get_run", {"run_id": run["run_id"]})
    assert incomplete["metrics"] == {}
    assert cached["metrics"]["x"]["last"] == -1
    assert set(recomputed["metrics"]) == {"y"}


async def test_a_cancelled_check_stops_and_nothing_is_left_behind(tmp_path, monkeypatch):
    import tempfile

    import anyio

    temp = tmp_path / "tmp"
    temp.mkdir()
    monkeypatch.setattr(tempfile, "tempdir", str(temp))
    pid_file = tmp_path / "pids"
    hang = sim(
        f"""
        import os, subprocess, time
        def setup(sim):
            child = subprocess.Popen(["sleep", "300"])
            open({str(pid_file)!r}, "w").write(f"{{os.getpid()}} {{child.pid}}")
            time.sleep(300)
        def step(sim, dt):
            pass
        """
    )
    tools = LocalTools(Project(tmp_path / "p"), Settings(check_seconds=120))
    with anyio.move_on_after(5):
        await tools.call("check_simulation", {"code": hang})
    pids = [int(pid) for pid in pid_file.read_text().split()]
    assert all(wait_dead(pid) for pid in pids)
    run, _, _ = await tools.call("run_simulation", {"code": COUNTER, "steps": 5})
    checked, _, _ = await tools.call("check_simulation", {"code": COUNTER})
    assert run["status"] == "completed" and checked["ok"]
    deadline = time.monotonic() + 5
    while list(temp.iterdir()) and time.monotonic() < deadline:
        time.sleep(0.05)
    assert list(temp.iterdir()) == []


def test_summaries_keep_the_entries_that_fit_after_one_that_doesnt():
    from chaox._results import cap_entries

    kept, cut = cap_entries({"a": 1, "big": "x" * 20000, "c": [1, 2], "d": "ok"})
    assert kept == {"a": 1, "c": [1, 2], "d": "ok"} and cut
    assert cap_entries({"a": 1, "b": 2}) == ({"a": 1, "b": 2}, False)


async def test_runs_chaox_run_made_keep_their_summaries_after_the_first_get_run(tmp_path):
    run_dir = tmp_path / "runs" / "20261105-120000-counter"
    cx.run(COUNTER, seed=1, steps=20).write(run_dir)
    assert not (run_dir / "mcp.json").exists()
    async with connect(tmp_path) as client:
        first, _, _ = await call(client, "get_run", {"run_id": run_dir.name})
        record = json.loads((run_dir / "mcp.json").read_text())
        assert record["cache"]["metrics"] == first["metrics"] and first["metrics"]["x"]["last"] == 5.0
        # The next get_run reads the kept summaries (the files haven't changed), not metrics.csv again.
        record["cache"]["metrics"]["x"]["last"] = -1.0
        (run_dir / "mcp.json").write_text(json.dumps(record))
        second, _, _ = await call(client, "get_run", {"run_id": run_dir.name})
    assert second["metrics"]["x"]["last"] == -1.0 and second["kind"] == "quick"


async def test_saving_through_a_link_says_it_is_refused(tmp_path):
    secret = tmp_path / "secret.txt"
    secret.write_text("private")
    async with connect(tmp_path / "p") as client:
        saved, _, _ = await call(client, "save_simulation", {"code": COUNTER, "name": "Linked"})
        readme = tmp_path / "p" / "simulations" / saved["simulation_id"] / "README.md"
        readme.unlink(missing_ok=True)
        readme.symlink_to(secret)
        result, text, error = await call(
            client,
            "save_simulation",
            {"code": COUNTER, "name": "Linked", "simulation_id": saved["simulation_id"], "readme": "# overwritten?"},
        )
    assert error and result["error"]["code"] == "unavailable"
    assert text.startswith("Error (unavailable): Refused: ") and "is a symbolic link" in text and "--dir" not in text
    assert secret.read_text() == "private"


async def test_inspect_metric_reads_exact_windows_and_rejects_truncated_or_missing_data(tmp_path):
    async with connect(tmp_path) as client:
        run, _, _ = await call(client, "run_simulation", {"code": COUNTER, "seed": 1})
        query = {"run_id": run["run_id"], "metric": "x"}
        args = dict(query, from_step=11, to_step=192, threshold=30, max_points=3)
        result, text, error = await call(client, "inspect_metric", args)
        assert not error and json.loads(text) == result
        assert result["rows"] == 182 and result["missing"] == 0 and result["truncated"]
        assert [p["step"] for p in result["points"]] == [11, 12, 13]
        assert result["min"] == result["points"][0]
        assert result["max"] == {"step": 192, "t": 96, "value": 48, "url": None}
        assert result["first_match"] == {"step": 120, "t": 60, "value": 30, "url": None}
        at, _, _ = await call(
            client, "inspect_metric", dict(query, from_step=31, to_step=31, threshold=7, relation="at_most")
        )
        assert at["rows"] == 1 and at["points"][0]["value"] == 7.75 and at["first_match"] is None
        for fields in ({"to_step": 301}, {"to_step": 3, "from_step": 4}, {"relation": "at_least"}):
            bad, _, error = await call(client, "inspect_metric", {**query, **fields})
            assert error and bad["error"]["code"] == "invalid-input"
        metrics = Path(run["path"]) / "metrics.csv"
        rows = metrics.read_bytes()
        for corrupt in (rows[:-2], rows[:-2] + b"\r" + rows[-2:], b"step,t,name,value\n1,0.5,x,12\n"):
            metrics.write_bytes(corrupt)
            broken, _, error = await call(client, "inspect_metric", query)
            assert error and broken["error"]["code"] == "unavailable"
        metrics.unlink()
        missing, _, error = await call(client, "inspect_metric", query)
        assert error and missing["error"]["code"] == "not-found"


async def test_inspect_metric_marks_partial_and_null_observations(tmp_path):
    code = sim(
        """
        def setup(sim):
            cx.metric("wait", None, unit="min")
        def step(sim, dt):
            if sim.step == 4:
                raise RuntimeError("incomplete")
            cx.metric("wait", 5.0)
        """
    )
    async with connect(tmp_path) as client:
        run, _, _ = await call(client, "run_simulation", {"code": code, "steps": 5})
        result, _, error = await call(
            client,
            "inspect_metric",
            {"run_id": run["run_id"], "metric": "wait", "relation": "at_most", "threshold": 5, "max_points": 0},
        )
        assert not error and result["status"] == "failed" and result["unit"] == "min"
        assert result["missing"] == 1 and result["truncated"] and not result["points"]
        assert result["min"]["step"] == result["max"]["step"] == result["first_match"]["step"] == 1
