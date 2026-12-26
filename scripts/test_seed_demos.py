"""Tests for seed-demos.py against an in-memory stand-in for the API's routes it uses.

python3 -m unittest scripts/test_seed_demos.py
"""

from __future__ import annotations

import base64
import contextlib
import hashlib
import importlib.util
import io
import json
import struct
import sys
import tempfile
import threading
import time
import unittest
import uuid
import zlib
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from unittest import mock
from urllib.parse import parse_qs, unquote, urlparse

_spec = importlib.util.spec_from_file_location("seed_demos", Path(__file__).with_name("seed-demos.py"))
seed_demos = importlib.util.module_from_spec(_spec)
# @dataclass looks the module up in sys.modules (Python 3.12-3.14 fail without it).
sys.modules["seed_demos"] = seed_demos
_spec.loader.exec_module(seed_demos)
import demo_guides  # noqa: E402 (seed-demos.py makes this directory importable)

FLOCK = '"""Flock\n\nBirds that flock.\n\nWith numpy.\n"""\n\nimport numpy as np\n'
CITIES = '"""Cities\n\nGrowth of cities.\n"""\n\nimport chaox as cx\nrows = open(cx.data("cities.csv")).read()\n'
TOWN = '"""Town meeting\n\nAgents debate.\n"""\n\nimport chaox as cx\nanswer = cx.llm("hi")\n'


def png(width: int = 800, height: int = 500, filler: bytes = b"") -> bytes:
    """A PNG's chunks as the API checks them (signature, IHDR first, IEND last); the pixels aren't looked at."""

    def chunk(kind: bytes, data: bytes) -> bytes:
        return struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data))

    header = struct.pack(">IIBBBBB", width, height, 8, 6, 0, 0, 0)
    return b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", header) + chunk(b"IDAT", filler) + chunk(b"IEND", b"")


