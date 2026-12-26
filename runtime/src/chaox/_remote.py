"""``chaox push`` and ``chaox pull``: a simulation file and its data files, to and from a Chaox server.

They speak to the server's ``/mcp`` endpoint (Streamable HTTP: JSON-RPC 2.0 over POST, answered as JSON or as a
server-sent event stream) as any MCP client does, and call the tools an agent calls: ``get_simulation``,
``save_simulation``, ``get_data_file`` and ``put_data_file``. Standard library only (urllib): ``pip install chaox``
is enough.

The server is ``CHAOX_URL`` (or ``--url``); the key is ``CHAOX_TOKEN``, an API key (``chx_...``) made
in the web app, and never an option, so it stays off command lines and out of shell history. ``push`` needs its
``write`` scope (and ``read`` to update a simulation: it reads the server's copy first), ``pull`` its ``read`` scope.
What keeps the token where it belongs:

- it goes to the server's ``/mcp`` only, over HTTPS (plain HTTP only to this machine);
- redirects are refused, so it never follows one to another host;
- a data file too large to come back in ``get_data_file``'s answer is downloaded from the signed link the answer
  gives, without it.

A token can't publish: ``save_simulation`` keeps new simulations private and won't start a new version of a public
one. Publishing is done by a person, in the web app.

``.chaox/remote.json`` next to the file remembers, per server and file name, the simulation the file was pushed to
or pulled from, its version and the sha256 of its code and data files then. The next push updates that simulation,
and a push refuses to replace code that changed on the server since (``--force`` does); a pull refuses to replace a
file, or a data file, with changes of its own.
"""

from __future__ import annotations

import base64
import contextlib
import hashlib
import ipaddress
import json
import os
import re
import urllib.error
import urllib.request
from collections.abc import Callable
from dataclasses import dataclass
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit, urlunsplit

from ._data import valid_name
from ._files import write_bytes
from ._values import now
from ._version import __version__

__all__ = [
    "McpClient",
    "PullOptions",
    "PushOptions",
    "RemoteError",
    "RemoteUsage",
    "ToolError",
    "pull",
    "push",
    "server_from",
]

PROTOCOL_VERSION = "2025-06-18"
TIMEOUT_SECONDS = 120.0
# The largest answer read from the server (get_simulation's code and readme, get_data_file's text: far less).
MAX_RESPONSE_BYTES = 32 * 1024 * 1024
# put_data_file takes at most 5 MB, and code at most 256 KB.
MAX_DATA_BYTES = 5 * 1024 * 1024
MAX_CODE_BYTES = 256 * 1024
# get_data_file's largest text answer: a file up to this size comes back in it.
TEXT_BYTES = 262_144
LINKS_FORMAT = "chaox-remote/1"
SIMULATION_ID = re.compile(r"[A-Za-z0-9][A-Za-z0-9._-]{0,127}")
# Text from the server is printed: no control characters (terminal escapes) but newlines and tabs.
_CONTROL = re.compile(r"[\x00-\x08\x0b-\x1f\x7f-\x9f]")


class RemoteError(Exception):
    """The server refused, or couldn't be reached, or the files disagree: the message says why (exit 1)."""


class ToolError(RemoteError):
    """A tool error (C12): ``code`` says what went wrong, the message how to recover, ``links`` where to act."""

    def __init__(self, code: str, message: str, links: dict[str, str] | None = None):
        self.code = code
        self.links = links or {}
        extra = "".join(f" ({name}: {url})" for name, url in self.links.items())
        super().__init__(message + extra)


class RemoteUsage(ValueError):
    """A wrong server address or option: a usage error (exit 2), nothing was sent."""


def clean(text: Any, limit: int = 2000) -> str:
    """Server text as it can be printed: no control characters, at most ``limit`` characters."""
    return _CONTROL.sub("", str(text))[:limit]


def code_sha256(code: str) -> str:
    """The sha256 of code as UTF-8, with line ends as Python reads them (so a file saved on Windows matches)."""
    return hashlib.sha256(code.replace("\r\n", "\n").encode("utf-8")).hexdigest()


# --- The server ---


