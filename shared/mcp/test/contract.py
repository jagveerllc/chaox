"""Contract tests for a Chaox MCP server (C12): its tools are tools.json's, and its results match them.

    # Local (stdio): the command that starts the server; it runs in a fresh temporary directory, so use
    # absolute paths in it.
    uv run --project shared/mcp python shared/mcp/test/contract.py -- uv run --project "$PWD/runtime" chaox mcp

    # Hosted (Streamable HTTP): the /mcp URL and an API key with every scope (test/e2e/credentials.sh makes one). The
    # simulations it saves, "Contract test", stay: an API key can't delete them.
    CHAOX_MCP_URL=http://localhost:8080/mcp CHAOX_MCP_TOKEN=chx_... \\
      uv run --project shared/mcp python shared/mcp/test/contract.py

Options: -k WORD runs the scenarios whose names contain WORD; --mode auto negotiates the 2026-07-28 protocol
where the server has it (default: the initialize handshake, as most clients use today); -v prints each result.
The client advertises MCP Apps, as hosts that show the inline player do. Exits 1 if any scenario fails.
"""

from __future__ import annotations

import argparse
import base64
import hashlib
import json
import os
import sys
import tempfile
import time
import traceback
from collections.abc import Awaitable, Callable
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

import anyio
from jsonschema import Draft7Validator, Draft202012Validator
from mcp import Client, StdioServerParameters
from mcp.client.extension import advertise

CONTRACT = json.loads((Path(__file__).resolve().parents[1] / "tools.json").read_text(encoding="utf-8"))
TOOLS = {tool["name"]: tool for tool in CONTRACT["tools"]}
APPS = advertise("io.modelcontextprotocol/ui", {"mimeTypes": ["text/html;profile=mcp-app"]})
SYNTAX_ERROR = "import chaox as cx\nx = (1 +\n"
RUN_WAIT_SECONDS = 180
# A sweep's runs: level ends at n × 10 + seed, so each point's stats over seeds 1 and 2 are known.
SWEEP_CODE = """import chaox as cx

params = cx.params(n=cx.integer(1, min=1, max=10), rate=cx.number(0.5, min=0, max=1))
cx.settings(steps=5)


def setup(sim):
    sim.level = 0.0


def step(sim, dt):
    sim.level = sim.params.n * 10 + sim.seed
    cx.metric("level", sim.level)


def summary(sim):
    return {"n": sim.params.n}
"""

# Half a second a step: its runs go on long enough to be cancelled.
SLOW_SWEEP_CODE = SWEEP_CODE.replace(
    "def step(sim, dt):\n", "def step(sim, dt):\n    import time\n\n    time.sleep(0.5)\n"
)


# Data files (C16): reads table.csv in setup(), so it saves and checks without the file; DATA_CODE_TOP reads it
# when the file loads, which a server's save check passes only with the simulation's files.
DATA_CODE = """import numpy as np

import chaox as cx

cx.settings(steps=3)


def setup(sim):
    sim.table = np.loadtxt(cx.data("table.csv"), delimiter=",", skiprows=1, ndmin=2)
    sim.total = 0.0


def step(sim, dt):
    sim.total += float(sim.table[:, 1].sum())
    cx.metric("total", sim.total)


def summary(sim):
    return {"rows": len(sim.table), "total": sim.total, "files": cx.data_files()}
"""
DATA_CODE_TOP = DATA_CODE.replace("cx.settings(steps=3)\n", 'cx.settings(steps=3)\nTABLE = cx.data("table.csv")\n')
TABLE = "x,y\n1,2\n3,4\n"
LINES = "".join(f"line {i}\n" for i in range(1, 31))
BLOB = bytes([0, 1, 2, 255, 254, 0])


# How often a call is asked again when the server says to wait (a server allows 30 runs and checks a minute by
# default, and the scenarios make more), and the longest wait it may ask for.
RETRIES = 2
MAX_RETRY_SECONDS = 65


class Failed(AssertionError):
    pass


def retry_after(structured: Any) -> float | None:
    """The seconds an unavailable tool error says to wait before trying again (at most MAX_RETRY_SECONDS), or None."""
    error = structured.get("error") if isinstance(structured, dict) else None
    detail = error.get("detail") if isinstance(error, dict) and error.get("code") == "unavailable" else None
    seconds = detail.get("retry_after_seconds") if isinstance(detail, dict) else None
    if isinstance(seconds, int | float) and not isinstance(seconds, bool) and 0 < seconds <= MAX_RETRY_SECONDS:
        return float(seconds)
    return None


def check(condition: Any, message: str) -> None:
    if not condition:
        raise Failed(message)


