#!/usr/bin/env python3
"""Publish the runtime's examples as public demo simulations in a workspace, through the API.

    python3 scripts/seed-demos.py --url http://localhost:8080 --token TOKEN [--workspace SLUG]

Each example (runtime/examples/*.py) becomes a public simulation named after its docstring's first line, with the
rest of the docstring as its description and readme. The workspace is your personal one unless --workspace names
another (a team's slug); a slug you can't use is answered with the ones you can. Running it again changes only what
differs, so it is safe to run after every upgrade:

- A simulation of that name in the workspace is updated (its code, description and readme); one that doesn't exist
  is created. Two of the same name is an error: rename one.
- An example that reads data files with `cx.data("name")` gets them from the `data/` directory next to it (the CLI's
  default data directory), uploaded when the simulation lacks them or has other bytes. Files it doesn't read are
  deleted from the simulation's draft; published versions keep theirs.
- A new version is published when the code or data files differ from the latest published version, and the
  simulation is made public.
- An example with a guide (scripts/demo-guides/<example>.md) gets it as its readme, with the runs and sweeps it
  shows. They run on the server the first time, about a minute for each guide, and count towards the workspace's usage.
- Its thumbnail is the example's picture in spa/chaox/public/examples/ (the last frame of a run of it, drawn by
  scripts/demo-thumbnails.mjs), set when the simulation's differs; a server without object storage keeps none.
  With --examples, pass --thumbnails for their pictures.

Examples that call the language model (`cx.llm`) are left out unless you pass --include-llm: they run only on the
server, with AI configured, so a visitor running them in the browser would see them fail.

`--token` (or `CHAOX_TOKEN`) is the access token that Accounts gave the operator's account; the script
runs as that person. An API key (`chx_...`) can read and run, but not save or publish.

Uses only the Python standard library.
"""

from __future__ import annotations

import argparse
import ast
import base64
import hashlib
import json
import os
import re
import struct
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from dataclasses import dataclass, field
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from demo_guides import GuideError, fill  # noqa: E402
from example_data import data_files  # noqa: E402

ROOT = Path(__file__).resolve().parent.parent
DEFAULT_EXAMPLES = ROOT / "runtime" / "examples"
DEFAULT_THUMBNAILS = ROOT / "spa" / "chaox" / "public" / "examples"
DEFAULT_GUIDES = ROOT / "scripts" / "demo-guides"
#: What the API takes as a thumbnail (docs/CONTRACTS.md, Thumbnails).
MAX_THUMBNAIL_BYTES = 256 * 1024
MAX_THUMBNAIL_WIDTH = 1280
MAX_THUMBNAIL_HEIGHT = 800
PNG_SIGNATURE = b"\x89PNG\r\n\x1a\n"
#: Tries of a request the API answers 429 (rate-limited) to, a minute apart.
MAX_TRIES = 3
PAGE_SIZE = 100
MAX_NAME = 200
MAX_DESCRIPTION = 1000
LLM_CALL = re.compile(r"\bcx\s*\.\s*llm(?:_batch)?\s*\(")


class SeedError(Exception):
    """Something the operator has to fix; the message says what."""

    def __init__(self, message: str, status: int | None = None) -> None:
        super().__init__(message)
        #: The HTTP status the API answered, when the error is an answer.
        self.status = status


@dataclass
class Example:
    stem: str
    name: str
    #: The docstring after its first line, as written (the readme).
    body: str
    source: str
    data: dict[str, bytes] = field(default_factory=dict)
    #: Its thumbnail, a PNG, when it has one.
    thumbnail: bytes | None = None
    #: The readme it gets instead of the body, with runs and sweeps in it (demo_guides.py).
    guide: str | None = None

    @property
    def description(self) -> str:
        """The body on one line, within the API's limit."""
        text = " ".join(self.body.split())
        return text if len(text) <= MAX_DESCRIPTION else text[: MAX_DESCRIPTION - 1].rstrip() + "…"

    @property
    def readme(self) -> str:
        return f"# {self.name}\n\n{self.body}\n" if self.body else f"# {self.name}\n"