def _is_loopback(host: str) -> bool:
    if host.lower() == "localhost":
        return True
    try:
        return ipaddress.ip_address(host).is_loopback
    except ValueError:
        return False


def server_from(given: str | None, token: str | None) -> str:
    """The server's base address (``https://host[:port][/path]``, without ``/mcp``) from ``--url`` or CHAOX_URL."""
    text = (given or os.environ.get("CHAOX_URL") or "").strip()
    if not text:
        raise RemoteUsage("no server: set CHAOX_URL to your Chaox server's address (https://...), or give --url")
    try:
        parts = urlsplit(text)
        host = parts.hostname
        port = parts.port
    except ValueError:
        raise RemoteUsage(f"{clean(text, 200)!r} isn't a server address, such as https://chaox.example.com") from None
    if parts.scheme not in ("https", "http") or not host:
        raise RemoteUsage(f"{clean(text, 200)!r} isn't a server address, such as https://chaox.example.com")
    if parts.username is not None or parts.password is not None:
        raise RemoteUsage("leave the user name and password out of the server's address: the token goes in CHAOX_TOKEN")
    if parts.query or parts.fragment:
        raise RemoteUsage(f"{clean(text, 200)!r}: give the server's address without a query or a fragment")
    if parts.scheme == "http" and token and not _is_loopback(host):
        raise RemoteUsage(
            f"{clean(text, 200)} is plain http://: a token is only sent over https:// (or to this machine). "
            "Use the server's https:// address."
        )
    path = parts.path.rstrip("/")
    if path.endswith("/mcp"):
        path = path[: -len("/mcp")]
    netloc = host.lower() if ":" not in host else f"[{host.lower()}]"
    if port is not None:
        netloc += f":{port}"
    return urlunsplit((parts.scheme, netloc, path, "", ""))


def token_from_env() -> str | None:
    """CHAOX_TOKEN, or None (a server without sign-in needs none)."""
    token = os.environ.get("CHAOX_TOKEN", "").strip()
    if not token:
        return None
    if any(c.isspace() or not c.isprintable() for c in token) or len(token) > 8192:
        raise RemoteUsage("CHAOX_TOKEN isn't a token: it has spaces or control characters in it")
    return token


class _NoRedirects(urllib.request.HTTPRedirectHandler):
    """Refuses every redirect: the request (and its token) goes to the address given, or nowhere."""

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None  # urllib then raises HTTPError with the 3xx status


def _problem_text(body: bytes) -> str:
    try:
        problem = json.loads(body)
    except ValueError:
        return clean(body.decode("utf-8", "replace").strip(), 300)
    if isinstance(problem, dict):
        for key in ("detail", "title", "message", "error"):
            if isinstance(problem.get(key), str) and problem[key]:
                return clean(problem[key], 300)
        if isinstance(problem.get("error"), dict) and isinstance(problem["error"].get("message"), str):
            return clean(problem["error"]["message"], 300)
    return ""


def _events(raw: bytes) -> list[Any]:
    """The JSON messages of a server-sent event stream (each event's data lines joined)."""
    messages = []
    for block in re.split(r"\r?\n\r?\n", raw.decode("utf-8", "replace")):
        data = [line[5:].removeprefix(" ") for line in re.split(r"\r?\n", block) if line.startswith("data:")]
        if data:
            with contextlib.suppress(ValueError):
                messages.append(json.loads("\n".join(data)))
    return messages


