"""HTTP client for the cloudrunner's worker API (standard library only)."""

from __future__ import annotations

import hashlib
import json
import time
import urllib.error
import urllib.request
from typing import Any, BinaryIO
from urllib.parse import quote

from .llm import LLMCallError, encode

# Transient answers: the cloudrunner is busy, restarting or briefly unreachable.
RETRYABLE = {408, 429, 500, 502, 503, 504}
# An LLM batch waits for the model: longer than the cloudrunner's own wait for the API (300 s).
LLM_TIMEOUT = 330.0
LLM_BUSY_RETRY_FOR = 30.0
# Progress is posted by the loop that enforces the time limit and answers a stop: one short try, the next one says more.
PROGRESS_TIMEOUT = 5.0
# The code of the one 409 that means an upload is stored (an earlier attempt's answer was lost).
ALREADY_UPLOADED = "already-uploaded"
MAX_LLM_ANSWER_BYTES = 16 << 20


class WorkerError(Exception):
    """A request failed for good: the cloudrunner's status and its own message, when it answered."""

    def __init__(self, message: str, status: int | None = None, detail: str = "") -> None:
        super().__init__(message)
        self.status = status
        self.detail = detail


class Client:
    """Talks to ``{url}/v1/tasks/{task}/...`` with the task's bearer token."""

    def __init__(self, url: str, task: str, token: str, *, retry_for: float = 60.0, timeout: float = 60.0) -> None:
        self._base = f"{url.rstrip('/')}/v1/tasks/{quote(task, safe='')}"
        self._token = token
        self._retry_for = retry_for
        self._timeout = timeout
        self._llm_timeout = LLM_TIMEOUT
        self.sleep = time.sleep

    def _request(
        self,
        method: str,
        path: str,
        body: bytes | None = None,
        *,
        content_type: str = "application/json",
        stream: tuple[BinaryIO, int] | None = None,
        upload: bool = False,
        once: float | None = None,
    ) -> bytes:
        """Sends until it is answered, for retry_for seconds; with once, a single try of that many seconds. For an
        upload, a 409 is success when the file is stored, and is tried again while an earlier attempt is still going."""
        deadline = time.monotonic() + (self._retry_for if once is None else 0)
        delay = 0.5
        while True:
            data: Any = body
            headers = {"Authorization": f"Bearer {self._token}", "Content-Type": content_type}
            if stream is not None:
                fileobj, size = stream
                fileobj.seek(0)
                data = fileobj
                headers["Content-Length"] = str(size)
            req = urllib.request.Request(self._base + path, data=data, method=method, headers=headers)
            try:
                with urllib.request.urlopen(req, timeout=once or self._timeout) as resp:
                    return resp.read()
            except urllib.error.HTTPError as e:
                detail, code = _error_body(e)
                if upload and e.code == 409 and code == ALREADY_UPLOADED:
                    return b""
                retry = e.code in RETRYABLE or (upload and e.code == 409)
                if not retry or time.monotonic() + delay > deadline:
                    raise WorkerError(f"{method} {path}: HTTP {e.code}: {detail}", e.code, detail) from None
            except (urllib.error.URLError, OSError) as e:
                if time.monotonic() + delay > deadline:
                    raise WorkerError(f"{method} {path}: {e}") from None
            self.sleep(delay)
            delay = min(delay * 2, 5.0)

    def input(self) -> dict[str, Any]:
        return json.loads(self._request("GET", "/input"))

    def progress(self, steps: int) -> None:
        body = json.dumps({"stepsCompleted": steps}).encode()
        self._request("POST", "/progress", body, once=PROGRESS_TIMEOUT)

    def upload(self, name: str, body: BinaryIO, size: int) -> None:
        """PUT one recording file of exactly size bytes (body is rewound for each attempt)."""
        self._request(
            "PUT",
            "/files/" + quote(name),
            content_type="application/octet-stream",
            stream=(body, size),
            upload=True,
        )

    def data(self, name: str, out: BinaryIO, size: int) -> str:
        """GET one data file (C16) into out, which is emptied before each attempt; returns the sha256 of what arrived.
        Never more than size bytes are written: a longer answer, or a shorter one, is an error, as is a file the
        cloudrunner can't find (404, not retried)."""
        deadline = time.monotonic() + self._retry_for
        delay = 0.5
        path = "/data/" + quote(name, safe="")
        while True:
            out.seek(0)
            out.truncate()
            req = urllib.request.Request(
                self._base + path, method="GET", headers={"Authorization": f"Bearer {self._token}"}
            )
            try:
                with urllib.request.urlopen(req, timeout=self._timeout) as resp:
                    return _copy_exactly(resp, out, size, name)
            except urllib.error.HTTPError as e:
                detail, _ = _error_body(e)
                if e.code not in RETRYABLE or time.monotonic() + delay > deadline:
                    raise WorkerError(f"GET {path}: HTTP {e.code}: {detail}", e.code) from None
            except (urllib.error.URLError, OSError) as e:
                if time.monotonic() + delay > deadline:
                    raise WorkerError(f"GET {path}: {e}") from None
            self.sleep(delay)
            delay = min(delay * 2, 5.0)

    def check_result(self, result: bytes) -> None:
        self._request("POST", "/check-result", result)

    def finish(self, payload: dict[str, Any]) -> None:
        self._request("POST", "/finish", json.dumps(payload).encode())

    def llm(self, body: dict[str, Any]) -> dict[str, Any]:
        """One LLM batch (C18). It costs tokens, so it is sent once: only a 429 (the task's previous batch is still
        being answered) is tried again, for a while. Failures raise LLMCallError with the protocol's code."""
        # Encoded as the bridge's frame was, so a frame within the bridge's limit is a body within the cloudrunner's.
        data = encode(body)
        deadline = time.monotonic() + LLM_BUSY_RETRY_FOR
        delay = 0.5
        while True:
            req = urllib.request.Request(
                self._base + "/llm",
                data=data,
                method="POST",
                headers={"Authorization": f"Bearer {self._token}", "Content-Type": "application/json"},
            )
            try:
                with urllib.request.urlopen(req, timeout=self._llm_timeout) as resp:
                    raw = resp.read(MAX_LLM_ANSWER_BYTES + 1)
            except urllib.error.HTTPError as e:
                if e.code == 429 and time.monotonic() + delay < deadline:
                    self.sleep(delay)
                    delay = min(delay * 2, 5.0)
                    continue
                code, message = _llm_error(e)
                raise LLMCallError(code, self._redact(message)) from None
            except TimeoutError:
                raise LLMCallError("timeout", "the model didn't answer in time") from None
            except (urllib.error.URLError, OSError) as e:
                raise LLMCallError("unavailable", self._redact(f"the cloudrunner couldn't be reached: {e}")) from None
            if len(raw) > MAX_LLM_ANSWER_BYTES:
                raise LLMCallError("unavailable", "the answer was too large")
            try:
                return json.loads(raw)
            except ValueError:
                raise LLMCallError("unavailable", "the answer wasn't JSON") from None

    def redact(self, text: str) -> str:
        return self._redact(text)

    def _redact(self, text: str) -> str:
        return text.replace(self._token, "[redacted]") if self._token else text


