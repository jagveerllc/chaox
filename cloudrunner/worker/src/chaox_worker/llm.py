"""The LLM bridge between the simulation process and the cloudrunner (C18).

The simulation's ``cx.llm()`` and ``cx.llm_batch()`` calls can't go out themselves: the simulation process has no
token and no address to send them to. It writes each batch to a socket the worker handed it (``BridgeProvider``, in
the child), and the worker (``Bridge``, a thread here) checks it, sends it to the cloudrunner's
``POST /v1/tasks/{task}/llm`` with the task's token, and writes the answer back. Only the prompts and the answers
cross; the token, the cloudrunner's address and its errors' details stay in the worker.

Frames on the socket: a 4-byte big-endian length, then that many bytes of JSON. A request is
``{"system", "maxTokens", "temperature", "schema", "model", "prompts": [...]}`` (one ``cx.llm_batch``, at most
``MAX_PROMPTS`` prompts that share the rest; ``schema``, optional, is the JSON schema the server may ask its model to
answer in; ``model``, optional, one of the models the server offers);
the answer ``{"results": [{"text", "model", "inputTokens", "outputTokens", "note"} |
{"error": {"code", "message"}}]}`` or ``{"error": {"code", "message"}}`` for the whole batch. Requests are served one
at a time. A request is at most ``MAX_REQUEST_BYTES`` (the worker ends the bridge after a larger frame), so the
simulation's side sends a batch whose JSON would be larger as several requests, each as large as fits.
"""

from __future__ import annotations

import json
import math
import socket
import struct
import threading
from typing import Any

MAX_REQUEST_BYTES = 2 << 20  # the cloudrunner's cap on the worker port's LLM bodies
MAX_REPLY_BYTES = 16 << 20
MAX_PROMPTS = 64
MAX_TEXT_CHARS = 32_000
MAX_OUTPUT_TOKENS = 16_384
MAX_SCHEMA_BYTES = 32 * 1024  # as compact UTF-8 JSON
MAX_MODEL_CHARS = 200
CODES = {"cap", "refused", "invalid", "timeout", "unavailable", "provider"}

_HEADER = struct.Struct(">I")


class FrameError(Exception):
    """The other side sent something that isn't a frame of the protocol (or one too large)."""


def encode(value: Any) -> bytes:
    """JSON as it goes in a frame, and from the worker to the cloudrunner: compact, UTF-8."""
    return json.dumps(value, ensure_ascii=False, separators=(",", ":")).encode("utf-8", "surrogatepass")


def send_frame(sock: socket.socket, value: Any) -> None:
    data = encode(value)
    sock.sendall(_HEADER.pack(len(data)) + data)


def _read_exactly(sock: socket.socket, n: int) -> bytes:
    chunks, got = [], 0
    while got < n:
        chunk = sock.recv(min(n - got, 1 << 16))
        if not chunk:
            raise EOFError("the other side closed the bridge")
        chunks.append(chunk)
        got += len(chunk)
    return b"".join(chunks)


def recv_frame(sock: socket.socket, max_bytes: int) -> Any:
    (length,) = _HEADER.unpack(_read_exactly(sock, _HEADER.size))
    if length > max_bytes:
        raise FrameError(f"a frame of {length} bytes; the limit is {max_bytes}")
    try:
        return json.loads(_read_exactly(sock, length))
    except (ValueError, UnicodeDecodeError):
        raise FrameError("a frame that isn't JSON") from None


def _error(code: str, message: str) -> dict[str, Any]:
    return {"error": {"code": code if code in CODES else "provider", "message": str(message)[:2000]}}