class McpClient:
    """A Streamable HTTP MCP client for one server: ``connect()``, then ``call(tool, arguments)``."""

    def __init__(
        self,
        base: str,
        token: str | None,
        *,
        timeout: float = TIMEOUT_SECONDS,
        opener: urllib.request.OpenerDirector | None = None,
    ):
        self.base = base
        self.endpoint = base + "/mcp"
        self.token = token
        self.timeout = timeout
        self.opener = opener or urllib.request.build_opener(_NoRedirects)
        self.session: str | None = None
        self.protocol: str | None = None
        self.server_info: dict[str, Any] = {}
        self._id = 0

    def _http_error(self, exc: urllib.error.HTTPError) -> RemoteError:
        try:
            body = exc.read(4096)
        except Exception:  # the body is only for the message
            body = b""
        detail = _problem_text(body)
        detail = f" ({detail})" if detail else ""
        code = exc.code
        if 300 <= code < 400:
            target = clean(exc.headers.get("Location") or "another address", 300)
            return RemoteError(
                f"{self.endpoint} redirects to {target}: chaox doesn't follow redirects, so the token never goes "
                "anywhere else. Set CHAOX_URL to the server's own address."
            )
        if code == 401:
            if not self.token:
                return RemoteError(
                    f"{self.base} needs an API key: create one in the web app (Settings, API keys) and put it in "
                    f"CHAOX_TOKEN{detail}."
                )
            return RemoteError(
                f"{self.base} refused the token in CHAOX_TOKEN: it is wrong, expired or deleted, or made for another "
                f"server. Create one in the web app{detail}."
            )
        if code == 403:
            return RemoteError(f"{self.base} refused the request (403){detail}.")
        if code in (404, 405):
            return RemoteError(
                f"{self.endpoint} isn't an MCP endpoint (HTTP {code}): is CHAOX_URL your Chaox server's address, and "
                "is MCP on there?"
            )
        if code == 413:
            return RemoteError(f"{self.base} refused the request as too large (413){detail}.")
        if code == 429:
            wait = clean(exc.headers.get("Retry-After") or "", 20)
            return RemoteError(f"{self.base} is limiting requests: try again{f' in {wait} s' if wait else ' later'}.")
        return RemoteError(f"{self.base} answered HTTP {code}{detail}: try again later.")

    def _post(self, message: dict[str, Any]) -> Any:
        """Posts one message; returns its answer (None for a notification)."""
        body = json.dumps(message, ensure_ascii=False).encode("utf-8")
        headers = {
            "Content-Type": "application/json",
            "Accept": "application/json, text/event-stream",
            "User-Agent": f"chaox/{__version__}",
        }
        if self.token:
            headers["Authorization"] = f"Bearer {self.token}"
        if self.session:
            headers["Mcp-Session-Id"] = self.session
        if self.protocol:
            headers["MCP-Protocol-Version"] = self.protocol
        request = urllib.request.Request(self.endpoint, data=body, headers=headers, method="POST")
        try:
            response = self.opener.open(request, timeout=self.timeout)
        except urllib.error.HTTPError as exc:
            raise self._http_error(exc) from None
        except urllib.error.URLError as exc:
            raise RemoteError(f"{self.base} can't be reached: {clean(exc.reason, 300)}") from None
        except (OSError, ValueError) as exc:
            raise RemoteError(f"{self.base} can't be reached: {clean(exc, 300)}") from None
        with response:
            if 300 <= response.status < 400:  # a redirect the handler refused to follow
                raise self._http_error(
                    urllib.error.HTTPError(self.endpoint, response.status, "redirect", response.headers, None)
                )
            session = response.headers.get("Mcp-Session-Id")
            if session and re.fullmatch(r"[\x21-\x7e]{1,512}", session):
                self.session = session
            if "id" not in message:
                return None
            kind = response.headers.get_content_type()
            try:
                raw = response.read(MAX_RESPONSE_BYTES + 1)
            except OSError as exc:
                raise RemoteError(f"{self.base}'s answer was cut off: {clean(exc, 300)}") from None
        if len(raw) > MAX_RESPONSE_BYTES:
            raise RemoteError(f"{self.base}'s answer is larger than chaox reads ({MAX_RESPONSE_BYTES // 2**20} MiB)")
        if kind == "text/event-stream":
            answers = [m for m in _events(raw) if isinstance(m, dict) and m.get("id") == message["id"]]
            answer = answers[-1] if answers else None
        elif kind == "application/json":
            try:
                answer = json.loads(raw)
            except ValueError:
                answer = None
        else:
            raise RemoteError(f"{self.endpoint} answered {clean(kind, 100)}, not MCP: is CHAOX_URL a Chaox server?")
        if not isinstance(answer, dict) or answer.get("id") != message["id"]:
            raise RemoteError(f"{self.endpoint} gave no answer to {message['method']}: is CHAOX_URL a Chaox server?")
        return answer

    def request(self, method: str, params: dict[str, Any]) -> dict[str, Any]:
        self._id += 1
        answer = self._post({"jsonrpc": "2.0", "id": self._id, "method": method, "params": params})
        if isinstance(answer.get("error"), dict):
            raise RemoteError(f"{self.base} refused {method}: {clean(answer['error'].get('message', 'an error'), 500)}")
        result = answer.get("result")
        if not isinstance(result, dict):
            raise RemoteError(f"{self.endpoint} answered {method} without a result: is CHAOX_URL a Chaox server?")
        return result

    def connect(self) -> None:
        """The handshake: initialize (which agrees the protocol version), then notifications/initialized."""
        result = self.request(
            "initialize",
            {
                "protocolVersion": PROTOCOL_VERSION,
                "capabilities": {},
                "clientInfo": {"name": "chaox-cli", "version": __version__},
            },
        )
        version = result.get("protocolVersion")
        self.protocol = version if isinstance(version, str) and re.fullmatch(r"\d{4}-\d{2}-\d{2}", version) else None
        self.server_info = result.get("serverInfo") if isinstance(result.get("serverInfo"), dict) else {}
        self._post({"jsonrpc": "2.0", "method": "notifications/initialized"})

    def call(self, tool: str, arguments: dict[str, Any]) -> dict[str, Any]:
        """A tool's structured result; ToolError when the tool answers an error."""
        result = self.request("tools/call", {"name": tool, "arguments": arguments})
        structured = result.get("structuredContent")
        if result.get("isError"):
            error = structured.get("error") if isinstance(structured, dict) else None
            if isinstance(error, dict) and isinstance(error.get("message"), str):
                links = error.get("links") if isinstance(error.get("links"), dict) else {}
                raise ToolError(
                    clean(error.get("code", "error"), 40),
                    clean(error["message"]),
                    {clean(k, 40): clean(v, 500) for k, v in links.items() if isinstance(v, str)},
                )
            texts = [c.get("text") for c in result.get("content") or [] if isinstance(c, dict)]
            raise ToolError("error", clean(next((t for t in texts if isinstance(t, str)), f"{tool} failed")))
        if not isinstance(structured, dict):
            raise RemoteError(f"{tool}: {self.base}'s answer has no structured content: is it a Chaox server?")
        return structured