def read_example(path: Path) -> Example:
    """An example's name and description (its docstring), source and the data files it reads."""
    source = path.read_text(encoding="utf-8")
    tree = ast.parse(source)
    docstring = ast.get_docstring(tree) or ""
    title, _, rest = docstring.strip().partition("\n")
    name = (title.strip() or path.stem)[:MAX_NAME]
    data: dict[str, bytes] = {}
    for file_name in data_files(tree):
        file = path.parent / "data" / file_name
        if not file.is_file():
            raise SeedError(f"{path.name} reads data file {file_name!r}, which isn't in {path.parent / 'data'}")
        data[file_name] = file.read_bytes()
    return Example(path.stem, name, rest.strip(), source, data)


def thumbnail_problem(data: bytes) -> str | None:
    """Why the API would refuse this as a thumbnail, or None: a PNG (IHDR first, IEND last) of at most 256 KiB and
    1280 x 800 pixels."""
    if len(data) > MAX_THUMBNAIL_BYTES:
        return f"it is {len(data)} bytes, over {MAX_THUMBNAIL_BYTES}"
    if not data.startswith(PNG_SIGNATURE) or data[12:16] != b"IHDR" or len(data) < 33:
        return "it isn't a PNG"
    width, height = struct.unpack(">II", data[16:24])
    if not (1 <= width <= MAX_THUMBNAIL_WIDTH and 1 <= height <= MAX_THUMBNAIL_HEIGHT):
        return f"it is {width} x {height} pixels, over {MAX_THUMBNAIL_WIDTH} x {MAX_THUMBNAIL_HEIGHT}"
    if data[-8:-4] != b"IEND":
        return "it doesn't end with IEND"
    return None


def read_thumbnail(directory: Path | None, stem: str) -> bytes | None:
    """An example's thumbnail (<stem>.png in the directory), or None when it has none."""
    if directory is None:
        return None
    path = directory / f"{stem}.png"
    if not path.is_file():
        return None
    data = path.read_bytes()
    problem = thumbnail_problem(data)
    if problem:
        raise SeedError(f"{path} can't be a thumbnail: {problem}")
    return data


def read_examples(
    directory: Path, include_llm: bool, only: list[str], thumbnails: Path | None = None, guides: Path | None = None
) -> tuple[list[Example], list[str]]:
    """The examples to publish, by file name, and the stems left out because they need the language model."""
    examples, skipped = [], []
    for path in sorted(directory.glob("*.py")):
        if only and path.stem not in only:
            continue
        example = read_example(path)
        example.thumbnail = read_thumbnail(thumbnails, path.stem)
        if guides is not None and (guide := guides / f"{path.stem}.md").is_file():
            example.guide = guide.read_text(encoding="utf-8")
        if LLM_CALL.search(example.source) and not include_llm:
            skipped.append(path.stem)
            continue
        examples.append(example)
    missing = sorted(set(only) - {e.stem for e in examples} - set(skipped))
    if missing:
        raise SeedError(f"no such example: {', '.join(missing)}")
    names = [e.name for e in examples]
    duplicates = sorted({n for n in names if names.count(n) > 1})
    if duplicates:
        raise SeedError(f"two examples have the same title: {', '.join(duplicates)}")
    return examples, skipped


def has_expired(token: str | None) -> bool:
    """Whether an access token (a JWT) is past its end. The API then answers as it does to a visitor."""
    try:
        claims = (token or "").split(".")[1]
        return json.loads(base64.urlsafe_b64decode(claims + "=" * (-len(claims) % 4)))["exp"] <= time.time()
    except (IndexError, KeyError, TypeError, ValueError):
        return False


