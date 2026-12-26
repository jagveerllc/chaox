"""``chaox view``: replay recordings on this machine in the browser, served read-only from 127.0.0.1.

``chaox view runs/a`` serves one run; ``chaox view .chaox`` (or any directory of runs) serves a list of the runs
found below it, each linking to its player. The player is the page ``chaox mcp`` shows agent hosts
(``chaox/mcp/player.html``, built from sandbox/), opened as a page of its own: it runs no Python and reads the
run's files as it needs them, a frame chunk at a time.

What keeps it private and read-only:

- It listens on 127.0.0.1 only, on a random free port unless ``--port`` says otherwise, and every URL starts with
  a random token: other users of this machine and pages from other sites can't guess one. The browser is
  opened through a redirect file only this user can read, so the token isn't on a command line either.
- Requests must name this server as ``Host`` (127.0.0.1 or localhost with its port), which stops DNS
  rebinding, and only GET and HEAD are answered.
- Only the files of a recording (C4: run.json, sim.py, metrics.csv, logs.jsonl, llm.jsonl, frames/NNNNNN.cxf.gz) of runs
  found below the directory are served, and nothing is read through a symbolic link (runs are written by the
  code they ran): each directory on the way is opened relative to its parent, refusing links.
- Every response has a sandboxing Content-Security-Policy, so the pages get an opaque origin (no cookies or
  storage), the player runs only its own inline script (by hash), the list runs none, and a file opened on its
  own never runs as a page.

``chaox view --watch SIM.py`` serves the runs of a ``_watch.Watcher`` the same way: ``/<token>/`` goes to the newest
run, and ``/<token>/watch.json`` (which run is the newest, whether one is going, why the last save didn't run) is what
the player page polls to follow it. Nothing a request sends changes anything.
"""

from __future__ import annotations

import base64
import contextlib
import hashlib
import hmac
import html
import json
import os
import re
import secrets
import socket
import socketserver
import stat
import sys
import tempfile
import threading
import time
import webbrowser
from collections.abc import Iterator
from dataclasses import dataclass
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from importlib.resources import files
from pathlib import Path
from typing import Any, BinaryIO

from ._recording import RECORDING_FILE
from ._values import show

__all__ = ["PortError", "ViewServer", "find_runs", "serve"]

# A directory name a run id can carry (`chaox run` and `chaox mcp` name runs so; .chaox is one too), but not
# "." or "..".
SEGMENT = re.compile(r"^(?!\.{1,2}$)[A-Za-z0-9._-]{1,128}$")
# Directories never looked into for runs.
SKIP = frozenset(
    {
        "frames",
        "__pycache__",
        "node_modules",
        ".git",
        ".hg",
        ".venv",
        "venv",
        ".tox",
        ".mypy_cache",
        ".pytest_cache",
        ".ruff_cache",
    }
)
# The characters a request path may have at all: run ids, C4 paths and the token. Nothing is percent-decoded.
REQUEST_PATH = re.compile(r"^/[A-Za-z0-9._/-]*$")
# How far below the directory runs are looked for (.chaox/runs/<id> is three levels below a project), and caps.
MAX_DEPTH = 4
MAX_RUNS = 2000
MAX_DIRECTORIES = 20_000
MAX_RUN_JSON_BYTES = 4 * 1024 * 1024
# A request for a run the index doesn't know rescans the directory, at most this often.
RESCAN_SECONDS = 1.0

TYPES = {
    "run.json": "application/json",
    "metrics.csv": "text/csv; charset=utf-8",
    "logs.jsonl": "text/plain; charset=utf-8",
    "llm.jsonl": "application/x-ndjson",
    "sim.py": "text/plain; charset=utf-8",
}
CHUNK_TYPE = "application/gzip"

COMMON_HEADERS = {
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    "Cache-Control": "no-store",
    "Cross-Origin-Opener-Policy": "same-origin",
}
FILE_CSP = "sandbox; default-src 'none'; frame-ancestors 'none'"
LIST_CSP = (
    "sandbox; default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; "
    "frame-ancestors 'none'"
)