def download(
    url: str, size: int, sha256: str, *, server: str, opener: urllib.request.OpenerDirector | None = None
) -> bytes:
    """A data file from its signed link (get_data_file's download_url), without the token, checked by its sha256."""
    try:
        parts = urlsplit(url)
        host = parts.hostname or ""
    except ValueError:
        raise RemoteError("the server gave a download link that isn't a URL") from None
    own = urlsplit(server)
    same_origin = (parts.scheme, parts.netloc.lower()) == (own.scheme, own.netloc.lower())
    if parts.scheme != "https" and not (parts.scheme == "http" and (_is_loopback(host) or same_origin)):
        raise RemoteError(f"the server gave a download link that isn't https:// ({clean(url, 200)})")
    request = urllib.request.Request(url, headers={"User-Agent": f"chaox/{__version__}"})
    try:
        with (opener or urllib.request.build_opener()).open(request, timeout=TIMEOUT_SECONDS) as response:
            data = response.read(size + 1)
    except urllib.error.HTTPError as exc:
        raise RemoteError(f"the data file's download link answered HTTP {exc.code}") from None
    except (urllib.error.URLError, OSError, ValueError) as exc:
        raise RemoteError(f"the data file couldn't be downloaded: {clean(getattr(exc, 'reason', exc), 300)}") from None
    if len(data) != size or hashlib.sha256(data).hexdigest() != sha256:
        raise RemoteError("the downloaded data file isn't the one the server lists (its size or sha256 differs)")
    return data


# --- What a file was pushed to or pulled from ---


def links_path(file: Path) -> Path:
    return file.absolute().parent / ".chaox" / "remote.json"


def read_links(path: Path) -> list[dict[str, Any]]:
    try:
        value = json.loads(path.read_text(encoding="utf-8"))
    except FileNotFoundError:
        return []
    except (OSError, ValueError) as exc:
        raise RemoteError(f"{path} can't be read ({exc}): move it away to start afresh") from None
    links = value.get("links") if isinstance(value, dict) else None
    return [link for link in links or [] if isinstance(link, dict)]