def check_request(value: Any) -> dict[str, Any] | str:
    """The request with only its known fields, or what is wrong with it."""
    if not isinstance(value, dict):
        return "a request must be a JSON object"
    prompts = value.get("prompts")
    if not isinstance(prompts, list) or not 1 <= len(prompts) <= MAX_PROMPTS:
        return f"prompts must be a list of 1 to {MAX_PROMPTS} texts"
    if not all(isinstance(p, str) and len(p) <= MAX_TEXT_CHARS for p in prompts):
        return f"every prompt must be text of at most {MAX_TEXT_CHARS} characters"
    system = value.get("system")
    if system is not None and (not isinstance(system, str) or len(system) > MAX_TEXT_CHARS):
        return f"system must be text of at most {MAX_TEXT_CHARS} characters"
    tokens = value.get("maxTokens")
    if isinstance(tokens, bool) or not isinstance(tokens, int) or not 1 <= tokens <= MAX_OUTPUT_TOKENS:
        return f"maxTokens must be a whole number from 1 to {MAX_OUTPUT_TOKENS}"
    temperature = value.get("temperature")
    if temperature is not None and (
        isinstance(temperature, bool)
        or not isinstance(temperature, (int, float))
        or not (math.isfinite(temperature) and 0 <= temperature <= 2)
    ):
        return "temperature must be a number from 0 to 2"
    schema = value.get("schema")
    if schema is not None and (not isinstance(schema, dict) or len(encode(schema)) > MAX_SCHEMA_BYTES):
        return f"schema must be a JSON object of at most {MAX_SCHEMA_BYTES} bytes"
    model = value.get("model")
    if model is not None and not valid_model(model):
        return f"model must be a model id of 1 to {MAX_MODEL_CHARS} printable characters without spaces"
    body: dict[str, Any] = {"maxTokens": tokens, "prompts": prompts}
    if system is not None:
        body["system"] = system
    if temperature is not None:
        body["temperature"] = temperature
    if schema is not None:
        body["schema"] = schema
    if model is not None:
        body["model"] = model
    return body


def valid_model(model: Any) -> bool:
    """A usable model id: 1 to MAX_MODEL_CHARS printable ASCII characters without spaces (the server checks that it
    offers it)."""
    return isinstance(model, str) and 1 <= len(model) <= MAX_MODEL_CHARS and all("!" <= c <= "~" for c in model)


def _count(value: Any) -> int:
    return int(value) if isinstance(value, int) and not isinstance(value, bool) and value >= 0 else 0


def clean_answer(answer: Any, prompts: int) -> dict[str, Any]:
    """The cloudrunner's answer with only the protocol's fields, one result per prompt."""
    results = answer.get("results") if isinstance(answer, dict) else None
    if not isinstance(results, list) or len(results) != prompts:
        return _error("unavailable", "the server's answer didn't have one result per prompt")
    out = []
    for item in results:
        if isinstance(item, dict) and isinstance(item.get("error"), dict):
            error = item["error"]
            out.append(_error(str(error.get("code") or "provider"), str(error.get("message") or "the call failed")))
        elif isinstance(item, dict) and isinstance(item.get("text"), str):
            model = item.get("model")
            note = item.get("note")  # for the run's log
            out.append(
                {
                    "text": item["text"],
                    "model": model if isinstance(model, str) else None,
                    "inputTokens": _count(item.get("inputTokens")),
                    "outputTokens": _count(item.get("outputTokens")),
                    **({"note": note[:500]} if isinstance(note, str) else {}),
                }
            )
        else:
            out.append(_error("provider", "the server's answer has no text for this prompt"))
    return {"results": out}


class Bridge:
    """The worker's side: serves one simulation's requests over ``sock``, one at a time, through ``call`` (the
    cloudrunner client's ``llm``), until the simulation closes its end or ``close()`` is called."""

    def __init__(self, sock: socket.socket, call: Any) -> None:
        self._sock = sock
        self._call = call
        self.requests = 0
        self._thread = threading.Thread(target=self._serve, name="chaox-llm-bridge", daemon=True)

    def start(self) -> Bridge:
        self._thread.start()
        return self

    def close(self) -> None:
        try:
            self._sock.shutdown(socket.SHUT_RDWR)
        except OSError:
            pass
        self._sock.close()
        self._thread.join(timeout=2)

    def _serve(self) -> None:
        try:
            while True:
                try:
                    request = recv_frame(self._sock, MAX_REQUEST_BYTES)
                except FrameError as e:
                    self._reply(_error("invalid", f"the request was refused: {e}"))
                    return  # the stream can't be trusted past this point
                except (EOFError, OSError, struct.error):
                    return
                self._reply(self.handle(request))
        finally:
            try:
                self._sock.shutdown(socket.SHUT_RDWR)
            except OSError:
                pass

    def _reply(self, value: dict[str, Any]) -> None:
        try:
            send_frame(self._sock, value)
        except OSError:
            pass

    def handle(self, request: Any) -> dict[str, Any]:
        body = check_request(request)
        if isinstance(body, str):
            return _error("invalid", body)
        self.requests += 1
        try:
            answer = self._call(body)
        except LLMCallError as e:
            return _error(e.code, e.message)
        except Exception as e:  # a bug here mustn't take the run down: the call fails, the run decides
            return _error("unavailable", f"the call couldn't be made ({type(e).__name__})")
        return clean_answer(answer, len(body["prompts"]))


class LLMCallError(Exception):
    """The cloudrunner (or the API behind it) refused or failed an LLM request; ``code`` is the protocol's."""

    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code if code in CODES else "provider"
        self.message = message