@dataclass
class Context:
    client: Client
    verbose: bool
    state: dict[str, Any] = field(default_factory=dict)
    # The last result's text content.
    text: str = ""

    async def call(self, name: str, arguments: dict[str, Any], *, error: str | None = None) -> dict[str, Any]:
        """Calls a tool and checks the result against the contract: structuredContent matches outputSchema in
        both dialects and there is a text summary. With ``error``, the call must fail with that code. A server that
        says to try again later (unavailable, with detail.retry_after_seconds: its budget of runs and checks a minute
        is spent, or it is busy) is waited for and asked again, as an agent would, up to RETRIES times."""
        for attempt in range(RETRIES + 1):
            result = await self.client.call_tool(name, arguments)
            structured = result.structured_content
            if self.verbose:
                print(f"    {name} {json.dumps(arguments)[:120]} -> {json.dumps(structured)[:300]}")
            wait = retry_after(structured) if result.is_error and error != "unavailable" else None
            if wait is None or attempt == RETRIES:
                break
            print(f"    {name}: the server says to try again in {wait:g} s; waiting", flush=True)
            await anyio.sleep(wait)
        texts = [c for c in result.content if getattr(c, "type", None) == "text" and c.text]
        check(texts, f"{name}: the result has no text content")
        self.text = "\n".join(c.text for c in texts)
        check(isinstance(structured, dict), f"{name}: the result has no structuredContent")
        schema = TOOLS[name]["outputSchema"]
        for dialect in (Draft202012Validator, Draft7Validator):
            problems = [
                f"{'/'.join(map(str, e.path)) or '(root)'}: {e.message}"
                for e in dialect(schema).iter_errors(structured)
            ]
            check(
                not problems,
                f"{name}: structuredContent doesn't match outputSchema ({dialect.__name__}): {problems[:3]}",
            )
        if error is None:
            check(not result.is_error, f"{name}: unexpected tool error {structured}")
            check(
                "error" not in structured
                or not isinstance(structured["error"], dict)
                or "code" not in structured["error"],
                f"{name}: a successful result shaped like an error",
            )
        else:
            check(result.is_error, f"{name}: expected a {error} tool error, got a result")
            check(structured.get("error", {}).get("code") == error, f"{name}: expected code {error}, got {structured}")
        return structured


def scenario(function: Callable[[Context], Awaitable[None]]) -> Callable[[Context], Awaitable[None]]:
    SCENARIOS.append(function)
    return function


SCENARIOS: list[Callable[[Context], Awaitable[None]]] = []


def dump(model: Any) -> Any:
    return model.model_dump(by_alias=True, exclude_unset=True, mode="json")


@scenario
async def tools_list_is_tools_json(ctx: Context) -> None:
    tools, cursor = [], None
    while True:
        page = await ctx.client.list_tools(cursor=cursor) if cursor else await ctx.client.list_tools()
        tools += [dump(tool) for tool in page.tools]
        cursor = page.next_cursor
        if not cursor:
            break
    names = [t["name"] for t in tools]
    check(sorted(names) == sorted(TOOLS), f"the tools are {sorted(names)}, not {sorted(TOOLS)}")
    for tool in tools:
        expected = TOOLS[tool["name"]]
        if tool != expected:
            keys = sorted(k for k in set(tool) | set(expected) if tool.get(k) != expected.get(k))
            raise Failed(f"{tool['name']} differs from tools.json in {keys}")


@scenario
async def instructions(ctx: Context) -> None:
    check(ctx.client.instructions == CONTRACT["instructions"], f"instructions differ: {ctx.client.instructions!r}")


@scenario
async def resources(ctx: Context) -> None:
    listed = {r.uri for r in (await ctx.client.list_resources()).resources}
    missing = [r["uri"] for r in CONTRACT["resources"] if r["uri"] not in listed]
    check(not missing, f"resources/list lacks {missing}")
    player = (await ctx.client.read_resource("ui://chaox/player")).contents[0]
    check(player.mime_type == "text/html;profile=mcp-app", f"the player is {player.mime_type}")
    html = getattr(player, "text", None) or ""
    check(html.lstrip().lower().startswith("<!doctype html"), "the player resource isn't an HTML document")
    guide = (await ctx.client.read_resource("chaox://guide/channels")).contents[0]
    check(getattr(guide, "text", "").startswith("## Channels"), "chaox://guide/channels isn't the Channels section")


@scenario
async def guide_topics(ctx: Context) -> None:
    overview = await ctx.call("get_guide", {})
    check(overview["topic"] == "overview" and overview["text"].startswith("# "), "get_guide() isn't the whole guide")
    for topic, heading in CONTRACT["guide"]["topics"].items():
        section = await ctx.call("get_guide", {"topic": topic})
        check(section["topic"] == topic and section["text"].startswith(f"## {heading}"), f"topic {topic}: wrong text")
        check(
            section["text"] in overview["text"] or section["text"].rstrip() in overview["text"],
            f"{topic}: not from the guide",
        )


@scenario
async def examples_search(ctx: Context) -> None:
    found = await ctx.call("search_examples", {"query": "boids flocking", "limit": 3})
    ids = [e["id"] for e in found["examples"]]
    check("boids" in ids and len(ids) <= 3, f"searching for boids found {ids}")
    boids = next(e for e in found["examples"] if e["id"] == "boids")
    check("def step(" in boids["code"] and "numpy" in boids["packages"], "the boids example has no code or packages")
    # The text content carries the payload too, for clients that pass only the text to the model (MCP's SHOULD).
    check(boids["code"].rstrip() in ctx.text, "search_examples' text content lacks the example's code")
    ctx.state["boids"] = boids["code"]
    listed = await ctx.call("search_examples", {"limit": 20})
    check(len(listed["examples"]) >= 10, f"only {len(listed['examples'])} examples listed")