class Api:
    """The few routes the script needs, with the operator's token."""

    def __init__(self, base: str, token: str | None, dry_run: bool) -> None:
        self.base = base.rstrip("/")
        self.token = token
        self.dry_run = dry_run
        self.writes = 0

    #: Waits between tries (replaced in tests).
    sleep = staticmethod(time.sleep)

    def request(
        self,
        method: str,
        path: str,
        body: object = None,
        raw: bytes | None = None,
        content_type: str = "application/octet-stream",
    ) -> object:
        for tries in range(1, MAX_TRIES + 1):
            try:
                return self._request(method, path, body, raw, content_type)
            except SeedError as error:
                if error.status != 429 or tries == MAX_TRIES:
                    raise
                print(f"seed-demos: {method} {path} was rate-limited; trying again in a minute", file=sys.stderr)
                self.sleep(60)
        raise AssertionError("unreachable")

    def _request(self, method: str, path: str, body: object, raw: bytes | None, content_type: str) -> object:
        if method != "GET":
            self.writes += 1
            if self.dry_run:
                return None
        headers = {"Accept": "application/json"}
        if self.token:
            headers["Authorization"] = f"Bearer {self.token}"
        data = None
        if raw is not None:
            data = raw
            headers["Content-Type"] = content_type
        elif body is not None:
            data = json.dumps(body).encode()
            headers["Content-Type"] = "application/json"
        request = urllib.request.Request(self.base + path, data=data, method=method, headers=headers)
        try:
            with urllib.request.urlopen(request, timeout=120) as response:
                text = response.read().decode() or "null"
                return (
                    json.loads(text)
                    if response.headers.get_content_type() in ("application/json", "application/problem+json")
                    else None
                )
        except urllib.error.HTTPError as error:
            detail = error.read().decode(errors="replace")
            try:
                problem = json.loads(detail)
                detail = problem.get("detail") or problem.get("message") or problem.get("title") or detail
            except ValueError:
                pass
            hint = ""
            if error.code in (401, 403, 404) and has_expired(self.token):
                hint = " (the access token has expired: run this again with a new one, and it goes on from here)"
            elif error.code == 401:
                hint = " (sign-in needed: pass --token or set CHAOX_TOKEN)"
            elif error.code == 403 and "insufficient" in detail.lower() + error.headers.get("WWW-Authenticate", ""):
                hint = " (an API key can't publish; use the access token of a signed-in person)"
            raise SeedError(f"{method} {path} answered {error.code}: {detail}{hint}", error.code) from None
        except urllib.error.URLError as error:
            raise SeedError(f"{self.base} can't be reached: {error.reason}") from None

    def get(self, path: str) -> object:
        return self.request("GET", path)


def my_workspaces(api: Api) -> list[dict]:
    """The workspaces the caller is a member of (personal first)."""
    items = api.get("/api/workspaces")
    assert isinstance(items, list)
    return items


def describe_workspaces(workspaces: list[dict]) -> str:
    """The caller's workspaces as `slug (kind, role)`, for messages."""
    if not workspaces:
        return "you are a member of none"
    listed = ", ".join(
        f"{w['slug']} ({str(w.get('kind', '')).lower()}, {str(w.get('role', '')).lower()})" for w in workspaces
    )
    return f"yours: {listed}"


def personal_workspace(api: Api) -> str:
    """The slug of the caller's personal workspace."""
    workspaces = my_workspaces(api)
    personal = [w for w in workspaces if w.get("kind") == "Personal"]
    if not personal:
        raise SeedError(f"you have no personal workspace; pass --workspace SLUG ({describe_workspaces(workspaces)})")
    return personal[0]["slug"]