def find_link(path: Path, server: str, name: str) -> dict[str, Any] | None:
    for link in read_links(path):
        if link.get("server") == server and link.get("file") == name and isinstance(link.get("simulation_id"), str):
            return link
    return None


def save_link(path: Path, link: dict[str, Any]) -> None:
    links = [
        other
        for other in read_links(path)
        if (other.get("server"), other.get("file")) != (link["server"], link["file"])
    ]
    links.append(link)
    path.parent.mkdir(parents=True, exist_ok=True)
    _write(path, (json.dumps({"format": LINKS_FORMAT, "links": links}, indent=2) + "\n").encode("utf-8"))


def _write(path: Path, data: bytes) -> None:
    """Writes ``path`` whole or not at all, and never through a symbolic link put in its place."""
    if path.is_symlink():
        raise RemoteError(f"{path} is a symbolic link: chaox doesn't write through one")
    try:
        write_bytes(path, data)
    except OSError as exc:
        raise RemoteError(f"{path} can't be written: {exc.strerror or exc}") from None


def _file_sha256(path: Path) -> str | None:
    try:
        return hashlib.sha256(path.read_bytes()).hexdigest()
    except OSError:
        return None


def _size(n: int) -> str:
    for unit in ("bytes", "KB", "MB"):
        if n < 1000 or unit == "MB":
            return f"{n} {unit}" if unit == "bytes" else f"{n:.1f} {unit}"
        n /= 1000
    return f"{n} MB"


def _remote_files(simulation: dict[str, Any]) -> dict[str, dict[str, Any]]:
    files = {}
    for entry in simulation.get("data_files") or []:
        if isinstance(entry, dict) and isinstance(entry.get("name"), str) and isinstance(entry.get("sha256"), str):
            files[entry["name"]] = entry
    return files


# --- Push ---


@dataclass
class PushOptions:
    name: str | None = None
    description: str | None = None
    workspace: str | None = None
    simulation_id: str | None = None
    create: bool = False
    new_version: bool = False
    force: bool = False


def _local_data(directory: Path | None) -> dict[str, tuple[Path, bytes, str]]:
    """The data files to push: name -> (path, content, sha256); RemoteError for one put_data_file can't take."""
    files: dict[str, tuple[Path, bytes, str]] = {}
    if directory is None:
        return files
    with os.scandir(directory) as entries:
        for entry in sorted(entries, key=lambda e: e.name):
            if not (valid_name(entry.name) and entry.is_file(follow_symlinks=False)):
                continue
            path = Path(entry.path)
            size = entry.stat(follow_symlinks=False).st_size
            if size > MAX_DATA_BYTES:
                raise RemoteError(
                    f"{path} is {_size(size)}: a data file pushed this way is at most 5 MB (upload a larger one in "
                    "the web app). Nothing was pushed."
                )
            data = path.read_bytes()
            files[entry.name] = (path, data, hashlib.sha256(data).hexdigest())
    return files


def _content(data: bytes) -> dict[str, str]:
    """put_data_file's content: text when the bytes are UTF-8 text (stored as the same bytes), else base64."""
    try:
        text = data.decode("utf-8")
    except UnicodeDecodeError:
        text = None
    if text is not None and "\x00" not in text:
        return {"text": text}
    return {"base64": base64.b64encode(data).decode("ascii")}