def _player_csp(script_hash: str) -> str:
    # 'self' is the server's own origin (in a sandboxed page too): the player fetches the run's files from it.
    return (
        f"sandbox allow-scripts; default-src 'none'; script-src '{script_hash}'; style-src 'unsafe-inline'; "
        "img-src data: blob:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"
    )


def player_page() -> tuple[str, str]:
    """The player page (chaox/mcp/player.html) and its inline script's CSP hash (``sha256-...``)."""
    text = (files("chaox") / "mcp" / "player.html").read_text(encoding="utf-8")
    start = text.index("<script>") + len("<script>")
    end = text.index("</script>", start)
    digest = hashlib.sha256(text[start:end].encode("utf-8")).digest()
    return text, "sha256-" + base64.b64encode(digest).decode("ascii")


# --- Reading the directory without following links ---


def _is_link(info: os.stat_result) -> bool:
    if stat.S_ISLNK(info.st_mode):
        return True
    # A Windows junction or another reparse point is a link too.
    return bool(getattr(info, "st_file_attributes", 0) & getattr(stat, "FILE_ATTRIBUTE_REPARSE_POINT", 0))


_DIR_FD = os.open in os.supports_dir_fd and hasattr(os, "O_NOFOLLOW") and hasattr(os, "O_DIRECTORY")


def open_below(root: Path, parts: list[str]) -> BinaryIO | None:
    """The regular file ``root/parts...`` opened for reading, or None when it is missing, isn't a regular file,
    or any part of the way is a symbolic link (``root`` itself was resolved when the server started)."""
    try:
        if _DIR_FD:
            fd = os.open(root, os.O_RDONLY | os.O_DIRECTORY)
            try:
                for part in parts[:-1]:
                    child = os.open(part, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=fd)
                    os.close(fd)
                    fd = child
                # O_NONBLOCK: a FIFO in a file's place doesn't hang the open.
                handle = os.open(parts[-1], os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=fd)
            finally:
                os.close(fd)
        else:  # Windows: check each part, then open
            path = root
            for part in parts:
                path = path / part
                if _is_link(os.lstat(path)):
                    return None
            handle = os.open(path, os.O_RDONLY | getattr(os, "O_BINARY", 0))
    except (OSError, ValueError):
        return None
    if not stat.S_ISREG(os.fstat(handle).st_mode):
        os.close(handle)
        return None
    return os.fdopen(handle, "rb")


def _is_run(directory: Path) -> bool:
    try:
        info = os.lstat(directory / "run.json")
    except OSError:
        return False
    return stat.S_ISREG(info.st_mode)


def find_runs(root: Path) -> tuple[list[str], int]:
    """The runs below ``root`` (directories with a run.json, at most MAX_DEPTH levels down, never through a
    link), as ids: their paths relative to root, with "/". Also how many directories were left out because a
    name on the way isn't one a URL can carry (or past the caps)."""
    runs: list[str] = []
    skipped = 0
    visited = 0
    pending: list[tuple[Path, list[str]]] = [(root, [])]
    while pending:
        directory, parts = pending.pop()
        visited += 1
        if visited > MAX_DIRECTORIES:
            skipped += 1
            break
        try:
            entries = sorted(os.scandir(directory), key=lambda entry: entry.name)
        except OSError:
            continue
        for entry in entries:
            try:
                if not entry.is_dir(follow_symlinks=False) or _is_link(entry.stat(follow_symlinks=False)):
                    continue
            except OSError:
                continue
            if entry.name in SKIP:
                continue
            if not SEGMENT.match(entry.name):
                if _is_run(Path(entry.path)):
                    skipped += 1
                continue
            path = Path(entry.path)
            if _is_run(path):
                runs.append("/".join([*parts, entry.name]))
            elif len(parts) + 1 < MAX_DEPTH:
                pending.append((path, [*parts, entry.name]))
    runs.sort()
    if len(runs) > MAX_RUNS:
        skipped += len(runs) - MAX_RUNS
        runs = runs[-MAX_RUNS:]
    return runs, skipped


def read_manifest(root: Path, run_id: str) -> dict[str, Any] | None:
    """A run's run.json (for the list), or None when it can't be read."""
    handle = open_below(root, [*_parts(run_id), "run.json"])
    if handle is None:
        return None
    with handle:
        data = handle.read(MAX_RUN_JSON_BYTES + 1)
    if len(data) > MAX_RUN_JSON_BYTES:
        return None
    try:
        value = json.loads(data.decode("utf-8"))
    except (ValueError, RecursionError):
        return None
    return value if isinstance(value, dict) else None


