"""The guides of the demos: readmes that play runs and draw sweeps, for seed-demos.py.

scripts/demo-guides/<example>.md is a readme in which some links say what to run instead of where they lead:

    [3 tellers](run:tellers=3&seed=16)
    [90% of customers wait at most this long](sweep:tellers=3,4,5&seeds=10&metric=summary.p90_wait)

`run:` takes parameters, `seed` and `steps`. `sweep:` takes the values of each parameter it varies, `seeds` (how many),
`steps` and `metric` (the one its chart starts with). A sweep that searches has ranges instead of values (`0.1..4`),
`tries` and `lowest`, the number to bring down.

`fill` runs what isn't there yet on the server, from the published version, and puts the secret links in. The same
guide of the same version finds its runs again, also those that are still going, so nothing runs twice.
"""

from __future__ import annotations

import json
import re
import time
import urllib.parse
from collections.abc import Callable
from typing import Any

LIVE = re.compile(r"\[(?P<label>[^\]]+)\]\((?P<kind>run|sweep):(?P<query>[^)\s]+)\)")
RUN_SETTINGS = ("seed", "steps")
SWEEP_SETTINGS = ("seeds", "steps", "metric", "tries", "lowest")
#: How long a run or a sweep may take, and the pause between two looks at it.
WAIT_SECONDS = 1800
POLL_SECONDS = 3
GOING = ("queued", "running")
PAGE_SIZE = 100


class GuideError(Exception):
    """A guide that can't be made; the message says why."""


def value(text: str) -> Any:
    """A parameter's value: a number, true or false, else text."""
    try:
        return json.loads(text)
    except ValueError:
        return text


def axis(text: str) -> list[Any] | dict[str, Any]:
    """What a sweep does with a parameter: the values `3,4,5`, or anything in the range `0.1..4`."""
    if ".." not in text:
        return [value(part) for part in text.split(",")]
    low, high = (value(part) for part in text.split("..", 1))
    return {"from": low, "to": high}


def request(kind: str, query: str) -> tuple[dict[str, Any], str | None]:
    """The body that starts a guide's run or sweep, and the metric its chart starts with."""
    given = dict(urllib.parse.parse_qsl(query, strict_parsing=True))
    settings = {name: given.pop(name) for name in (RUN_SETTINGS if kind == "run" else SWEEP_SETTINGS) if name in given}
    if kind == "run":
        numbers = {name: int(text) for name, text in settings.items()}
        return {
            "kind": "quick",
            "seed": 1,
            **numbers,
            "params": {name: value(text) for name, text in given.items()},
        }, None
    body: dict[str, Any] = {
        "kind": "quick",
        "mode": "search" if "tries" in settings else "grid",
        "axes": {name: axis(text) for name, text in given.items()},
        "seeds": int(settings.get("seeds", 1)),
    }
    if "steps" in settings:
        body["steps"] = int(settings["steps"])
    if "tries" in settings:
        body |= {"samples": int(settings["tries"]), "sampleSeed": 1, "goal": {"metric": settings["lowest"]}}
    return body, settings.get("metric")


def covers(found: Any, wanted: Any) -> bool:
    """Whether what the server says it ran has everything that was asked for."""
    if isinstance(wanted, dict):
        return isinstance(found, dict) and all(
            name in found and covers(found[name], item) for name, item in wanted.items()
        )
    if isinstance(wanted, list):
        return isinstance(found, list) and len(found) == len(wanted) and all(map(covers, found, wanted))
    return found == wanted


def is_run(run: dict[str, Any], version: dict[str, Any], label: str, body: dict[str, Any]) -> bool:
    wanted = {name: body[name] for name in ("params", "seed", "steps") if name in body}
    return (
        run["simulationVersionId"] == version["id"]
        and (run["status"] in GOING or (run["status"] == "completed" and run["hasRecording"]))
        and run["name"] == label
        and covers(run, wanted)
    )


def is_sweep(sweep: dict[str, Any], version: dict[str, Any], body: dict[str, Any]) -> bool:
    wanted = {
        name: item for name, item in body.items() if name in ("mode", "axes", "steps", "samples", "sampleSeed", "goal")
    }
    wanted["seeds"] = list(range(1, body["seeds"] + 1))
    return (
        sweep["simulationVersionId"] == version["id"]
        and sweep["status"] in (*GOING, "completed")
        and covers(sweep["spec"], wanted)
    )


def fill(
    api: Any, simulation: str, version: dict[str, Any], guide: str, sleep: Callable[[float], None] = time.sleep
) -> tuple[str, int]:
    """The guide with its links, and how many runs and sweeps were started for it. A dry run starts nothing and leaves
    the links to what isn't there yet as they are written."""
    root = f"/api/simulations/{simulation}"
    listed: dict[str, list[dict[str, Any]]] = {}
    addresses = {item["runId"] or item["sweepId"]: item["url"] for item in api.get(f"{root}/links")}
    started = 0

    def items(kind: str) -> list[dict[str, Any]]:
        """The newest of the simulation's runs or sweeps: a demo has few others."""
        if kind not in listed:
            listed[kind] = api.get(f"{root}/{kind}s?limit={PAGE_SIZE}")["items"]
        return listed[kind]

    def ended(kind: str, item: dict[str, Any]) -> dict[str, Any]:
        for _ in range(WAIT_SECONDS // POLL_SECONDS):
            if item["status"] not in GOING:
                break
            sleep(POLL_SECONDS)
            item = api.get(f"/api/{kind}s/{item['id']}")
        if item["status"] in GOING:
            raise GuideError(f"a {kind} of the guide is still going; run this again later, and it goes on from here")
        if item["status"] != "completed":
            reason = (item.get("error") or {}).get("message") or "no reason given"
            raise GuideError(f"a {kind} of the guide ended as {item['status']}: {reason}")
        return item

    def link(match: re.Match[str]) -> str:
        nonlocal started
        label, kind = match["label"], match["kind"]
        body, metric = request(kind, match["query"])
        same = (
            (item for item in items("run") if is_run(item, version, label, body))
            if kind == "run"
            else (item for item in items("sweep") if is_sweep(item, version, body))
        )
        item = next(same, None)
        if item is None:
            started += 1
            if api.dry_run:
                return match[0]
            item = api.request("POST", f"{root}/{kind}s", {**body, "version": version["versionNumber"]})
            if kind == "run":
                # Before it ends: the next start finds it by its name if this one is stopped.
                api.request("PATCH", f"/api/runs/{item['id']}", {"name": label})
        if api.dry_run and item["status"] in GOING:
            return match[0]
        item = ended(kind, item)
        address = addresses.get(item["id"])
        if address is None:
            if api.dry_run:
                return match[0]
            address = api.request("POST", f"{root}/links", {f"{kind}Id": item["id"]})["url"]
        if metric:
            page, _, key = address.partition("#")
            address = f"{page}?metric={urllib.parse.quote(metric)}#{key}"
        return f"[{label}]({address})"

    return LIVE.sub(link, guide), started