class FakeApi:
    """Simulations of one workspace, as the API keeps them: versions, data files, publishing, visibility."""

    def __init__(self, token: str | None = None) -> None:
        self.token = token
        self.simulations: dict[str, dict] = {}
        self.writes: list[str] = []
        #: The caller's workspaces, as GET /api/workspaces lists them; simulations live in "demos".
        self.workspaces = [
            {"slug": "demos", "name": "Operator", "kind": "Personal", "role": "Owner"},
            {"slug": "lab", "name": "Lab", "kind": "Team", "role": "Viewer"},
        ]
        #: Statuses the thumbnail route answers before it takes one (429 rate-limited, 404 without storage).
        self.thumbnail_refusals: list[int] = []
        #: Runs and sweeps by ID, how they end, and the secret links to them.
        self.started: dict[str, dict] = {}
        self.outcome: dict = {"status": "completed"}
        self.links: dict[tuple[str, str], dict] = {}

    def create(self, body: dict) -> dict:
        sim_id = str(uuid.uuid4())
        self.simulations[sim_id] = {
            "id": sim_id,
            "name": body["name"],
            "description": body.get("description"),
            "isPublic": body["isPublic"],
            "readme": f"# {body['name']}\n\nDescribe your simulation here.\n",
            "thumbnail": None,
            "versions": [
                {
                    "id": str(uuid.uuid4()),
                    "versionNumber": 1,
                    "isLocked": False,
                    "source": body["sourceCode"],
                    "files": {},
                }
            ],
        }
        return {"id": sim_id}

    @staticmethod
    def current(sim: dict) -> dict:
        return next(v for v in sim["versions"] if not v["isLocked"])

    def detail(self, sim: dict) -> dict:
        return {
            "id": sim["id"],
            "name": sim["name"],
            "description": sim["description"],
            "isPublic": sim["isPublic"],
            "readme": sim["readme"],
            "currentSourceCode": self.current(sim)["source"],
            "thumbnail": (
                {
                    "url": f"/api/simulations/{sim['id']}/thumbnail",
                    "sha256": hashlib.sha256(sim["thumbnail"]).hexdigest(),
                }
                if sim["thumbnail"]
                else None
            ),
            "versions": [
                {
                    "id": v["id"],
                    "versionNumber": v["versionNumber"],
                    "isLocked": v["isLocked"],
                    "dataFiles": self.files(v),
                }
                for v in sim["versions"]
            ],
        }

    @staticmethod
    def audience(sim: dict, request: dict, publishing: bool = False) -> None:
        """Who can open it from now on. Opening it to everyone drops a thumbnail that the request doesn't name."""
        released = any(v["isLocked"] for v in sim["versions"])
        was_open = sim["isPublic"] and released
        sim["isPublic"] = request.get("isPublic", sim["isPublic"])
        if sim["isPublic"] and (released or publishing) and not was_open and sim["thumbnail"]:
            if request.get("thumbnail") != hashlib.sha256(sim["thumbnail"]).hexdigest():
                sim["thumbnail"] = None

    @staticmethod
    def files(version: dict) -> list[dict]:
        return [
            {"name": n, "sha256": hashlib.sha256(b).hexdigest(), "size": len(b)}
            for n, b in sorted(version["files"].items())
        ]

    def handle(self, method: str, url: str, headers, body: bytes) -> tuple[int, object]:
        if self.token and headers.get("Authorization") != f"Bearer {self.token}":
            return 401, {"title": "Unauthorized"}
        parsed = urlparse(url)
        parts = [unquote(p) for p in parsed.path.split("/") if p]
        if method != "GET":
            self.writes.append(f"{method} {'/'.join(parts[2:])}")
        match parts:
            case ["api", "workspaces"] if method == "GET":
                return 200, self.workspaces
            case ["api", "workspaces", "demos", "simulations"] if method == "GET":
                query = parse_qs(parsed.query)
                start, size = int(query.get("cursor", ["0"])[0]), int(query["limit"][0])
                items = [{"id": s["id"], "name": s["name"]} for s in self.simulations.values()]
                end = start + size
                return 200, {"items": items[start:end], "nextCursor": str(end) if len(items) > end else None}
            case ["api", "workspaces", "demos", "simulations"] if method == "POST":
                return 201, self.create(json.loads(body))
            case ["api", "workspaces", _, "simulations"]:
                return 404, {"title": "Workspace not found"}
            case ["api", "simulations", sim_id] if method == "GET":
                return 200, self.detail(self.simulations[sim_id])
            case ["api", "simulations", sim_id, "current"]:
                self.current(self.simulations[sim_id])["source"] = json.loads(body)["sourceCode"]
                return 204, None
            case ["api", "simulations", sim_id, "info"]:
                self.simulations[sim_id].update(json.loads(body))
                return 204, None
            case ["api", "simulations", sim_id, "readme"]:
                self.simulations[sim_id]["readme"] = json.loads(body)["readme"]
                return 204, None
            case ["api", "simulations", sim_id, "visibility"]:
                self.audience(self.simulations[sim_id], json.loads(body))
                return 204, None
            case ["api", "simulations", sim_id, "thumbnail"] if method == "PUT":
                if self.thumbnail_refusals:
                    return self.thumbnail_refusals.pop(0), {"title": "Refused"}
                if headers.get("Content-Type") != "image/png" or seed_demos.thumbnail_problem(body):
                    return 400, {"title": "invalid-thumbnail"}
                self.simulations[sim_id]["thumbnail"] = body
                return 200, {"url": "/x", "sha256": hashlib.sha256(body).hexdigest()}
            case ["api", "simulations", sim_id, "data", name] if method == "PUT":
                self.current(self.simulations[sim_id])["files"][name] = body
                return 200, {"name": name}
            case ["api", "simulations", sim_id, "data", name] if method == "DELETE":
                del self.current(self.simulations[sim_id])["files"][name]
                return 204, None
            case ["api", "simulations", sim_id, "versions"] if method == "POST":
                sim = self.simulations[sim_id]
                current = self.current(sim)
                self.audience(sim, json.loads(body), publishing=True)
                current["isLocked"] = True
                sim["versions"].append(
                    {
                        **current,
                        "id": str(uuid.uuid4()),
                        "versionNumber": current["versionNumber"] + 1,
                        "isLocked": False,
                        "files": dict(current["files"]),
                    }
                )
                return 204, None
            case ["api", "simulations", sim_id, "versions", version_id] if method == "GET":
                version = next(v for v in self.simulations[sim_id]["versions"] if v["id"] == version_id)
                return 200, {"id": version_id, "sourceCode": version["source"], "dataFiles": self.files(version)}
            case ["api", "simulations", sim_id, ("runs" | "sweeps") as kind] if method == "POST":
                asked = json.loads(body)
                version = next(
                    v
                    for v in self.simulations[sim_id]["versions"]
                    if v["versionNumber"] == asked["version"] and v["isLocked"]
                )
                item = {
                    "id": str(uuid.uuid4()),
                    "simulationVersionId": version["id"],
                    "status": "running",
                    "hasRecording": True,
                    "name": None,
                    "params": {**{"wind": 0, "seen": True}, **asked.get("params", {})},
                    "seed": asked.get("seed"),
                    "steps": asked.get("steps", 600),
                    "spec": {**asked, "seeds": list(range(1, asked.get("seeds", 1) + 1))},
                    "of": (sim_id, kind),
                }
                self.started[item["id"]] = item
                return 202, item
            case ["api", "simulations", sim_id, ("runs" | "sweeps") as kind]:
                items = [item for item in self.started.values() if item["of"] == (sim_id, kind)]
                return 200, {"items": items[::-1], "nextCursor": None}
            case ["api", "runs" | "sweeps", item_id] if method == "GET":
                self.started[item_id].update(self.outcome)
                return 200, self.started[item_id]
            case ["api", "runs", run_id] if method == "PATCH":
                self.started[run_id].update(json.loads(body))
                return 200, self.started[run_id]
            case ["api", "simulations", sim_id, "links"] if method == "POST":
                [item_id] = json.loads(body).values()
                link_id = str(uuid.uuid4())
                link = {"id": link_id, "url": f"https://chaox.example/shared#{link_id}", "runId": None, "sweepId": None}
                link[next(iter(json.loads(body)))] = item_id
                return 200, self.links.setdefault((sim_id, item_id), link)
            case ["api", "simulations", sim_id, "links"]:
                return 200, [link for (owner, _), link in self.links.items() if owner == sim_id]
            case ["api", "simulations", sim_id, "links", link_id] if method == "DELETE":
                self.links = {key: link for key, link in self.links.items() if link["id"] != link_id}
                return 204, None
        return 404, {"title": "Not found"}