def push(
    client: McpClient,
    file: Path,
    source: str,
    data_dir: Path | None,
    options: PushOptions,
    log: Callable[[str], None] = lambda text: None,
) -> dict[str, Any]:
    """Saves ``source`` (the file's code) and its data files to the server; returns what happened."""
    if len(source.encode("utf-8")) > MAX_CODE_BYTES:
        raise RemoteError(f"{file.name} is larger than a saved simulation's code may be (256 KB)")
    local = _local_data(data_dir)
    sha = code_sha256(source)
    where = links_path(file)
    link = find_link(where, client.base, file.name)
    simulation_id = options.simulation_id or (None if options.create else (link or {}).get("simulation_id"))
    if options.new_version and simulation_id is None:
        raise RemoteUsage(
            "--new-version saves a new version of a simulation pushed before (or --id): this file has none"
        )
    if options.workspace and simulation_id is not None:
        raise RemoteUsage("--workspace goes with a new simulation: the simulation this file goes to has its workspace")
    linked = link is not None and link.get("simulation_id") == simulation_id

    client.connect()
    remote: dict[str, Any] | None = None
    if simulation_id is not None:
        try:
            remote = client.call("get_simulation", {"simulation_id": simulation_id})
        except ToolError as exc:
            if exc.code == "not-found":
                raise RemoteError(
                    f"simulation {simulation_id} isn't on {client.base} (deleted, or out of this token's reach). "
                    f"To save {file.name} as a new simulation: chaox push {file} --create"
                ) from None
            if exc.code != "forbidden" or not linked:
                raise
            log(f"chaox push: can't read simulation {simulation_id} first ({exc}); pushing over it as linked")
        if remote is not None and not options.force:
            current = code_sha256(remote.get("code") or "")
            if linked and current not in (link.get("code_sha256"), sha):
                raise RemoteError(
                    f"{clean(remote.get('name'), 200)!r} changed on {client.base} since {file.name} was last pushed or "
                    f"pulled (it is at version {remote.get('version')}). Pull it into another file first "
                    f"(chaox pull {simulation_id} --out other.py), or replace it: chaox push {file} --force"
                )
            known = (link or {}).get("data") or {}
            changed = [
                name
                for name, entry in sorted(_remote_files(remote).items())
                if linked and name in local and entry["sha256"] not in (known.get(name), local[name][2])
            ]
            if changed:
                raise RemoteError(
                    f"{', '.join(clean(name, 120) for name in changed)} changed on {client.base} since {file.name} was "
                    f"last pushed or pulled. Pull into another directory first (chaox pull {simulation_id} --out "
                    f"other/{file.name}), or replace what is there: chaox push {file} --force"
                )
            if remote.get("public") and options.new_version:
                raise RemoteError(
                    f"{clean(remote.get('name'), 200)!r} is public. Use the web app to publish a new version, "
                    "or push without --new-version to edit the draft."
                )

    created = simulation_id is None
    if created:
        arguments: dict[str, Any] = {"code": source, "name": options.name or file.stem}
        if options.workspace:
            arguments["workspace"] = options.workspace
    else:
        name = options.name or (remote or {}).get("name") or (link or {}).get("name")
        if not isinstance(name, str) or not name:
            raise RemoteUsage("--name: the simulation's name (it couldn't be read from the server)")
        arguments = {"code": source, "name": name, "simulation_id": simulation_id}
        if options.new_version:
            arguments["new_version"] = True
    if options.description is not None:
        arguments["description"] = options.description

    unchanged = (
        remote is not None
        and code_sha256(remote.get("code") or "") == sha
        and not options.new_version
        and arguments["name"] == remote.get("name")
        and options.description in (None, remote.get("description"))
    )
    if unchanged:
        simulation_id, version, url = remote["id"], remote.get("version"), remote.get("url")
    else:
        saved = client.call("save_simulation", arguments)
        simulation_id, version, url = saved.get("simulation_id"), saved.get("version"), saved.get("url")
        if not isinstance(simulation_id, str) or not SIMULATION_ID.fullmatch(simulation_id):
            raise RemoteError(f"{client.base} saved the simulation but answered no id")

    # The server's files: as get_simulation listed them (a new version starts with the files of the one before),
    # else as last pushed or pulled.
    if remote is not None:
        on_server = {name: entry["sha256"] for name, entry in _remote_files(remote).items()}
    elif linked and not created:
        on_server = {k: v for k, v in (link.get("data") or {}).items() if isinstance(v, str)}
    else:
        on_server = {}

    def remember() -> None:
        """Links the file to what the server has now: after each part, so that a push that fails half way is
        continued by the next one."""
        save_link(
            where,
            {
                "server": client.base,
                "file": file.name,
                "simulation_id": simulation_id,
                "version": version,
                "name": arguments["name"],
                "url": url,
                "code_sha256": sha,
                "data": dict(sorted(on_server.items())),
                "at": now(),
            },
        )

    remember()
    put, same = [], []
    for name, (_path, data, digest) in local.items():
        if on_server.get(name) == digest:
            same.append(name)
            continue
        try:
            answer = client.call("put_data_file", {"simulation_id": simulation_id, "name": name, **_content(data)})
        except RemoteError:
            log(f"chaox push: the code is saved, but not {name}: push again to send the rest")
            raise
        stored = answer.get("file") if isinstance(answer.get("file"), dict) else {}
        if stored.get("sha256") not in (None, digest):
            raise RemoteError(f"{client.base} stored {name} with another sha256 than this file's")
        on_server[name] = digest
        put.append({"name": name, "size": len(data)})
        if isinstance(answer.get("version"), int):
            version = answer["version"]
        remember()
    only_there = sorted(set(on_server) - set(local))

    return {
        "server": client.base,
        "simulation_id": simulation_id,
        "version": version,
        "name": arguments["name"],
        "url": url if isinstance(url, str) else None,
        "created": created,
        "code": "unchanged" if unchanged else "saved",
        "public": bool((remote or {}).get("public")),
        "data": {"put": put, "unchanged": same, "server_only": only_there},
        "link": str(where),
    }