def _parts(run_id: str) -> list[str]:
    return run_id.split("/") if run_id else []


# --- The pages ---


def _pairs(value: Any, count: int = 6) -> str:
    if not isinstance(value, dict):
        return ""
    items = [f"{show(k, 40)}={show(v, 40)}" for k, v in list(value.items())[:count]]
    if len(value) > count:
        items.append(f"+{len(value) - count}")
    return ", ".join(items)


LIST_STYLE = """
:root { color-scheme: dark light; --bg: #0f0e14; --fg: #e8e6f0; --muted: #a09cb0; --line: #2c2938; --accent: #a78bfa;
  --ok: #4ade80; --bad: #f87171; --warn: #fbbf24; }
@media (prefers-color-scheme: light) { :root { --bg: #ffffff; --fg: #1f1d27; --muted: #5f5b6e; --line: #dddbe5;
  --accent: #7c3aed; --ok: #15803d; --bad: #b91c1c; --warn: #a16207; } }
body { margin: 0; background: var(--bg); color: var(--fg);
  font: 14px/1.45 Inter, system-ui, -apple-system, "Segoe UI", sans-serif; }
main { max-width: 1200px; margin: 0 auto; padding: 24px 16px; }
h1 { font-size: 18px; margin: 0 0 4px; }
p { color: var(--muted); margin: 0 0 16px; overflow-wrap: anywhere; }
table { border-collapse: collapse; width: 100%; }
th, td { text-align: left; padding: 6px 10px 6px 0; border-bottom: 1px solid var(--line); vertical-align: top; }
th { color: var(--muted); font-weight: 600; font-size: 12px; }
td.num, .mono { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12px;
  font-variant-numeric: tabular-nums; }
a { color: var(--accent); text-decoration: none; } a:hover { text-decoration: underline; }
.completed { color: var(--ok); } .failed { color: var(--bad); } .time_limit { color: var(--warn); }
"""


def list_page(root: Path, runs: list[str], skipped: int, token: str) -> str:
    rows = []
    entries = []
    for run_id in runs:
        manifest = read_manifest(root, run_id) or {}
        entries.append((str(manifest.get("started_at") or ""), run_id, manifest))
    entries.sort(key=lambda item: (item[0], item[1]), reverse=True)
    for _, run_id, manifest in entries:
        status = manifest.get("status") if isinstance(manifest.get("status"), str) else "unreadable"
        steps = manifest.get("steps_completed"), manifest.get("steps")
        step_text = f"{show(steps[0])} / {show(steps[1])}" if steps != (None, None) else ""
        duration = manifest.get("duration_seconds")
        rows.append(
            "<tr>"
            f'<td><a href="/{token}/r/{html.escape(run_id)}/">{html.escape(run_id)}</a></td>'
            f"<td>{html.escape(show(manifest.get('filename') or '', 200))}</td>"
            f'<td class="{html.escape(status if SEGMENT.match(status) else "")}">{html.escape(status)}</td>'
            f'<td class="num">{html.escape(step_text)}</td>'
            f'<td class="num">{html.escape(show(manifest.get("started_at") or ""))}</td>'
            f'<td class="num">{html.escape(f"{duration:.1f} s" if isinstance(duration, int | float) else "")}</td>'
            f'<td class="mono">{html.escape(_pairs(manifest.get("params")))}</td>'
            f'<td class="mono">{html.escape(_pairs(manifest.get("summary")))}</td>'
            "</tr>"
        )
    count = f"{len(runs)} run{'' if len(runs) == 1 else 's'}"
    if skipped:
        count += f" ({skipped} more left out: names a URL can't carry, or past {MAX_RUNS} runs)"
    if not runs:
        body = "<p>No runs here yet. A run appears once it has finished (it has a run.json); reload to look again.</p>"
    else:
        body = (
            "<table><thead><tr><th>Run</th><th>File</th><th>Status</th><th>Steps</th><th>Started (UTC)</th>"
            "<th>Duration</th><th>Params</th><th>Summary</th></tr></thead><tbody>" + "".join(rows) + "</tbody></table>"
        )
    return (
        '<!doctype html>\n<html lang="en"><head><meta charset="utf-8">'
        '<meta name="viewport" content="width=device-width, initial-scale=1">'
        f"<title>Chaox runs</title><style>{LIST_STYLE}</style></head><body><main>"
        f"<h1>Chaox runs</h1><p>{html.escape(str(root))} · {html.escape(count)} · read-only</p>{body}"
        "</main></body></html>\n"
    )