GUIDE = """# Does wind help?

[No wind](run:wind=0&seed=3&steps=50)
[Wind](run:wind=2)

[After 50 steps](sweep:wind=0,0.5,2&kind_of=a,b&seeds=2&steps=50&metric=summary.share)
"""


class SeedDemosTests(unittest.TestCase):
    def setUp(self) -> None:
        self.api = FakeApi()
        api = self.api

        class Handler(BaseHTTPRequestHandler):
            def _serve(self) -> None:
                length = int(self.headers.get("Content-Length") or 0)
                status, answer = api.handle(self.command, self.path, self.headers, self.rfile.read(length))
                payload = b"" if answer is None else json.dumps(answer).encode()
                self.send_response(status)
                if answer is not None:
                    self.send_header("Content-Type", "application/json; charset=utf-8")
                self.send_header("Content-Length", str(len(payload)))
                self.end_headers()
                self.wfile.write(payload)

            do_GET = do_POST = do_PUT = do_DELETE = do_PATCH = _serve

            def log_message(self, *args) -> None:
                pass

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        self.url = f"http://127.0.0.1:{self.server.server_address[1]}"
        self.examples = Path(tempfile.mkdtemp())
        (self.examples / "flock.py").write_text(FLOCK)
        (self.examples / "cities.py").write_text(CITIES)
        (self.examples / "town_meeting.py").write_text(TOWN)
        (self.examples / "data").mkdir()
        (self.examples / "data" / "cities.csv").write_text("name,pop\nA,1\n")
        #: The seconds the script would have waited, one item for each wait.
        self.waits: list[float] = []
        seed_demos.Api.sleep = staticmethod(self.waits.append)

    def tearDown(self) -> None:
        self.server.shutdown()
        self.server.server_close()
        seed_demos.Api.sleep = staticmethod(time.sleep)

    def thumbnails(self, **pictures: bytes) -> Path:
        directory = Path(tempfile.mkdtemp())
        for stem, data in pictures.items():
            (directory / f"{stem}.png").write_bytes(data)
        return directory

    def run_script(self, *args: str, workspace: str | None = "demos") -> tuple[int, str, str]:
        out, err = io.StringIO(), io.StringIO()
        chosen = ["--workspace", workspace] if workspace else []
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            code = seed_demos.main(["--url", self.url, *chosen, "--examples", str(self.examples), *args])
        return code, out.getvalue(), err.getvalue()

    def by_name(self) -> dict[str, dict]:
        return {s["name"]: s for s in self.api.simulations.values()}

    def test_publishes_every_example_as_a_public_simulation_with_its_data_files(self) -> None:
        code, out, _ = self.run_script()
        self.assertEqual(code, 0, out)
        sims = self.by_name()
        self.assertEqual(sorted(sims), ["Cities", "Flock"])
        flock = sims["Flock"]
        self.assertTrue(flock["isPublic"])
        self.assertEqual(flock["description"], "Birds that flock. With numpy.")
        self.assertEqual(flock["readme"], "# Flock\n\nBirds that flock.\n\nWith numpy.\n")
        published = [v for v in flock["versions"] if v["isLocked"]]
        self.assertEqual([v["source"] for v in published], [FLOCK])
        cities = next(v for v in sims["Cities"]["versions"] if v["isLocked"])
        self.assertEqual(cities["files"], {"cities.csv": b"name,pop\nA,1\n"})
        self.assertIn("town_meeting: left out", out)

    def test_is_idempotent_and_updates_only_what_changed(self) -> None:
        self.run_script()
        self.api.writes.clear()
        code, out, _ = self.run_script()
        self.assertEqual(code, 0)
        self.assertEqual(self.api.writes, [], "nothing changed, so nothing is written")
        self.assertIn("flock: up to date", out)

        (self.examples / "flock.py").write_text(FLOCK + "import networkx as nx\n")
        (self.examples / "data" / "cities.csv").write_text("name,pop\nA,2\n")
        sim = self.by_name()["Cities"]
        sim["isPublic"] = False
        self.api.writes.clear()
        code, out, _ = self.run_script()
        self.assertEqual(code, 0)
        self.assertEqual(len(self.api.simulations), 2, "matched by name, not created again")
        flock = self.by_name()["Flock"]
        self.assertEqual([v["versionNumber"] for v in flock["versions"] if v["isLocked"]], [1, 2])
        self.assertIn("flock: code updated, published", out)
        self.assertIn("cities: cities.csv uploaded, published, made public", out)
        self.assertTrue(self.by_name()["Cities"]["isPublic"])

    def test_a_data_file_an_example_no_longer_reads_is_deleted_once(self) -> None:
        self.run_script()
        (self.examples / "cities.py").write_text(CITIES.replace("cities.csv", "towns.csv"))
        (self.examples / "data" / "towns.csv").write_text("name,pop\nB,1\n")
        _, out, _ = self.run_script()
        self.assertIn("cities: code updated, towns.csv uploaded, cities.csv deleted, published", out)
        versions = self.by_name()["Cities"]["versions"]
        self.assertEqual([sorted(v["files"]) for v in versions], [["cities.csv"], ["towns.csv"], ["towns.csv"]])
        _, out, _ = self.run_script()
        self.assertIn("cities: up to date", out)

    def test_publishes_into_the_personal_workspace_by_default(self) -> None:
        code, out, err = self.run_script(workspace=None)
        self.assertEqual(code, 0, err)
        self.assertEqual(sorted(self.by_name()), ["Cities", "Flock"])
        self.assertIn("your personal workspace (demos)", err)
        self.assertEqual(len(out.splitlines()), 3, "stdout stays one line per example")

        self.api.workspaces = [w for w in self.api.workspaces if w["kind"] != "Personal"]
        code, _, err = self.run_script(workspace=None)
        self.assertEqual(code, 1)
        self.assertIn("no personal workspace; pass --workspace SLUG (yours: lab (team, viewer))", err)

    def test_a_workspace_the_caller_cant_use_is_answered_with_the_ones_they_can(self) -> None:
        code, _, err = self.run_script(workspace="nope")
        self.assertEqual(code, 1)
        self.assertIn(
            "there's no workspace 'nope' you can use; yours: demos (personal, owner), lab (team, viewer)", err
        )
        self.assertEqual(self.api.writes, [])

        self.api.workspaces = []
        code, _, err = self.run_script(workspace="nope")
        self.assertIn("you are a member of none", err)

    def test_includes_the_llm_examples_when_asked_and_picks_examples(self) -> None:
        code, out, _ = self.run_script("--include-llm", "--only", "town_meeting")
        self.assertEqual(code, 0, out)
        self.assertEqual(sorted(self.by_name()), ["Town meeting"])

    def test_dry_run_changes_nothing(self) -> None:
        code, out, _ = self.run_script("--dry-run")
        self.assertEqual(code, 0)
        self.assertEqual(self.api.simulations, {})
        self.assertIn("flock: would be created and published", out)

    def test_refuses_api_keys_and_reports_problems(self) -> None:
        code, _, err = self.run_script("--token", "chx_abcdefabcdefabcdefabcdef")
        self.assertEqual(code, 1)
        self.assertIn("API key", err)
        self.assertEqual(self.api.writes, [])

        self.api.token = "operator"
        code, _, err = self.run_script()
        self.assertEqual(code, 1)
        self.assertIn("401", err)
        self.assertIn("--token", err)
        code, _, err = self.run_script("--token", "operator")
        self.assertEqual(code, 0, err)

        (self.examples / "data" / "cities.csv").unlink()
        code, _, err = self.run_script("--token", "operator")
        self.assertEqual(code, 1)
        self.assertIn("reads data file 'cities.csv'", err)

    def test_publishes_the_runtimes_examples_with_the_data_file_one_reads(self) -> None:
        # The real examples (the default --examples): at least one reads a data file, so the gallery's data-file filter
        # has a demo, and it is published with that file.
        self.examples = seed_demos.DEFAULT_EXAMPLES
        code, out, err = self.run_script()
        self.assertEqual(code, 0, err)
        stems = sorted(p.stem for p in self.examples.glob("*.py"))
        self.assertEqual(len(out.splitlines()), len(stems), out)
        self.assertIn("llm_town_meeting: left out", out)
        guides = {p.stem for p in seed_demos.DEFAULT_GUIDES.glob("*.md")}
        self.assertLessEqual(guides, set(stems), "each guide belongs to an example")
        self.assertEqual(out.count("guide written"), len(guides - {"llm_town_meeting"}), out)
        self.assertIn("migration: created, cities.csv uploaded, thumbnail set, published", out)
        migration = self.by_name()["Migration between cities (CSV data file)"]
        self.assertTrue(migration["isPublic"])
        published = next(v for v in migration["versions"] if v["isLocked"])
        self.assertEqual(published["files"], {"cities.csv": (self.examples / "data" / "cities.csv").read_bytes()})
        with_files = [s["name"] for s in self.api.simulations.values() if any(v["files"] for v in s["versions"])]
        self.assertEqual(with_files, ["Migration between cities (CSV data file)"])

        self.api.writes.clear()
        code, out, _ = self.run_script()
        self.assertEqual((code, self.api.writes), (0, []), "a second run changes nothing")

    def test_every_example_has_a_thumbnail_the_api_takes(self) -> None:
        # scripts/demo-thumbnails.mjs draws them; run it after adding or changing an example.
        stems = sorted(p.stem for p in seed_demos.DEFAULT_EXAMPLES.glob("*.py"))
        pictures = sorted(p.stem for p in seed_demos.DEFAULT_THUMBNAILS.glob("*.png"))
        self.assertEqual(pictures, stems, "node scripts/demo-thumbnails.mjs draws the missing ones")
        for stem in stems:
            data = (seed_demos.DEFAULT_THUMBNAILS / f"{stem}.png").read_bytes()
            self.assertIsNone(seed_demos.thumbnail_problem(data), stem)
        self.examples = seed_demos.DEFAULT_EXAMPLES
        _, out, _ = self.run_script("--include-llm")
        self.assertIn("llm_town_meeting: created, thumbnail set, published, guide written, 2 started for it", out)
        self.assertTrue(all(s["thumbnail"] for s in self.api.simulations.values()))

    def test_sets_the_thumbnail_when_it_differs(self) -> None:
        pictures = self.thumbnails(flock=png())
        code, out, err = self.run_script("--thumbnails", str(pictures))
        self.assertEqual(code, 0, err)
        self.assertIn("flock: created, thumbnail set, published", out)
        self.assertIn("cities: created, cities.csv uploaded, published", out, "no picture: none set")
        self.assertEqual(self.by_name()["Flock"]["thumbnail"], png())

        self.api.writes.clear()
        self.run_script("--thumbnails", str(pictures))
        self.assertEqual(self.api.writes, [], "the same picture isn't sent again")
        (pictures / "flock.png").write_bytes(png(640, 400))
        code, out, _ = self.run_script("--thumbnails", str(pictures))
        self.assertIn("flock: thumbnail set", out)
        self.assertEqual(self.by_name()["Flock"]["thumbnail"], png(640, 400))

        # Without --thumbnails, examples other than the runtime's have none.
        self.api.writes.clear()
        self.run_script()
        self.assertEqual(self.api.writes, [])

    def test_a_server_without_storage_keeps_no_thumbnail_and_a_rate_limit_is_waited_out(self) -> None:
        pictures = self.thumbnails(flock=png())
        self.api.thumbnail_refusals = [404]
        code, out, err = self.run_script("--thumbnails", str(pictures), "--only", "flock")
        self.assertEqual(code, 0, err)
        self.assertIn("flock: created, no thumbnail (the server has no object storage), published", out)

        self.api.thumbnail_refusals = [429]
        code, out, err = self.run_script("--thumbnails", str(pictures), "--only", "flock")
        self.assertEqual(code, 0, err)
        self.assertIn("flock: thumbnail set", out)
        self.assertIn("rate-limited", err)
        self.assertEqual(self.waits, [60])

        self.api.thumbnail_refusals = [429, 429, 429]
        self.by_name()["Flock"]["thumbnail"] = None
        code, _, err = self.run_script("--thumbnails", str(pictures), "--only", "flock")
        self.assertEqual(code, 1)
        self.assertIn("answered 429", err)

    def test_refuses_a_picture_the_api_wouldnt_take(self) -> None:
        for data, problem in [
            (b"GIF89a" + bytes(40), "it isn't a PNG"),
            (png(1600, 900), "it is 1600 x 900 pixels, over 1280 x 800"),
            (png(filler=bytes(300 * 1024)), "over 262144"),
            (png()[:-12], "it doesn't end with IEND"),
        ]:
            with self.subTest(problem):
                code, _, err = self.run_script("--thumbnails", str(self.thumbnails(flock=data)))
                self.assertEqual(code, 1)
                self.assertIn(problem, err)
        self.assertEqual(self.api.writes, [])

    def with_guide(self, text: str, *args: str) -> tuple[int, str, str]:
        guides = Path(tempfile.mkdtemp())
        (guides / "flock.md").write_text(text)
        examples = seed_demos.DEFAULT_EXAMPLES, seed_demos.DEFAULT_GUIDES
        seed_demos.DEFAULT_EXAMPLES, seed_demos.DEFAULT_GUIDES = self.examples, guides
        try:
            return self.run_script("--only", "flock", *args)
        finally:
            seed_demos.DEFAULT_EXAMPLES, seed_demos.DEFAULT_GUIDES = examples

    def test_a_guide_becomes_the_readme_with_links_to_runs_of_the_published_version(self) -> None:
        code, out, err = self.with_guide(GUIDE)
        self.assertEqual(code, 0, err)
        self.assertIn("flock: created, published, guide written, 3 started for it", out)
        flock = self.by_name()["Flock"]
        calm, windy, sweep = self.api.started.values()
        published = next(v for v in flock["versions"] if v["isLocked"])
        self.assertEqual({item["simulationVersionId"] for item in self.api.started.values()}, {published["id"]})
        self.assertEqual([calm["name"], windy["name"]], ["No wind", "Wind"])
        self.assertEqual((calm["params"]["wind"], calm["seed"], calm["steps"]), (0, 3, 50))
        self.assertEqual((windy["params"]["wind"], windy["seed"], windy["steps"]), (2, 1, 600))
        self.assertEqual(sweep["spec"]["axes"], {"wind": [0, 0.5, 2], "kind_of": ["a", "b"]})
        self.assertEqual(sweep["spec"]["seeds"], [1, 2])
        links = [self.api.links[flock["id"], item["id"]]["id"] for item in (calm, windy, sweep)]
        self.assertEqual(
            flock["readme"],
            "# Does wind help?\n\n"
            f"[No wind](https://chaox.example/shared#{links[0]})\n"
            f"[Wind](https://chaox.example/shared#{links[1]})\n\n"
            f"[After 50 steps](https://chaox.example/shared?metric=summary.share#{links[2]})\n",
        )

        self.api.writes.clear()
        code, out, _ = self.with_guide(GUIDE)
        self.assertEqual((code, self.api.writes), (0, []), "a second run changes nothing")
        self.assertIn("flock: up to date", out)

    def test_a_changed_guide_runs_only_what_is_new_and_switches_off_the_links_it_lost(self) -> None:
        self.with_guide(GUIDE)
        sim_id = self.by_name()["Flock"]["id"]
        calm, windy, sweep = list(self.api.started)
        # Someone else's link, which was never in the guide.
        self.api.links[sim_id, "draft"] = {
            "id": "x",
            "url": "https://chaox.example/shared#x",
            "runId": None,
            "sweepId": None,
        }
        changed = GUIDE.replace("wind=2", "wind=3")
        self.api.writes.clear()
        _, out, _ = self.with_guide(changed, "--dry-run")
        self.assertIn("flock: would be guide written, 1 started for it", out)
        self.assertEqual(self.api.writes, [])
        _, out, _ = self.with_guide(changed)
        self.assertIn("flock: guide written, 1 started for it", out)
        new = next(item for item in self.api.started if item not in (calm, windy, sweep))
        self.assertEqual({item for _, item in self.api.links}, {calm, new, sweep, "draft"})

        # New code is a new version, and the guide shows what that one does.
        (self.examples / "flock.py").write_text(FLOCK + "import networkx as nx\n")
        _, out, _ = self.with_guide(changed)
        self.assertIn("flock: code updated, published, guide written, 3 started for it", out)
        self.assertEqual(len(self.api.links), 4)

    def test_a_guide_whose_run_fails_leaves_the_readme_alone(self) -> None:
        self.api.outcome = {"status": "failed", "error": {"message": "wind is too strong"}}
        code, _, err = self.with_guide(GUIDE)
        self.assertEqual(code, 1)
        self.assertIn("a run of the guide ended as failed: wind is too strong", err)
        self.assertEqual(
            (self.by_name()["Flock"]["readme"], self.api.links), ("# Flock\n\nDescribe your simulation here.\n", {})
        )

    def test_a_guide_that_was_interrupted_goes_on_with_what_is_running(self) -> None:
        self.api.outcome = {"status": "running"}
        with mock.patch.object(demo_guides, "WAIT_SECONDS", 6):
            code, _, err = self.with_guide(GUIDE)
        self.assertEqual((code, len(self.api.started)), (1, 1))
        self.assertIn("a run of the guide is still going; run this again later", err)
        self.api.outcome = {"status": "completed"}
        code, out, err = self.with_guide(GUIDE)
        self.assertEqual(code, 0, err)
        self.assertIn("flock: guide written, 2 started for it", out)
        self.assertEqual([item["name"] for item in self.api.started.values()], ["No wind", "Wind", None])

    def test_says_that_the_token_has_expired(self) -> None:
        claims = base64.urlsafe_b64encode(json.dumps({"exp": 1}).encode()).decode().rstrip("=")
        self.api.token = "another"
        code, _, err = self.run_script("--token", f"e30.{claims}.x")
        self.assertEqual(code, 1)
        self.assertIn("the access token has expired: run this again with a new one", err)
        self.assertFalse(seed_demos.has_expired("operator"))

    def test_a_guides_search_brings_its_number_down(self) -> None:
        self.with_guide("[Best](sweep:wind=0.1..4&tries=40&seeds=3&lowest=summary.error&metric=summary.error)\n")
        [search] = self.api.started.values()
        spec = search["spec"]
        self.assertEqual((spec["mode"], spec["samples"], spec["goal"]), ("search", 40, {"metric": "summary.error"}))
        self.assertEqual(spec["axes"], {"wind": {"from": 0.1, "to": 4}})

    def test_refuses_two_simulations_of_one_name(self) -> None:
        self.run_script()
        self.api.create({"name": "Flock", "sourceCode": "x = 1\n", "isPublic": False})
        code, _, err = self.run_script()
        self.assertEqual(code, 1)
        self.assertIn("2 simulations named 'Flock'", err)


if __name__ == "__main__":
    unittest.main()