# --- Pull ---


@dataclass
class PullOptions:
    version: int | None = None
    out: Path | None = None
    data: Path | None = None
    force: bool = False


def file_name_for(name: str) -> str:
    """A simulation's name as a file name: lower case, letters and digits joined by '_', '.py'."""
    stem = re.sub(r"[^a-z0-9]+", "_", name.lower()).strip("_")[:60].strip("_")
    return f"{stem or 'simulation'}.py"


def pull(
    client: McpClient,
    simulation_id: str,
    options: PullOptions,
    log: Callable[[str], None] = lambda text: None,
) -> dict[str, Any]:
    """Writes a simulation's code (and its data files) from the server; returns what happened."""
    client.connect()
    arguments: dict[str, Any] = {"simulation_id": simulation_id}
    if options.version is not None:
        arguments["version"] = options.version
    simulation = client.call("get_simulation", arguments)
    code = simulation.get("code")
    if not isinstance(code, str):
        raise RemoteError(f"{client.base} answered get_simulation without code")
    name = simulation.get("name") if isinstance(simulation.get("name"), str) else simulation_id
    version = simulation.get("version")
    out = options.out or Path(file_name_for(name))
    data_dir = options.data or out.parent / "data"
    where = links_path(out)
    link = find_link(where, client.base, out.name)
    linked = link is not None and link.get("simulation_id") == simulation_id
    remote_sha = code_sha256(code)

    # What would change, checked whole before anything is written.
    if out.is_dir():
        raise RemoteUsage(f"--out {out}: a directory (give the file to write, such as {out / file_name_for(name)})")
    code_state = "new"
    if out.exists() or out.is_symlink():
        try:
            local_sha = code_sha256(out.read_text(encoding="utf-8"))
        except (OSError, UnicodeDecodeError):
            local_sha = None
        if local_sha == remote_sha:
            code_state = "unchanged"
        elif options.force or (linked and local_sha is not None and local_sha == link.get("code_sha256")):
            code_state = "updated"
        else:
            raise RemoteError(
                f"{out} has changes of its own (it isn't the code last pushed or pulled from this simulation). "
                f"Pull into another file (--out other.py), or replace it: --force"
            )
    remote_files = _remote_files(simulation)
    known = (link or {}).get("data") if linked else {}
    plan: list[tuple[str, dict[str, Any]]] = []
    same, skipped = [], []
    for file_name, entry in sorted(remote_files.items()):
        if not valid_name(file_name) or not re.fullmatch(r"[0-9a-f]{64}", entry["sha256"]):
            skipped.append(clean(file_name, 120))
            continue
        target = data_dir / file_name
        if target.is_symlink():
            raise RemoteError(f"{target} is a symbolic link: chaox doesn't write through one")
        local = _file_sha256(target) if target.exists() else None
        if local == entry["sha256"]:
            same.append(file_name)
        elif local is None or options.force or (isinstance(known, dict) and known.get(file_name) == local):
            plan.append((file_name, entry))
        else:
            raise RemoteError(
                f"{target} has changes of its own (it isn't the file last pushed or pulled). Move it away, or "
                "replace it: --force"
            )

    fetched: dict[str, bytes] = {}
    for file_name, entry in plan:
        answer = client.call(
            "get_data_file",
            {"simulation_id": simulation_id, "name": file_name, "version": version, "max_bytes": TEXT_BYTES},
        )
        data: bytes | None = None
        if isinstance(answer.get("text"), str) and not answer.get("truncated"):
            data = answer["text"].encode("utf-8")
            if hashlib.sha256(data).hexdigest() != entry["sha256"]:
                data = None  # not the file's own bytes as text: fetch the bytes themselves
        if data is None:
            url = answer.get("download_url")
            if not isinstance(url, str):
                raise RemoteError(f"{client.base} gave no way to download {file_name} (no download_url)")
            size = entry.get("size") if isinstance(entry.get("size"), int) else answer.get("size")
            if not isinstance(size, int) or size < 0:
                raise RemoteError(f"{client.base} lists {file_name} without its size")
            data = download(url, size, entry["sha256"], server=client.base)
        fetched[file_name] = data

    if code_state != "unchanged":
        out.parent.mkdir(parents=True, exist_ok=True)
        _write(out, code.encode("utf-8"))
    if fetched:
        data_dir.mkdir(parents=True, exist_ok=True)
    for file_name, data in fetched.items():
        _write(data_dir / file_name, data)
    only_here = []
    if data_dir.is_dir():
        with os.scandir(data_dir) as entries:
            only_here = sorted(
                e.name
                for e in entries
                if valid_name(e.name) and e.is_file(follow_symlinks=False) and e.name not in remote_files
            )
    url = simulation.get("url") if isinstance(simulation.get("url"), str) else None
    save_link(
        where,
        {
            "server": client.base,
            "file": out.name,
            "simulation_id": simulation_id,
            "version": version,
            "name": name,
            "url": url,
            "code_sha256": remote_sha,
            "data": {n: e["sha256"] for n, e in sorted(remote_files.items()) if n not in skipped},
            "at": now(),
        },
    )
    if skipped:
        log(f"chaox pull: left out data files whose names a simulation can't read: {', '.join(skipped)}")
    return {
        "server": client.base,
        "simulation_id": simulation_id,
        "version": version,
        "name": name,
        "url": url,
        "public": bool(simulation.get("public")),
        "file": str(out),
        "code": code_state,
        "data_dir": str(data_dir),
        "data": {
            "written": [{"name": n, "size": len(d)} for n, d in fetched.items()],
            "unchanged": same,
            "local_only": only_here,
            "skipped": skipped,
        },
        "link": str(where),
    }