def view_page(template: str, run_id: str, root: Path, back: str | None, watch: dict[str, Any] | None = None) -> str:
    """The player page with what it needs to show one run of this server (read by src/mcp-app.ts). ``watch``
    ({url, run, file, path}) makes it follow the newest run of ``chaox view --watch``."""
    directory = root.joinpath(*_parts(run_id))
    config: dict[str, Any] = {"run": run_id or root.name, "dir": str(directory), "list": back}
    if watch is not None:
        config["watch"] = watch
        if run_id.isdigit():
            config["run"] = f"{watch['file']} · run {int(run_id)}"
    meta = f'<meta name="chaox-view" content="{html.escape(json.dumps(config, ensure_ascii=False), quote=True)}">'
    marker = '<meta charset="utf-8">'
    if marker not in template:
        raise RuntimeError("chaox/mcp/player.html has no <meta charset> to add the view's settings after")
    return template.replace(marker, marker + meta, 1)


# --- The server ---


class PortError(OSError):
    """The port can't be listened on (in use, or not allowed)."""


@dataclass
class _Response:
    status: int
    headers: dict[str, str]
    body: bytes | BinaryIO | None = None
    length: int = 0


class ViewServer(ThreadingHTTPServer):
    """Serves the runs below ``root`` (a run directory itself, or a directory of runs) read-only."""

    daemon_threads = True
    # On Windows, SO_REUSEADDR would let another program bind the same port and take the browser's requests.
    allow_reuse_address = sys.platform != "win32"

    def __init__(self, root: Path, port: int = 0, watch: Any = None):
        self.root = root
        self.token = secrets.token_urlsafe(32)
        # A _watch.Watcher whose runs (in root) this serves, following the newest.
        self.watch = watch
        self.single = watch is None and _is_run(root)
        self.template, self.script_hash = player_page()
        self._lock = threading.Lock()
        self._runs: set[str] = set()
        self._skipped = 0
        self._scanned_at = 0.0
        if not self.single:
            self.rescan()
        try:
            super().__init__(("127.0.0.1", port), _Handler)
        except OSError as exc:
            raise PortError(f"can't listen on 127.0.0.1:{port}: {exc.strerror or exc}") from None

    def server_bind(self) -> None:
        if sys.platform == "win32" and hasattr(socket, "SO_EXCLUSIVEADDRUSE"):
            self.socket.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
        # Not HTTPServer's own, which looks the host name up (slow where reverse DNS is).
        socketserver.TCPServer.server_bind(self)
        self.server_name, self.server_port = "127.0.0.1", self.server_address[1]

    @property
    def url(self) -> str:
        return f"http://127.0.0.1:{self.server_address[1]}/{self.token}/"

    def rescan(self) -> list[str]:
        runs, skipped = find_runs(self.root)
        with self._lock:
            self._runs, self._skipped, self._scanned_at = set(runs), skipped, time.monotonic()
        return runs

    def known(self, run_id: str) -> bool:
        with self._lock:
            if run_id in self._runs:
                return True
            stale = time.monotonic() - self._scanned_at >= RESCAN_SECONDS
        if self.watch is not None and run_id == self.watch.state()["run"]:
            stale = True  # the watcher's newest run is there now, however recent the last scan
        return stale and run_id in self.rescan()

    def respond(self, method: str, raw_path: str, host: str | None, origin: str | None) -> _Response:
        port = self.server_address[1]
        if host not in (f"127.0.0.1:{port}", f"localhost:{port}"):
            return _plain(HTTPStatus.FORBIDDEN, "This server answers only to 127.0.0.1 and localhost.")
        if method not in ("GET", "HEAD"):
            return _plain(HTTPStatus.METHOD_NOT_ALLOWED, "Read-only.", {"Allow": "GET, HEAD"})
        path = raw_path.split("?", 1)[0].split("#", 1)[0]
        if not REQUEST_PATH.match(path):
            return _not_found()
        segments = path.split("/")[1:]
        if not segments or not hmac.compare_digest(segments[0].encode(), self.token.encode()):
            return _not_found()
        rest = segments[1:]
        if not rest:
            return _Response(HTTPStatus.MOVED_PERMANENTLY, {"Location": f"/{self.token}/", "Content-Length": "0"})
        if any(part in ("", ".", "..") for part in rest[:-1]):
            return _not_found()
        if self.single:
            return self._run_request("", rest, origin, back=None)
        if self.watch is not None and rest in ([""], ["watch.json"]):
            return self._watch_request(rest[0], origin)
        if rest == [""]:
            runs = self.rescan()
            with self._lock:
                skipped = self._skipped
            return _page(list_page(self.root, runs, skipped, self.token), LIST_CSP)
        if rest[0] != "r" or len(rest) < 2:
            return _not_found()
        rest = rest[1:]
        if rest[-1] == "":
            run_parts, file_parts = rest[:-1], [""]
        elif len(rest) >= 3 and RECORDING_FILE.match("/".join(rest[-2:])):
            run_parts, file_parts = rest[:-2], rest[-2:]
        else:
            run_parts, file_parts = rest[:-1], rest[-1:]
        if not run_parts or not all(SEGMENT.match(part) for part in run_parts):
            return _not_found()
        run_id = "/".join(run_parts)
        if not self.known(run_id):
            return _not_found()
        return self._run_request(run_id, file_parts, origin, back=None if self.watch else f"/{self.token}/")

    def _watch_config(self, run_id: str | None) -> dict[str, Any]:
        sim = self.watch.sim
        return {"url": f"/{self.token}/watch.json", "run": run_id, "file": sim.name, "path": str(sim)}

    def _watch_request(self, name: str, origin: str | None) -> _Response:
        """``chaox view --watch``: the newest run's page (or a page that waits for the first), and watch.json."""
        state = self.watch.state()
        latest = state["run"] if state["run"] and self.known(state["run"]) else None
        if name == "watch.json":
            page = f"/{self.token}/r/{latest}/" if latest else None
            body = json.dumps({**state, "run": latest, "page": page}, ensure_ascii=False).encode("utf-8")
            headers = {"Content-Type": "application/json", "Content-Security-Policy": FILE_CSP, "Vary": "Origin"}
            if origin == "null":  # the player page's opaque origin
                headers["Access-Control-Allow-Origin"] = "null"
            headers["Content-Length"] = str(len(body))
            return _Response(HTTPStatus.OK, headers, body, len(body))
        if latest:
            return _Response(HTTPStatus.FOUND, {"Location": f"/{self.token}/r/{latest}/", "Content-Length": "0"})
        page = view_page(self.template, "", self.root, None, self._watch_config(None))
        return _page(page, _player_csp(self.script_hash))

    def _run_request(self, run_id: str, file_parts: list[str], origin: str | None, back: str | None) -> _Response:
        if file_parts == [""]:
            watch = self._watch_config(run_id) if self.watch is not None else None
            return _page(view_page(self.template, run_id, self.root, back, watch), _player_csp(self.script_hash))
        name = "/".join(file_parts)
        if not RECORDING_FILE.match(name):
            return _not_found()
        handle = open_below(self.root, [*_parts(run_id), *file_parts])
        if handle is None:
            return _not_found()
        headers = {
            "Content-Type": TYPES.get(name, CHUNK_TYPE),
            "Content-Security-Policy": FILE_CSP,
        }
        # The player page has an opaque origin (its CSP sandboxes it), so its fetches arrive with Origin: null.
        if origin == "null":
            headers["Access-Control-Allow-Origin"] = "null"
        headers["Vary"] = "Origin"
        length = os.fstat(handle.fileno()).st_size
        headers["Content-Length"] = str(length)
        return _Response(HTTPStatus.OK, headers, handle, length)