@scenario
async def an_example_with_its_data_file(ctx: Context) -> None:
    found = await ctx.call("search_examples", {"query": "migration cities"})
    example = next((e for e in found["examples"] if e["id"] == "migration"), None)
    check(example is not None, "search_examples doesn't find the migration example")
    files = {f["name"]: f for f in example["data_files"]}
    check(list(files) == ["cities.csv"], f"migration's data files are {list(files)}")
    cities = files["cities.csv"]
    check(cities.get("text", "").startswith("city,") and cities["size"] == len(cities["text"].encode()), f"{cities}")
    check(cities["text"].strip() in ctx.text, "search_examples' text content lacks the example's data file")
    check("put_data_file" in ctx.text, "search_examples' text content doesn't say to put the data file")
    boids = next(e for e in (await ctx.call("search_examples", {"query": "boids"}))["examples"] if e["id"] == "boids")
    check(boids["data_files"] == [], f"boids has data files {boids['data_files']}")
    # Its code alone runs without the file, and the error says what to do (save it, put the file, run it by id).
    alone = await finished(ctx, await ctx.call("run_simulation", {"code": example["code"], "steps": 5, "seed": 1}))
    error = alone.get("error") or {}
    check(alone["status"] == "failed" and error.get("data_file") == "cities.csv", f"the code alone ended {alone}")
    check(
        all(word in error.get("message", "") for word in ("save_simulation", "put_data_file", "simulation_id")),
        f"the missing file's error doesn't say what to do: {error.get('message')!r}",
    )
    # What an agent does with it: save it, put its file, run it.
    name = f"Contract test example {time.strftime('%Y%m%d-%H%M%S')}"
    sid = (await ctx.call("save_simulation", {"code": example["code"], "name": name}))["simulation_id"]
    await ctx.call("put_data_file", {"simulation_id": sid, "name": "cities.csv", "text": cities["text"]})
    run = await finished(ctx, await ctx.call("run_simulation", {"simulation_id": sid, "steps": 5, "seed": 1}))
    check(run["status"] == "completed", f"the migration example ended {run['status']}: {run.get('error')}")


@scenario
async def check_with_a_syntax_error(ctx: Context) -> None:
    result = await ctx.call("check_simulation", {"code": SYNTAX_ERROR})
    check(result["ok"] is False, "a syntax error checked ok")
    lines = [p.get("line") for p in result["problems"] if p["severity"] == "error"]
    check(2 in lines, f"the syntax error isn't reported on line 2: {result['problems']}")


@scenario
async def check_an_example(ctx: Context) -> None:
    code = await boids(ctx)
    result = await ctx.call("check_simulation", {"code": code, "params": {"n": 50}})
    check(result["ok"] is True, f"the boids example doesn't check: {result['problems']}")
    check("flock" in result["channels"]["order"], "the check didn't see the flock channel")


async def boids(ctx: Context) -> str:
    if "boids" not in ctx.state:
        found = await ctx.call("search_examples", {"query": "boids"})
        ctx.state["boids"] = next(e["code"] for e in found["examples"] if e["id"] == "boids")
    return ctx.state["boids"]


async def finished(ctx: Context, run: dict[str, Any]) -> dict[str, Any]:
    deadline = time.monotonic() + RUN_WAIT_SECONDS
    while run["status"] in ("queued", "running"):
        check(time.monotonic() < deadline, f"run {run['run_id']} didn't finish in {RUN_WAIT_SECONDS} s")
        run = await ctx.call("get_run", {"run_id": run["run_id"], "wait_seconds": 25})
    return run


@scenario
async def quick_run_of_an_example(ctx: Context) -> None:
    code = await boids(ctx)
    started = await ctx.call("run_simulation", {"code": code, "steps": 150, "seed": 1, "params": {"n": 60}})
    run = await finished(ctx, started)
    check(run["status"] == "completed", f"the run ended {run['status']}: {run.get('error')}")
    check((run["steps"], run["steps_completed"], run["seed"]) == (150, 150, 1), "steps or seed aren't the ones asked")
    check(run["params"].get("n") == 60, f"params are {run['params']}")
    check(set(run["metrics"]) >= {"polarisation", "mean speed"}, f"metrics are {sorted(run['metrics'])}")
    for name, metric in run["metrics"].items():
        check(1 < len(metric["points"]) <= 100, f"{name} has {len(metric['points'])} points")
    check(run["recording"] is not None, "a finished run has no recording")
    files = run["recording"].get("files") or run["recording"].get("inline") or {}
    check("run.json" in files, f"the recording has no run.json: {sorted(files)}")
    ctx.state["run"] = run