def _copy_exactly(resp: Any, out: BinaryIO, size: int, name: str) -> str:
    """Copies the body into out, reading at most size + 1 bytes; it must be exactly size bytes."""
    digest = hashlib.sha256()
    left = size
    while True:
        chunk = resp.read(min(1 << 20, left + 1))
        if not chunk:
            break
        if len(chunk) > left:
            raise OSError(f"data file {name!r} is larger than its {size} bytes")
        digest.update(chunk)
        out.write(chunk)
        left -= len(chunk)
    if left:
        raise OSError(f"data file {name!r} arrived with {size - left} of its {size} bytes")
    return digest.hexdigest()


def _error_body(e: urllib.error.HTTPError) -> tuple[str, str]:
    """An error answer's message and code ("" without one)."""
    try:
        body = json.loads(e.read(4096) or b"{}")
        return str(body.get("error") or e.reason), str(body.get("code") or "")
    except (ValueError, OSError, AttributeError):
        return str(e.reason), ""


def _llm_error(e: urllib.error.HTTPError) -> tuple[str, str]:
    """The protocol's code and a message for an LLM request the cloudrunner answered with an error."""
    message, code = str(e.reason), ""
    try:
        body = json.loads(e.read(4096) or b"{}")
        if isinstance(body, dict):
            message = str(body.get("error") or message)
            code = str(body.get("code") or "")
    except (ValueError, OSError, AttributeError):
        pass
    if code in ("cap", "refused", "invalid", "timeout", "unavailable", "provider"):
        return code, message
    if e.code in (400, 413):
        return "invalid", message
    if e.code == 403:
        return "refused", message
    if e.code == 504:
        return "timeout", message
    # 401 and 409 (the task has ended), 429 (still busy), 5xx: no model can be reached for this run now.
    return "unavailable", message