def workspace_simulations(api: Api, workspace: str) -> dict[str, list[dict]]:
    """The workspace's simulations by name (every page)."""
    by_name: dict[str, list[dict]] = {}
    after = ""
    slug = urllib.parse.quote(workspace, safe="")
    while True:
        try:
            page = api.get(f"/api/workspaces/{slug}/simulations?limit={PAGE_SIZE}{after}")
        except SeedError as error:
            if error.status != 404:
                raise
            raise SeedError(
                f"there's no workspace {workspace!r} you can use; {describe_workspaces(my_workspaces(api))}"
            ) from None
        assert isinstance(page, dict)
        for item in page["items"]:
            by_name.setdefault(item["name"], []).append(item)
        if not page["nextCursor"]:
            return by_name
        after = f"&cursor={urllib.parse.quote(page['nextCursor'], safe='')}"


def sha256(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def seed(api: Api, workspace: str, example: Example, existing: dict[str, list[dict]]) -> str:
    """Publishes one example; returns what was done, in words."""
    done: list[str] = []
    matches = existing.get(example.name, [])
    if len(matches) > 1:
        raise SeedError(f"the workspace has {len(matches)} simulations named {example.name!r}; rename all but one")
    slug = urllib.parse.quote(workspace, safe="")
    if not matches:
        created = api.request(
            "POST",
            f"/api/workspaces/{slug}/simulations",
            {
                "name": example.name,
                "description": example.description or None,
                "sourceCode": example.source,
                "isPublic": True,
            },
        )
        if api.dry_run:
            return "would be created and published"
        assert isinstance(created, dict)
        sim_id = created["id"]
        done.append("created")
    else:
        sim_id = matches[0]["id"]

    detail = api.get(f"/api/simulations/{sim_id}")
    assert isinstance(detail, dict)
    if detail["currentSourceCode"] != example.source:
        api.request("PUT", f"/api/simulations/{sim_id}/current", {"sourceCode": example.source})
        done.append("code updated")
    if (detail.get("description") or "") != example.description:
        api.request(
            "PUT", f"/api/simulations/{sim_id}/info", {"name": example.name, "description": example.description or None}
        )
        done.append("description updated")
    if example.guide is None and (detail.get("readme") or "") != example.readme:
        api.request("PUT", f"/api/simulations/{sim_id}/readme", {"readme": example.readme})
        if "created" not in done:
            done.append("readme updated")

    current = {f["name"]: f["sha256"] for f in editable_files(detail)}
    for name, data in example.data.items():
        if current.get(name) != sha256(data):
            api.request("PUT", f"/api/simulations/{sim_id}/data/{urllib.parse.quote(name)}", raw=data)
            done.append(f"{name} uploaded")
    for name in sorted(current.keys() - example.data.keys()):
        api.request("DELETE", f"/api/simulations/{sim_id}/data/{urllib.parse.quote(name)}")
        done.append(f"{name} deleted")

    picture = (detail.get("thumbnail") or {}).get("sha256")
    if example.thumbnail is not None and picture != sha256(example.thumbnail):
        try:
            api.request("PUT", f"/api/simulations/{sim_id}/thumbnail", raw=example.thumbnail, content_type="image/png")
            picture = sha256(example.thumbnail)
            done.append("thumbnail set")
        except SeedError as error:
            if error.status != 404:
                raise
            done.append("no thumbnail (the server has no object storage)")

    published = [v for v in detail["versions"] if v["isLocked"]]
    wanted_files = {name: sha256(data) for name, data in example.data.items()}
    if published:
        latest = max(published, key=lambda v: v["versionNumber"])
        version = api.get(f"/api/simulations/{sim_id}/versions/{latest['id']}")
        assert isinstance(version, dict)
        files = {f["name"]: f["sha256"] for f in version.get("dataFiles", [])}
        stale = version["sourceCode"] != example.source or files != wanted_files
    else:
        stale = True
    # Opening it to everyone keeps the picture only when the request names it.
    audience = {"isPublic": True, "thumbnail": picture}
    if stale:
        api.request("POST", f"/api/simulations/{sim_id}/versions", audience)
        done.append("published")
    elif not detail["isPublic"]:
        api.request("PUT", f"/api/simulations/{sim_id}/visibility", audience)
    if not detail["isPublic"]:
        done.append("made public")
    if example.guide is not None:
        done += seed_guide(api, sim_id, example.guide, stale)
    if api.dry_run and done:
        return "would be " + ", ".join(done)
    return ", ".join(done) or "up to date"


def seed_guide(api: Api, sim_id: str, guide: str, new_version: bool) -> list[str]:
    """Makes the guide the readme, with runs of the version just published; returns what was done, in words."""
    detail = api.get(f"/api/simulations/{sim_id}")
    assert isinstance(detail, dict)
    before = detail.get("readme") or ""
    if api.dry_run and new_version:
        return ["guide written"]
    latest = max((v for v in detail["versions"] if v["isLocked"]), key=lambda v: v["versionNumber"])
    try:
        readme, started = fill(api, sim_id, latest, guide, api.sleep)
    except GuideError as error:
        raise SeedError(str(error)) from None
    if readme == before:
        return []
    api.request("PUT", f"/api/simulations/{sim_id}/readme", {"readme": readme})
    # The guide was the only page with the links it no longer has.
    links = api.get(f"/api/simulations/{sim_id}/links")
    assert isinstance(links, list)
    for link in links:
        key = link["url"].partition("#")[2]
        if key in before and key not in readme:
            api.request("DELETE", f"/api/simulations/{sim_id}/links/{link['id']}")
    return [f"guide written, {started} started for it" if started else "guide written"]


def editable_files(detail: dict) -> list[dict]:
    """The data files of the simulation's editable version (from its detail)."""
    editable = [v for v in detail["versions"] if not v["isLocked"]]
    return editable[-1].get("dataFiles", []) if editable else []


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument("--url", required=True, help="the app's address, e.g. http://localhost:8080")
    parser.add_argument(
        "--workspace", help="the slug of the workspace to publish into (default: your personal workspace)"
    )
    parser.add_argument(
        "--token", default=os.environ.get("CHAOX_TOKEN"), help="the operator's access token (default $CHAOX_TOKEN)"
    )
    parser.add_argument(
        "--examples", type=Path, default=DEFAULT_EXAMPLES, help="the examples' directory (default runtime/examples)"
    )
    parser.add_argument(
        "--only",
        action="append",
        default=[],
        metavar="STEM",
        help="only this example (file name without .py); repeatable",
    )
    parser.add_argument(
        "--include-llm", action="store_true", help="publish the examples that call the language model too"
    )
    parser.add_argument(
        "--thumbnails",
        type=Path,
        help="the examples' thumbnails, <stem>.png (default spa/chaox/public/examples for the default examples)",
    )
    parser.add_argument("--dry-run", action="store_true", help="say what would change, change nothing")
    args = parser.parse_args(argv)

    try:
        if args.token and args.token.startswith("chx_"):
            raise SeedError(
                "an API key (chx_...) can read and run, but not save or publish; "
                "use the access token of a signed-in person"
            )
        thumbnails = args.thumbnails
        if thumbnails is None and args.examples.resolve() == DEFAULT_EXAMPLES.resolve():
            thumbnails = DEFAULT_THUMBNAILS
        guides = DEFAULT_GUIDES if args.examples.resolve() == DEFAULT_EXAMPLES.resolve() else None
        examples, skipped = read_examples(args.examples, args.include_llm, args.only, thumbnails, guides)
        if not examples:
            raise SeedError(f"no examples in {args.examples}")
        api = Api(args.url, args.token, args.dry_run)
        workspace = args.workspace
        if not workspace:
            workspace = personal_workspace(api)
            print(f"seed-demos: publishing into your personal workspace ({workspace})", file=sys.stderr)
        existing = workspace_simulations(api, workspace)
        for example in examples:
            print(f"{example.stem}: {seed(api, workspace, example, existing)}")
        for stem in skipped:
            print(f"{stem}: left out (calls the language model; --include-llm publishes it)")
    except SeedError as error:
        print(f"seed-demos: {error}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