@scenario
async def get_run(ctx: Context) -> None:
    run = ctx.state.get("run")
    check(run, "needs quick_run_of_an_example")
    again = await ctx.call("get_run", {"run_id": run["run_id"]})
    check(again["run_id"] == run["run_id"] and again["status"] == "completed", "get_run doesn't return the run")
    check(again["summary"] == run["summary"], "get_run's summary differs from run_simulation's")


@scenario
async def get_run_data_as_csv(ctx: Context) -> None:
    run = ctx.state.get("run")
    check(run, "needs quick_run_of_an_example")
    data = await ctx.call("get_run_data", {"run_id": run["run_id"], "what": "metrics", "names": ["mean speed"]})
    check(data["format"] == "csv" and "data" in data, f"no inline CSV: {sorted(data)}")
    check(data["data"].strip() in ctx.text, "get_run_data's text content lacks the CSV")
    lines = data["data"].strip().splitlines()
    check(lines[0] == "step,t,name,value", f"the header is {lines[0]!r}")
    # One row per recorded step: 150, plus step 0 when setup() emits the metric (the example's does).
    check(data["rows"] == len(lines) - 1 and 150 <= data["rows"] <= 151, f"{data['rows']} rows, {len(lines) - 1} lines")
    check(all(line.split(",")[2] == "mean speed" for line in lines[1:]), "names didn't filter the rows")
    capped = await ctx.call(
        "get_run_data", {"run_id": run["run_id"], "what": "metrics", "max_rows": 5, "format": "json"}
    )
    check(capped["rows"] == 5 and capped["truncated"] is True and len(capped["data"]) == 5, "max_rows isn't honoured")
    rows = ctx.text.split("\n", 1)[1] if "\n" in ctx.text else ""
    try:
        same = json.loads(rows) == capped["data"]
    except ValueError:
        same = False
    check(same, f"get_run_data's text content isn't its summary line and the JSON rows: {ctx.text[:200]!r}")


@scenario
async def inspect_metric(ctx: Context) -> None:
    run = ctx.state.get("run")
    check(run, "needs quick_run_of_an_example")
    base = {"run_id": run["run_id"], "metric": "mean speed"}
    exact = await ctx.call("inspect_metric", {**base, "from_step": 1, "to_step": 150, "threshold": 0, "max_points": 1})
    rows = await ctx.call(
        "get_run_data", {"run_id": run["run_id"], "what": "metrics", "names": ["mean speed"], "format": "json"}
    )
    observations = [r for r in rows["data"] if 1 <= r["step"] <= 150]
    check(exact["rows"] == 150 and exact["truncated"] and len(exact["points"]) == 1, "wrong exact window coverage")
    for name, row in (("first_match", observations[0]), ("max", max(observations, key=lambda r: r["value"]))):
        check(all(exact[name][key] == row[key] for key in ("step", "t", "value")), f"{name} differs from recording")
    await ctx.call("inspect_metric", {**base, "from_step": 3, "to_step": 2}, error="invalid-input")
    await ctx.call("inspect_metric", {**base, "run_id": "no-such-run-0000"}, error="not-found")


@scenario
async def compare_runs(ctx: Context) -> None:
    run = ctx.state.get("run")
    check(run, "needs quick_run_of_an_example")
    code = await boids(ctx)
    other = await finished(
        ctx, await ctx.call("run_simulation", {"code": code, "steps": 100, "seed": 2, "params": {"n": 40}})
    )
    ids = [other["run_id"], run["run_id"]]
    result = await ctx.call("compare_runs", {"run_ids": ids, "points": 5})
    check([r["run_id"] for r in result["runs"]] == ids, "the runs aren't in the order asked")
    check([r["seed"] for r in result["runs"]] == [2, 1], "the runs' seeds aren't theirs")
    check(result["params"].get("n") == [40, 60], f"params that differ are {result['params']}")
    check("n" not in result["same_params"], "n is among the shared params")
    speed = result["metrics"].get("mean speed")
    check(speed is not None, f"metrics are {sorted(result['metrics'])}")
    check(speed["last"][1] == run["metrics"]["mean speed"]["last"], "a run's last value isn't get_run's")
    check([len(p) for p in speed["points"]] == [5, 5], "points isn't honoured")
    check(speed["points"][1][-1] == run["metrics"]["mean speed"]["points"][-1], "the last point isn't the run's last")
    check(result["metrics_total"] >= len(result["metrics"]), "metrics_total is less than the metrics given")
    check("| n |" in ctx.text or "| n " in ctx.text, f"the text has no table of what differs: {ctx.text[:300]!r}")
    picked = await ctx.call("compare_runs", {"run_ids": ids, "metrics": ["polarisation"], "points": 0})
    check(list(picked["metrics"]) == ["polarisation"], f"metrics picked {sorted(picked['metrics'])}")
    check(picked["metrics"]["polarisation"]["points"] == [[], []], "points 0 still gave points")
    await ctx.call("compare_runs", {"run_ids": [run["run_id"], run["run_id"]]}, error="invalid-input")
    await ctx.call("compare_runs", {"run_ids": [run["run_id"]]}, error="invalid-input")
    await ctx.call("compare_runs", {"run_ids": [run["run_id"], "no-such-run-0000"]}, error="not-found")