def _plain(status: int, text: str, extra: dict[str, str] | None = None) -> _Response:
    body = (text + "\n").encode("utf-8")
    headers = {"Content-Type": "text/plain; charset=utf-8", "Content-Security-Policy": FILE_CSP, **(extra or {})}
    headers["Content-Length"] = str(len(body))
    return _Response(status, headers, body, len(body))


def _not_found() -> _Response:
    return _plain(HTTPStatus.NOT_FOUND, "Not found.")


def _page(text: str, csp: str) -> _Response:
    body = text.encode("utf-8")
    headers = {
        "Content-Type": "text/html; charset=utf-8",
        "Content-Security-Policy": csp,
        "Content-Length": str(len(body)),
    }
    return _Response(HTTPStatus.OK, headers, body, len(body))


class _Handler(BaseHTTPRequestHandler):
    server: ViewServer
    server_version = "chaox-view"
    sys_version = ""
    protocol_version = "HTTP/1.1"

    def _handle(self) -> None:
        response = self.server.respond(self.command, self.path, self.headers.get("Host"), self.headers.get("Origin"))
        self.send_response(response.status)
        for name, value in {**COMMON_HEADERS, **response.headers}.items():
            self.send_header(name, value)
        self.end_headers()
        body = response.body
        try:
            if self.command == "HEAD" or body is None:
                return
            if isinstance(body, bytes):
                self.wfile.write(body)
                return
            remaining = response.length
            while remaining > 0:
                chunk = body.read(min(remaining, 1024 * 1024))
                if not chunk:  # the file shrank while being sent: end the connection
                    self.close_connection = True
                    break
                self.wfile.write(chunk)
                remaining -= len(chunk)
        except (BrokenPipeError, ConnectionResetError):
            self.close_connection = True
        finally:
            if body is not None and not isinstance(body, bytes):
                body.close()

    # Methods other than GET and HEAD get 405 (others still, the server's own 501).
    do_GET = do_HEAD = do_POST = do_PUT = do_PATCH = do_DELETE = do_OPTIONS = _handle

    def version_string(self) -> str:
        return self.server_version

    def log_message(self, format: str, *args: Any) -> None:
        pass  # quiet: request lines carry the token