def parse_target(text: str, server: str | None) -> tuple[str, str | None]:
    """``chaox pull``'s argument: a simulation id, or its page's URL (``.../simulations/<id>``) on the server.
    Returns the id and the server the URL names (or None)."""
    text = text.strip()
    if SIMULATION_ID.fullmatch(text):
        return text, None
    try:
        parts = urlsplit(text)
    except ValueError:
        parts = None
    if parts is None or parts.scheme not in ("http", "https") or not parts.hostname:
        raise RemoteUsage(f"{clean(text, 200)!r} isn't a simulation id or a simulation's address")
    match = re.search(r"/simulations/([A-Za-z0-9][A-Za-z0-9._-]{0,127})/?$", parts.path)
    if not match:
        raise RemoteUsage(f"{clean(text, 200)!r} isn't a simulation's address (…/simulations/<id>)")
    prefix = parts.path[: match.start()]
    return match.group(1), urlunsplit((parts.scheme, parts.netloc.lower(), prefix.rstrip("/"), "", ""))


def check_target_server(named: str | None, server: str) -> None:
    """A URL given to pull must be on the server the token is for."""
    if named is not None and named != server:
        raise RemoteUsage(
            f"that address is on {named}, but CHAOX_URL (or --url) is {server}: the token goes only to its own "
            "server. Set CHAOX_URL (and CHAOX_TOKEN) for that server."
        )