@scenario
async def save_list_and_get(ctx: Context) -> None:
    code = await boids(ctx)
    name = f"Contract test {time.strftime('%Y%m%d-%H%M%S')}"
    saved = await ctx.call(
        "save_simulation", {"code": code, "name": name, "description": "Saved by the contract tests."}
    )
    check(saved["version"] == 1 and saved["params_schema"], f"saved as {saved}")
    sid = saved["simulation_id"]
    listed = await ctx.call("list_simulations", {"query": name})
    check(sid in [s["id"] for s in listed["simulations"]], f"list_simulations doesn't find {sid}")
    entry = next(s for s in listed["simulations"] if s["id"] == sid)
    check(entry["name"] == name and entry["public"] is False, f"listed as {entry}")
    got = await ctx.call("get_simulation", {"simulation_id": sid})
    check(got["code"] == code and got["version"] == 1 and got["name"] == name, "get_simulation doesn't return it")
    check(code.rstrip() in ctx.text, "get_simulation's text content lacks the code")
    check([p["name"] for p in got["params_schema"]] == [p["name"] for p in saved["params_schema"]], "params differ")

    # notes go on the version new_version locks, and only with new_version.
    await ctx.call(
        "save_simulation",
        {"code": code, "name": name, "simulation_id": sid, "notes": "Not yet."},
        error="invalid-input",
    )
    v2 = await ctx.call(
        "save_simulation",
        {
            "code": code,
            "name": name,
            "simulation_id": sid,
            "new_version": True,
            "notes": "  First cut.\r\nBoids flock.  ",
        },
    )
    check(v2["version"] == 2, f"the new version is {v2['version']}")
    versions = (await ctx.call("get_simulation", {"simulation_id": sid}))["versions"]
    notes = {v["version"]: v.get("notes") for v in versions}
    check(notes == {1: "First cut.\nBoids flock.", 2: None}, f"the versions' notes are {notes}")
    check("First cut." in ctx.text, "get_simulation's text content lacks the version notes")


@scenario
async def list_filters_and_thumbnails(ctx: Context) -> None:
    name = f"Contract test filters {time.strftime('%Y%m%d-%H%M%S')}"
    sid = (await ctx.call("save_simulation", {"code": DATA_CODE, "name": name}))["simulation_id"]

    async def listed(**arguments: Any) -> list[str]:
        found = await ctx.call("list_simulations", {"query": name, **arguments})
        return [s["id"] for s in found["simulations"]]

    check(await listed(packages=["numpy"]) == [sid], "packages numpy doesn't find a simulation that imports numpy")
    check(await listed(packages=["numpy", "mesa"]) == [], "packages finds a simulation that doesn't import mesa")
    check(await listed(has_data_files=False) == [sid], "has_data_files false doesn't find a simulation without files")
    check(await listed(has_data_files=True) == [], "has_data_files true finds a simulation without files")
    await ctx.call("put_data_file", {"simulation_id": sid, "name": "table.csv", "text": TABLE})
    check(await listed(has_data_files=True, packages=["numpy"]) == [sid], "has_data_files true misses it with a file")
    check(await listed(has_data_files=False) == [], "has_data_files false finds it with a file")
    entry = (await ctx.call("list_simulations", {"query": name}))["simulations"][0]
    thumbnail = entry["thumbnail_url"]
    check(thumbnail is None or thumbnail.startswith(("http://", "https://")), f"thumbnail_url is {thumbnail!r}")
    await ctx.call("list_simulations", {"packages": ["tensorflow"]}, error="invalid-input")