@contextlib.contextmanager
def _redirect_file(url: str) -> Iterator[str]:
    """A page only this user can read that sends the browser on to ``url``, as a file: URL, so the token is
    never on a command line (the process that opens the browser shows its arguments to everyone)."""
    directory = tempfile.mkdtemp(prefix="chaox-view-")
    path = Path(directory) / "open.html"
    try:
        target = html.escape(url, quote=True)
        fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            handle.write(
                f'<!doctype html><meta charset="utf-8"><meta http-equiv="refresh" content="0;url={target}">'
                f'<title>Chaox</title><p><a href="{target}">Open the Chaox viewer</a></p>\n'
            )
        yield path.as_uri()
    finally:
        with contextlib.suppress(OSError):
            path.unlink()
            os.rmdir(directory)


def serve(root: Path, port: int = 0, open_browser: bool = True, watch: Any = None) -> int:
    """Runs ``chaox view`` until Ctrl-C; returns the exit code. ``root`` is resolved already. With ``watch`` (a
    _watch.Watcher whose runs go to ``root``), it runs the file on each save and the page follows."""
    server = ViewServer(root, port, watch)
    if watch is not None:
        what = f"the runs of {watch.sim.name} as it changes"
    else:
        what = "the run" if server.single else f"the runs below {root}"
    print(f"chaox view: serving {what}, read-only, at\n\n    {server.url}\n\nPress Ctrl-C to stop.", flush=True)
    if watch is not None:
        watch.start()
    with contextlib.ExitStack() as stack:
        if open_browser:
            opened = False
            with contextlib.suppress(Exception):
                opened = webbrowser.open(stack.enter_context(_redirect_file(server.url)))
            if not opened:
                print("(No browser opened: open the address above.)", file=sys.stderr, flush=True)
        try:
            server.serve_forever(poll_interval=0.25)
        except KeyboardInterrupt:
            print("\nchaox view: stopped", file=sys.stderr)
        finally:
            if watch is not None:
                watch.stop()
            server.server_close()
    return 0