def split(body: dict[str, Any], limit: int) -> tuple[list[list[int]], dict[int, int]]:
    """The indexes of ``body``'s prompts in groups, in order, each group's request (``body`` with only those prompts)
    at most ``limit`` bytes of JSON and as large as fits; and the prompts too large for a request of their own (index:
    that request's size)."""
    base = len(encode({**body, "prompts": []}))
    groups: list[list[int]] = []
    too_large: dict[int, int] = {}
    size = 0
    for i, prompt in enumerate(body["prompts"]):
        n = len(encode(prompt))
        if base + n > limit:
            too_large[i] = base + n
        elif groups and size + 1 + n <= limit:  # one more item of the list: a comma and the prompt
            groups[-1].append(i)
            size += 1 + n
        else:
            groups.append([i])
            size = base + n
    return groups, too_large


class BridgeProvider:
    """The simulation's side, a provider for chaox's ``cx.llm()``: each batch goes to the worker over the socket
    inherited as file descriptor ``fd``, as several requests when its JSON would pass ``MAX_REQUEST_BYTES``."""

    max_batch = MAX_PROMPTS

    def __init__(self, fd: int) -> None:
        self._sock = socket.socket(fileno=fd)
        self._lock = threading.Lock()

    def complete(self, requests: Any) -> list[dict[str, Any]]:
        import chaox as cx

        first = requests[0]
        body: dict[str, Any] = {"maxTokens": first.max_tokens, "prompts": [r.prompt for r in requests]}
        if first.system is not None:
            body["system"] = first.system
        if first.temperature is not None:
            body["temperature"] = first.temperature
        schema = getattr(first, "schema", None)  # the schema a server may enforce (chaox 0.4 and later)
        if schema is not None and len(encode(schema)) <= MAX_SCHEMA_BYTES:
            body["schema"] = schema
        model = getattr(first, "model", None)  # the model the call chose (chaox 0.10 and later)
        if model is not None:
            body["model"] = model
        groups, too_large = split(body, MAX_REQUEST_BYTES)
        if len(groups) == 1 and not too_large:
            return self._ask(body)
        answers: list[dict[str, Any]] = [{} for _ in requests]
        for i, size in too_large.items():
            answers[i] = _error(
                "invalid",
                f"the prompt is too large to send: its request would be {size} bytes of JSON with the system text, "
                f"more than the {MAX_REQUEST_BYTES} the run worker takes",
            )
        stop: dict[str, Any] | None = None
        for group in groups:
            if stop is not None:
                # As the runtime does between requests: nothing later in this batch would be answered either.
                got = [{"error": dict(stop)} for _ in group]
            else:
                try:
                    got = self._ask({**body, "prompts": [body["prompts"][i] for i in group]})
                except cx.LLMError as e:
                    got = [{"error": {"code": e.code, "message": e.message}} for _ in group]
                stop = next((a["error"] for a in got if _stops(a)), None)
            for i, answer in zip(group, got, strict=True):
                answers[i] = answer
        return answers

    def _ask(self, body: dict[str, Any]) -> list[dict[str, Any]]:
        """One request's answers, one per prompt; LLMError when the request fails as a whole."""
        import chaox as cx

        with self._lock:
            try:
                send_frame(self._sock, body)
                reply = recv_frame(self._sock, MAX_REPLY_BYTES)
            except (OSError, EOFError, FrameError, struct.error) as e:
                raise cx.LLMError("unavailable", f"the run's connection to the model is gone ({e})") from None
        if not isinstance(reply, dict):
            raise cx.LLMError("unavailable", "the run worker gave no answer")
        if isinstance(reply.get("error"), dict):
            error = reply["error"]
            raise cx.LLMError(str(error.get("code") or "provider"), str(error.get("message") or "the call failed"))
        results = reply.get("results")
        if not isinstance(results, list) or len(results) != len(body["prompts"]):
            raise cx.LLMError("unavailable", "the run worker's answer didn't have one result per prompt")
        out: list[dict[str, Any]] = []
        for item in results:
            if isinstance(item, dict) and "error" in item:
                out.append({"error": item["error"]})
            elif isinstance(item, dict):
                out.append(
                    {
                        "text": item.get("text"),
                        "model": item.get("model"),
                        "input_tokens": item.get("inputTokens"),
                        "output_tokens": item.get("outputTokens"),
                    }
                )
            else:
                out.append({"error": {"code": "provider", "message": "no answer"}})
        return out


def _stops(answer: dict[str, Any]) -> bool:
    error = answer.get("error")
    return isinstance(error, dict) and error.get("code") in ("cap", "refused")