def sha256(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


@scenario
async def data_files(ctx: Context) -> None:
    name = f"Contract test data {time.strftime('%Y%m%d-%H%M%S')}"
    saved = await ctx.call("save_simulation", {"code": DATA_CODE, "name": name})
    sid, version = saved["simulation_id"], saved["version"]
    empty = await ctx.call("get_simulation", {"simulation_id": sid})
    check(empty["data_files"] == [], f"a new simulation has data files: {empty['data_files']}")

    put = await ctx.call("put_data_file", {"simulation_id": sid, "name": "table.csv", "text": TABLE})
    expected = {"name": "table.csv", "size": len(TABLE.encode()), "sha256": sha256(TABLE.encode())}
    check(
        put["simulation_id"] == sid and put["version"] == version, f"put into {put['simulation_id']} v{put['version']}"
    )
    check({k: put["file"][k] for k in expected} == expected, f"put_data_file answered {put['file']}")
    check([f["name"] for f in put["data_files"]] == ["table.csv"], f"data_files are {put['data_files']}")
    blob = await ctx.call(
        "put_data_file", {"simulation_id": sid, "name": "blob.bin", "base64": base64.b64encode(BLOB).decode()}
    )
    check((blob["file"]["size"], blob["file"]["sha256"]) == (len(BLOB), sha256(BLOB)), f"blob.bin is {blob['file']}")
    await ctx.call("put_data_file", {"simulation_id": sid, "name": "lines.txt", "text": LINES})
    again = await ctx.call("put_data_file", {"simulation_id": sid, "name": "table.csv", "text": TABLE})
    check(again["file"]["sha256"] == expected["sha256"], "putting the same file again changed it")
    check(
        [f["name"] for f in again["data_files"]] == ["blob.bin", "lines.txt", "table.csv"],
        f"data_files aren't sorted by name: {[f['name'] for f in again['data_files']]}",
    )

    got = await ctx.call("get_simulation", {"simulation_id": sid})
    files = {f["name"]: f for f in got["data_files"]}
    check(sorted(files) == ["blob.bin", "lines.txt", "table.csv"], f"get_simulation lists {sorted(files)}")
    check(files["table.csv"].get("preview") == TABLE, f"table.csv's preview is {files['table.csv'].get('preview')!r}")
    first20 = "".join(LINES.splitlines(keepends=True)[:20])
    check(files["lines.txt"].get("preview") == first20, "lines.txt's preview isn't its first 20 lines")
    check("preview" not in files["blob.bin"], "a binary file has a preview")

    head = await ctx.call("get_data_file", {"simulation_id": sid, "name": "table.csv"})
    check((head["text"], head["truncated"], head["size"]) == (TABLE, False, len(TABLE)), f"get_data_file: {head}")
    check(TABLE in ctx.text, "get_data_file's text content lacks the text it read")
    check("sig=" not in ctx.text, "get_data_file's text content has a signed link")
    check(head.get("path") or head.get("download_url"), "get_data_file has no path or download_url")
    cut = await ctx.call("get_data_file", {"simulation_id": sid, "name": "table.csv", "max_bytes": 4})
    check((cut["text"], cut["truncated"]) == ("x,y\n", True), f"max_bytes 4 gave {cut}")
    binary = await ctx.call("get_data_file", {"simulation_id": sid, "name": "blob.bin"})
    check("text" not in binary and binary["size"] == len(BLOB), f"a binary file came back as {binary}")

    checked = await ctx.call("check_simulation", {"code": DATA_CODE, "simulation_id": sid})
    check(checked["ok"] is True, f"the check with the simulation's files failed: {checked['problems']}")
    alone = await ctx.call("check_simulation", {"code": DATA_CODE})
    check(alone["ok"] is False, "a check without the files passed")
    warned = [p for p in alone["problems"] if p["severity"] == "warning" and "table.csv" in p["message"]]
    check(warned, f"no warning that table.csv is missing: {alone['problems']}")

    run = await finished(ctx, await ctx.call("run_simulation", {"simulation_id": sid, "seed": 1}))
    check(run["status"] == "completed", f"the run ended {run['status']}: {run.get('error')}")
    summary = run["summary"] or {}
    check(summary.get("rows") == 2 and summary.get("total") == 18.0, f"the run's summary is {summary}")
    check(summary.get("files") == ["blob.bin", "lines.txt", "table.csv"], f"cx.data_files() was {summary.get('files')}")
    inline = (run.get("recording") or {}).get("inline")
    if inline:  # the local server: run.json lists the files it had
        manifest = json.loads(base64.b64decode(inline["run.json"]))
        listed = {f["name"]: f["sha256"] for f in manifest.get("data", {}).get("files", [])}
        check(listed.get("table.csv") == expected["sha256"], f"run.json's data is {manifest.get('data')}")

    left = await ctx.call("delete_data_file", {"simulation_id": sid, "name": "blob.bin"})
    check([f["name"] for f in left["data_files"]] == ["lines.txt", "table.csv"], f"left {left['data_files']}")
    await ctx.call("delete_data_file", {"simulation_id": sid, "name": "blob.bin"}, error="not-found")

    # A new version starts with the files; files put in it stay out of the locked version.
    v2 = await ctx.call(
        "save_simulation", {"code": DATA_CODE_TOP, "name": name, "simulation_id": sid, "new_version": True}
    )
    check(v2["version"] == version + 1, f"the new version is {v2['version']}")
    await ctx.call("put_data_file", {"simulation_id": sid, "name": "v2.txt", "text": "only in v2\n"})
    new = await ctx.call("get_simulation", {"simulation_id": sid})
    old = await ctx.call("get_simulation", {"simulation_id": sid, "version": version})
    check([f["name"] for f in new["data_files"]] == ["lines.txt", "table.csv", "v2.txt"], f"v2 has {new['data_files']}")
    check([f["name"] for f in old["data_files"]] == ["lines.txt", "table.csv"], f"v1 has {old['data_files']}")
    await ctx.call("get_data_file", {"simulation_id": sid, "name": "v2.txt", "version": version}, error="not-found")
    top = await finished(ctx, await ctx.call("run_simulation", {"simulation_id": sid, "seed": 1}))
    check(top["status"] == "completed", f"the run reading at the top level ended {top['status']}: {top.get('error')}")


@scenario
async def data_file_errors(ctx: Context) -> None:
    saved = await ctx.call(
        "save_simulation", {"code": DATA_CODE, "name": f"Contract test data errors {time.strftime('%H%M%S')}"}
    )
    sid = saved["simulation_id"]
    both = {"simulation_id": sid, "name": "a.csv", "text": "a\n", "base64": "YQo="}
    await ctx.call("put_data_file", both, error="invalid-input")
    await ctx.call("put_data_file", {"simulation_id": sid, "name": "a.csv"}, error="invalid-input")
    await ctx.call(
        "put_data_file", {"simulation_id": sid, "name": "a.csv", "base64": "not base64!"}, error="invalid-input"
    )
    for bad in ("../a.csv", "data/a.csv", ".a", "a.", "a b.csv", "a.csv\n"):
        await ctx.call("put_data_file", {"simulation_id": sid, "name": bad, "text": "a\n"}, error="invalid-input")
    big = base64.b64encode(bytes(5 * 1024 * 1024 + 1)).decode()
    await ctx.call("put_data_file", {"simulation_id": sid, "name": "big.bin", "base64": big}, error="too-large")
    missing = {"simulation_id": "no-such-simulation-0000", "name": "a.csv", "text": "a\n"}
    await ctx.call("put_data_file", missing, error="not-found")
    await ctx.call("get_data_file", {"simulation_id": sid, "name": "nothing.csv"}, error="not-found")
    await ctx.call("delete_data_file", {"simulation_id": sid, "name": "nothing.csv"}, error="not-found")
    got = await ctx.call("get_simulation", {"simulation_id": sid})
    check(got["data_files"] == [], f"refused puts left files: {got['data_files']}")


@scenario
async def sweep_of_a_small_grid(ctx: Context) -> None:
    started = await ctx.call(
        "sweep",
        {"code": SWEEP_CODE, "axes": {"n": [2, 3]}, "params": {"rate": 0.2}, "seeds": 2, "metrics": ["level"]},
    )
    check(started["total"] == 4, f"2 points × 2 seeds is {started['total']} runs")
    sweep = started
    deadline = time.monotonic() + RUN_WAIT_SECONDS
    while sweep["status"] in ("queued", "running"):
        check(time.monotonic() < deadline, f"sweep {sweep['sweep_id']} didn't finish in {RUN_WAIT_SECONDS} s")
        sweep = await ctx.call("get_sweep", {"sweep_id": sweep["sweep_id"], "wait_seconds": 25})
    check(sweep["status"] == "completed", f"the sweep ended {sweep['status']}: {sweep.get('error')}")
    check((sweep["done"], sweep["failed"]) == (4, 0), f"done {sweep['done']}, failed {sweep['failed']}")
    check([p["params"] for p in sweep["points"]] == [{"n": 2}, {"n": 3}], f"points are {sweep['points']}")
    for point, n in zip(sweep["points"], (2, 3), strict=True):
        level = point["metrics"]["level"]
        check(point["n"] == 2 and level["n"] == 2, f"point n={n} counted {point['n']} runs")
        check(level["mean"] == n * 10 + 1.5 and level["min"] == n * 10 + 1 and level["max"] == n * 10 + 2, f"{level}")
        check(abs(level["std"] - 0.5**0.5) < 1e-9, f"std over seeds 1 and 2 is {level['std']}")
        check(point["metrics"]["summary.n"]["mean"] == n, f"summary.n is {point['metrics']['summary.n']}")
    check(sweep.get("results_url") or sweep.get("path"), "the sweep has no results_url or path")
    again = await ctx.call("get_sweep", {"sweep_id": sweep["sweep_id"]})
    check(again["points"] == sweep["points"], "get_sweep's points differ from the last result")
    ctx.state["completed_sweep"] = sweep["sweep_id"]


@scenario
async def cancel_sweep(ctx: Context) -> None:
    started = await ctx.call(
        "sweep", {"code": SLOW_SWEEP_CODE, "axes": {"n": list(range(1, 9))}, "metrics": ["level"], "wait_seconds": 0}
    )
    canceled = await ctx.call("cancel_sweep", {"sweep_id": started["sweep_id"]})
    check(canceled["status"] == "canceled", f"the cancelled sweep is {canceled['status']}")
    check(canceled["done"] < canceled["total"] == 8, f"done {canceled['done']} of {canceled['total']}")
    later = await ctx.call("get_sweep", {"sweep_id": started["sweep_id"], "wait_seconds": 25})
    check(
        later["status"] == "canceled" and later["running"] == 0,
        f"later it is {later['status']}, {later['running']} running",
    )
    check(later["done"] < later["total"], f"runs went on after the cancel: done {later['done']} of {later['total']}")
    again = await ctx.call("cancel_sweep", {"sweep_id": started["sweep_id"]})
    check(again["status"] == "canceled" and again["done"] == later["done"], f"cancelling again gave {again}")
    if "completed_sweep" in ctx.state:  # from sweep_of_a_small_grid
        ended = await ctx.call("cancel_sweep", {"sweep_id": ctx.state["completed_sweep"]})
        check(ended["status"] == "completed", f"cancelling a completed sweep made it {ended['status']}")
    await ctx.call("cancel_sweep", {"sweep_id": "no-such-sweep-0000"}, error="not-found")
    await ctx.call("cancel_sweep", {"sweep_id": started["sweep_id"], "wait_seconds": 1}, error="invalid-input")


@scenario
async def sweep_errors(ctx: Context) -> None:
    unknown = await ctx.call("sweep", {"code": SWEEP_CODE, "axes": {"beta": [1, 2]}}, error="invalid-input")
    check("beta" in unknown["error"]["message"], f"the error doesn't name beta: {unknown}")
    await ctx.call("sweep", {"code": SWEEP_CODE, "axes": {"n": [0, 11]}}, error="invalid-input")
    await ctx.call("sweep", {"axes": {"n": [1]}}, error="invalid-input")
    await ctx.call("sweep", {"code": SWEEP_CODE, "axes": {"n": [1]}, "seeds": 0}, error="invalid-input")
    await ctx.call("get_sweep", {"sweep_id": "no-such-sweep-0000"}, error="not-found")


@scenario
async def not_found_errors(ctx: Context) -> None:
    await ctx.call("get_run", {"run_id": "no-such-run-0000"}, error="not-found")
    await ctx.call("get_run_data", {"run_id": "no-such-run-0000", "what": "metrics"}, error="not-found")
    await ctx.call("get_simulation", {"simulation_id": "no-such-simulation-0000"}, error="not-found")


@scenario
async def invalid_input_errors(ctx: Context) -> None:
    await ctx.call("run_simulation", {"code": SYNTAX_ERROR, "steps": 0}, error="invalid-input")
    await ctx.call("run_simulation", {"steps": 10}, error="invalid-input")
    await ctx.call("get_guide", {"topic": "everything"}, error="invalid-input")
    await ctx.call("get_run", {"run_id": "x", "unknown": 1}, error="invalid-input")


def connection(args: argparse.Namespace, workdir: Path) -> Any:
    url = os.environ.get("CHAOX_MCP_URL")
    if url:
        import httpx2
        from mcp.client.streamable_http import streamable_http_client

        headers = {"Authorization": f"Bearer {os.environ['CHAOX_MCP_TOKEN']}"}
        http = httpx2.AsyncClient(headers=headers, timeout=httpx2.Timeout(60, read=300))
        return streamable_http_client(url, http_client=http), f"{url} (Streamable HTTP)"
    if not args.command:
        raise SystemExit("give the command that starts the server after --, or set CHAOX_MCP_URL")
    params = StdioServerParameters(command=args.command[0], args=args.command[1:], cwd=str(workdir))
    return params, f"{' '.join(args.command)} (stdio, in {workdir})"


def first_error(error: BaseException) -> BaseException:
    while isinstance(error, BaseExceptionGroup) and error.exceptions:
        error = error.exceptions[0]
    return error


async def main(args: argparse.Namespace) -> int:
    with tempfile.TemporaryDirectory(prefix="chaox-mcp-contract-") as temp:
        server, described = connection(args, Path(temp))
        print(f"Chaox MCP contract tests against {described}")
        try:
            async with Client(
                server, mode=args.mode, extensions=[APPS], cache=None, read_timeout_seconds=300
            ) as client:
                return await run_scenarios(Context(client, args.verbose), args)
        except Exception as exc:  # the connection or the handshake failed (a wrong token: 401)
            error = first_error(exc)
            print(f"  FAIL  connecting: {type(error).__name__}: {error}")
            return 1


async def run_scenarios(ctx: Context, args: argparse.Namespace) -> int:
    selected = [s for s in SCENARIOS if not args.k or any(word in s.__name__ for word in args.k)]
    failures = 0
    for function in selected:
        began = time.monotonic()
        try:
            with anyio.fail_after(RUN_WAIT_SECONDS + 60):
                await function(ctx)
            print(f"  pass  {function.__name__} ({time.monotonic() - began:.1f} s)")
        except Failed as exc:
            failures += 1
            print(f"  FAIL  {function.__name__}: {exc}")
        except Exception as exc:
            failures += 1
            print(f"  FAIL  {function.__name__}: {type(exc).__name__}: {exc}")
            if args.verbose:
                traceback.print_exc()
    print(f"{len(selected) - failures} passed, {failures} failed")
    return 1 if failures else 0


def parse(argv: list[str]) -> argparse.Namespace:
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument("-k", action="append", metavar="WORD", help="only scenarios whose names contain WORD")
    parser.add_argument("--mode", default="legacy", help="legacy (initialize handshake) or auto")
    parser.add_argument("-v", "--verbose", action="store_true")
    parser.add_argument("command", nargs=argparse.REMAINDER, help="-- and the command that starts a stdio server")
    args = parser.parse_args(argv)
    if args.command and args.command[0] == "--":
        args.command = args.command[1:]
    return args


if __name__ == "__main__":
    sys.exit(anyio.run(main, parse(sys.argv[1:])))
