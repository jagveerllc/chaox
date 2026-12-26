"""Local LLM providers for cx.llm(), configured by environment variables (standard library HTTP only).

    CHAOX_LLM_PROVIDER    openai | anthropic | gemini (unset: cx.llm raises LLMError "no-provider")
    CHAOX_LLM_MODEL       the model name (required); a call's own ``model=`` overrides it
    CHAOX_LLM_API_KEY     the key; else OPENAI_API_KEY, ANTHROPIC_API_KEY, GEMINI_API_KEY (or GOOGLE_API_KEY)
    CHAOX_LLM_BASE_URL    another server: an OpenAI-compatible one (Ollama, vLLM, a gateway), or a gateway for
                          the other two. openai needs no key with a base URL of your own
    CHAOX_LLM_TIMEOUT     seconds per call (60)
    CHAOX_LLM_CONCURRENCY prompts of one llm_batch in flight at once (8)
    CHAOX_LLM_MAX_CALLS   calls per run (2000) and CHAOX_LLM_MAX_TOKENS tokens per run (500000): past them cx.llm
                          raises LLMError "cap", as a server run does

The key goes in a header only (never a URL), and is taken out of every error message.

A call with a schema the provider can enforce itself (``LLMRequest.schema``) asks for structured output: OpenAI's
``response_format`` json_schema (not strict, so any server that speaks the API takes the whole schema), Anthropic's
``output_config.format`` and Gemini's ``responseJsonSchema``. A server or model that refuses it (HTTP 400 or 422) is
asked again without it, and isn't asked with that schema again in this run. The same goes for a model that takes no
temperature (OpenAI's reasoning models, newer Anthropic ones).
"""

from __future__ import annotations

import json
import os
import socket
import threading
import time
import urllib.error
import urllib.request
from collections.abc import Callable, Mapping, Sequence
from concurrent.futures import ThreadPoolExecutor
from dataclasses import replace
from typing import Any
from urllib.parse import quote, urlparse

from ._llm import BROWSER_MESSAGE, MAX_BATCH, LLMError, LLMRequest, in_browser

__all__ = ["HttpProvider", "provider_from_env"]

PROVIDERS = ("openai", "anthropic", "gemini")
KEY_VARIABLES = {
    "openai": ("OPENAI_API_KEY",),
    "anthropic": ("ANTHROPIC_API_KEY",),
    "gemini": ("GEMINI_API_KEY", "GOOGLE_API_KEY"),
}
BASE_URLS = {
    "openai": "https://api.openai.com/v1",
    "anthropic": "https://api.anthropic.com",
    "gemini": "https://generativelanguage.googleapis.com/v1beta",
}
ANTHROPIC_VERSION = "2023-06-01"
RETRIES = 2  # after a 429 or 5xx, with backoff
GEMINI_THINKING_TOKENS = 4096
MAX_ERROR_BYTES = 4096
MAX_RESPONSE_BYTES = 8 << 20
SCHEMA_NAME = "answer"  # OpenAI's json_schema needs a name
# What Anthropic's structured output doesn't enforce, moved into the description as its SDKs do (still checked here).
ANTHROPIC_UNENFORCED = (
    "minimum",
    "maximum",
    "exclusiveMinimum",
    "exclusiveMaximum",
    "minLength",
    "maxLength",
    "maxItems",
)


class _StatusError(LLMError):
    """An HTTP error answer, with its status (so a refused schema can be told apart)."""

    def __init__(self, code: str, message: str, status: int):
        super().__init__(code, message)
        self.status = status


def _number(env: Mapping[str, str], name: str, default: float, minimum: float, integer: bool = False) -> float:
    raw = env.get(name, "").strip()
    if not raw:
        return default
    try:
        value = int(raw) if integer else float(raw)
    except ValueError:
        raise LLMError("no-provider", f"{name} must be a number, got {raw[:40]!r}") from None
    if value < minimum:
        raise LLMError("no-provider", f"{name} must be at least {minimum:g}, got {raw[:40]!r}")
    return value


def provider_from_env(env: Mapping[str, str] | None = None) -> HttpProvider:
    """The provider the environment configures; LLMError ``browser`` in Pyodide, ``no-provider`` without one."""
    if in_browser():
        raise LLMError("browser", BROWSER_MESSAGE)
    env = os.environ if env is None else env
    name = env.get("CHAOX_LLM_PROVIDER", "").strip().lower()
    if not name:
        raise LLMError(
            "no-provider",
            "no language model is configured. On your machine set CHAOX_LLM_PROVIDER (openai, anthropic or gemini), "
            "CHAOX_LLM_MODEL and the provider's key (OPENAI_API_KEY, ANTHROPIC_API_KEY or GEMINI_API_KEY), or run it "
            "on a Chaox server with AI; chaox run --llm-replay DIR replays a recorded run's calls",
        )
    if name not in PROVIDERS:
        raise LLMError("no-provider", f"CHAOX_LLM_PROVIDER must be openai, anthropic or gemini, got {name[:40]!r}")
    model = env.get("CHAOX_LLM_MODEL", "").strip()
    if not model:
        raise LLMError("no-provider", f"set CHAOX_LLM_MODEL to the {name} model to call")
    base = env.get("CHAOX_LLM_BASE_URL", "").strip().rstrip("/")
    if base and urlparse(base).scheme not in ("http", "https"):
        raise LLMError("no-provider", "CHAOX_LLM_BASE_URL must be an http(s) URL")
    key = env.get("CHAOX_LLM_API_KEY", "").strip()
    for variable in KEY_VARIABLES[name]:
        key = key or env.get(variable, "").strip()
    if not key and not (name == "openai" and base):
        raise LLMError("no-provider", f"set {KEY_VARIABLES[name][0]} (or CHAOX_LLM_API_KEY) to call {name}")
    return HttpProvider(
        name,
        model,
        key,
        base or BASE_URLS[name],
        timeout=_number(env, "CHAOX_LLM_TIMEOUT", 60.0, 1.0),
        concurrency=int(_number(env, "CHAOX_LLM_CONCURRENCY", 8, 1, integer=True)),
        max_calls=int(_number(env, "CHAOX_LLM_MAX_CALLS", 2000, 0, integer=True)),
        max_tokens=int(_number(env, "CHAOX_LLM_MAX_TOKENS", 500_000, 0, integer=True)),
        custom_base=bool(base),
    )


class HttpProvider:
    """Calls one provider's API over HTTPS, a batch's prompts concurrently, with this run's caps."""

    max_batch = MAX_BATCH

    def __init__(
        self,
        name: str,
        model: str,
        key: str,
        base_url: str,
        *,
        timeout: float = 60.0,
        concurrency: int = 8,
        max_calls: int = 2000,
        max_tokens: int = 500_000,
        custom_base: bool = False,
        sleep: Callable[[float], None] = time.sleep,
    ):
        self.name = name
        self.model = model
        self._key = key
        self.base_url = base_url.rstrip("/")
        self.timeout = timeout
        self.concurrency = max(1, concurrency)
        self.max_calls = max_calls
        self.max_tokens = max_tokens
        self.custom_base = custom_base
        self.sleep = sleep
        self.calls = 0
        self.tokens = 0
        self._refused_schemas: set[str] = set()  # schemas the provider wouldn't take as a response format
        self._no_temperature: set[str] = set()  # models that take no temperature
        self._refused_lock = threading.Lock()

    def __repr__(self) -> str:  # never the key
        return f"HttpProvider({self.name!r}, model={self.model!r}, base_url={self.base_url!r})"

    # -- caps ------------------------------------------------------------------------------------------------------

    def _admit(self, n: int) -> None:
        if self.calls + n > self.max_calls:
            raise LLMError(
                "cap",
                f"this run may make {self.max_calls} model calls (CHAOX_LLM_MAX_CALLS); it has made {self.calls}",
            )
        if self.tokens >= self.max_tokens:
            raise LLMError(
                "cap", f"this run may use {self.max_tokens} tokens (CHAOX_LLM_MAX_TOKENS); it has used {self.tokens}"
            )
        self.calls += n

    def complete(self, requests: Sequence[LLMRequest]) -> list[dict[str, Any]]:
        self._admit(len(requests))
        if len(requests) == 1:
            answers = [self._one(requests[0])]
        else:
            with ThreadPoolExecutor(max_workers=min(self.concurrency, len(requests))) as pool:
                answers = list(pool.map(self._one, requests))
        for answer in answers:
            self.tokens += int(answer.get("input_tokens") or 0) + int(answer.get("output_tokens") or 0)
        return answers

    # -- one call --------------------------------------------------------------------------------------------------

    def _one(self, request: LLMRequest) -> dict[str, Any]:
        try:
            model = self._model(request)
            schema = request.schema
            key = json.dumps(schema, sort_keys=True, ensure_ascii=False) if schema is not None else ""
            with self._refused_lock:
                if key in self._refused_schemas:
                    schema = None
                if model in self._no_temperature:
                    request = replace(request, temperature=None)
            note = None
            while True:
                try:
                    data = self._send(request, schema)
                    break
                except _StatusError as exc:
                    if exc.status not in (400, 422):
                        raise
                    with self._refused_lock:
                        if request.temperature is not None and "temperature" in exc.message.lower():
                            if model not in self._no_temperature:
                                note = f"{model} takes no temperature: it answers without one"
                            self._no_temperature.add(model)
                            request = replace(request, temperature=None)
                        elif schema is not None:
                            # The server or the model doesn't take this schema as a response format: the prompt alone,
                            # as before (the system text carries the schema), and no format with this schema again.
                            self._refused_schemas.add(key)
                            schema = None
                        else:
                            raise
            answer = getattr(self, f"_{self.name}_answer")(data)
            if note:
                answer["note"] = note
            if request.model and not _reported_model(data):
                answer["model"] = request.model  # the provider didn't say: the model the call chose
            return answer
        except LLMError as exc:
            return {"error": {"code": exc.code, "message": self._redact(exc.message)}}
        except Exception as exc:  # a malformed answer, say
            return {"error": {"code": "provider", "message": self._redact(f"{type(exc).__name__}: {exc}")}}

    def _model(self, request: LLMRequest) -> str:
        """The model a request goes to: the one the call chose, else CHAOX_LLM_MODEL."""
        return getattr(request, "model", None) or self.model

    def _send(self, request: LLMRequest, schema: Mapping[str, Any] | None) -> dict[str, Any]:
        url, headers, body = getattr(self, f"_{self.name}_request")(request, schema)
        return self._post(url, headers, body)

    def _redact(self, text: str) -> str:
        return text.replace(self._key, "[redacted]") if self._key else text

    def _post(self, url: str, headers: dict[str, str], body: dict[str, Any]) -> dict[str, Any]:
        payload = json.dumps(body, ensure_ascii=False).encode("utf-8", "surrogatepass")
        headers = {"Content-Type": "application/json", "Accept": "application/json", **headers}
        delay = 1.0
        for attempt in range(RETRIES + 1):
            request = urllib.request.Request(url, data=payload, method="POST", headers=headers)
            try:
                with urllib.request.urlopen(request, timeout=self.timeout) as response:
                    raw = response.read(MAX_RESPONSE_BYTES + 1)
                if len(raw) > MAX_RESPONSE_BYTES:
                    raise LLMError("provider", f"{self.name} answered with more than {MAX_RESPONSE_BYTES} bytes")
                try:
                    data = json.loads(raw)
                except ValueError:
                    raise LLMError("provider", f"{self.name} answered with something that isn't JSON") from None
                if not isinstance(data, dict):
                    raise LLMError("provider", f"{self.name} answered with something that isn't a JSON object")
                return data
            except urllib.error.HTTPError as exc:
                detail = _error_detail(exc)
                retry = exc.code == 429 or exc.code >= 500
                if retry and attempt < RETRIES:
                    self.sleep(_retry_after(exc, delay))
                    delay *= 2
                    continue
                message = f"{self.name} answered HTTP {exc.code}: {detail}"
                raise _StatusError(_code(exc.code), message, exc.code) from None
            except TimeoutError:
                raise LLMError("timeout", f"{self.name} didn't answer within {self.timeout:g} s") from None
            except urllib.error.URLError as exc:
                if isinstance(exc.reason, (TimeoutError, socket.timeout)):
                    raise LLMError("timeout", f"{self.name} didn't answer within {self.timeout:g} s") from None
                raise LLMError("unavailable", f"{self.name} couldn't be reached: {exc.reason}") from None
            except OSError as exc:
                raise LLMError("unavailable", f"{self.name} couldn't be reached: {exc}") from None
        raise AssertionError("unreachable")  # pragma: no cover

    # -- OpenAI-compatible Chat Completions ------------------------------------------------------------------------

    def _openai_request(
        self, request: LLMRequest, schema: Mapping[str, Any] | None = None
    ) -> tuple[str, dict[str, str], dict[str, Any]]:
        messages = []
        if request.system:
            messages.append({"role": "system", "content": request.system})
        messages.append({"role": "user", "content": request.prompt})
        body: dict[str, Any] = {"model": self._model(request), "messages": messages}
        # OpenAI's own API wants max_completion_tokens (its reasoning models refuse max_tokens); other servers
        # that speak the API (Ollama, vLLM, gateways) know max_tokens.
        body["max_tokens" if self.custom_base else "max_completion_tokens"] = request.max_tokens
        if request.temperature is not None:
            body["temperature"] = request.temperature
        if schema is not None:
            body["response_format"] = {
                "type": "json_schema",
                "json_schema": {"name": SCHEMA_NAME, "schema": schema, "strict": False},
            }
        headers = {"Authorization": f"Bearer {self._key}"} if self._key else {}
        return f"{self.base_url}/chat/completions", headers, body

    def _openai_answer(self, data: dict[str, Any]) -> dict[str, Any]:
        choices = data.get("choices") or []
        message = (choices[0] or {}).get("message") or {} if choices else {}
        content = message.get("content")
        if isinstance(content, list):  # some servers answer with parts
            content = "".join(part.get("text", "") for part in content if isinstance(part, dict))
        if not isinstance(content, str):
            refusal = message.get("refusal")
            if isinstance(refusal, str) and refusal:
                raise LLMError("refused", f"the model refused: {refusal[:500]}")
            raise LLMError("provider", "the answer has no text")
        usage = data.get("usage") or {}
        return {
            "text": content,
            "model": data.get("model") or self.model,
            "input_tokens": usage.get("prompt_tokens"),
            "output_tokens": usage.get("completion_tokens"),
        }

    # -- Anthropic Messages ----------------------------------------------------------------------------------------

    def _anthropic_request(
        self, request: LLMRequest, schema: Mapping[str, Any] | None = None
    ) -> tuple[str, dict[str, str], dict[str, Any]]:
        body: dict[str, Any] = {
            "model": self._model(request),
            "max_tokens": request.max_tokens,
            "messages": [{"role": "user", "content": request.prompt}],
        }
        if request.system:
            body["system"] = request.system
        if request.temperature is not None:
            body["temperature"] = min(request.temperature, 1.0)  # the Messages API allows 0 to 1
        if schema is not None:
            body["output_config"] = {"format": {"type": "json_schema", "schema": _anthropic_schema(schema)}}
        headers = {"x-api-key": self._key, "anthropic-version": ANTHROPIC_VERSION}
        return f"{self.base_url}/v1/messages", headers, body

    def _anthropic_answer(self, data: dict[str, Any]) -> dict[str, Any]:
        parts = [
            p.get("text", "") for p in data.get("content") or [] if isinstance(p, dict) and p.get("type") == "text"
        ]
        if not parts and data.get("stop_reason") == "refusal":
            raise LLMError("refused", "the model refused to answer")
        usage = data.get("usage") or {}
        return {
            "text": "".join(parts),
            "model": data.get("model") or self.model,
            "input_tokens": usage.get("input_tokens"),
            "output_tokens": usage.get("output_tokens"),
        }

    # -- Gemini generateContent ------------------------------------------------------------------------------------

    def _gemini_request(
        self, request: LLMRequest, schema: Mapping[str, Any] | None = None
    ) -> tuple[str, dict[str, str], dict[str, Any]]:
        # Gemini thinks before it answers, within the output limit: little, and with room of its own, or max_tokens=120
        # stops it before the first word. The server does the same (GeminiThinking.cs).
        config: dict[str, Any] = {
            "maxOutputTokens": request.max_tokens + GEMINI_THINKING_TOKENS,
            "thinkingConfig": {"thinkingLevel": "LOW"},
        }
        if request.temperature is not None:
            config["temperature"] = request.temperature
        if schema is not None:
            config["responseMimeType"] = "application/json"
            config["responseJsonSchema"] = schema
        body: dict[str, Any] = {
            "contents": [{"role": "user", "parts": [{"text": request.prompt}]}],
            "generationConfig": config,
        }
        if request.system:
            body["systemInstruction"] = {"parts": [{"text": request.system}]}
        url = f"{self.base_url}/models/{quote(self._model(request), safe='')}:generateContent"
        return url, {"x-goog-api-key": self._key}, body

    def _gemini_answer(self, data: dict[str, Any]) -> dict[str, Any]:
        candidates = data.get("candidates") or []
        if not candidates:
            reason = (data.get("promptFeedback") or {}).get("blockReason")
            if reason:
                raise LLMError("refused", f"the prompt was blocked ({reason})")
            raise LLMError("provider", "the answer has no candidates")
        candidate = candidates[0] or {}
        parts = (candidate.get("content") or {}).get("parts") or []
        text = "".join(p.get("text", "") for p in parts if isinstance(p, dict) and not p.get("thought"))
        if not text and candidate.get("finishReason") in ("SAFETY", "PROHIBITED_CONTENT", "BLOCKLIST", "SPII"):
            raise LLMError("refused", f"the answer was blocked ({candidate.get('finishReason')})")
        usage = data.get("usageMetadata") or {}
        return {
            "text": text,
            "model": data.get("modelVersion") or self.model,
            "input_tokens": usage.get("promptTokenCount"),
            "output_tokens": (usage.get("candidatesTokenCount") or 0) + (usage.get("thoughtsTokenCount") or 0),
        }


def _reported_model(data: Mapping[str, Any]) -> bool:
    """Whether a provider's answer names its model (OpenAI's and Anthropic's ``model``, Gemini's ``modelVersion``)."""
    return bool(data.get("model") or data.get("modelVersion"))


def _anthropic_schema(schema: Any) -> Any:
    """The schema as Anthropic's structured output takes it: every object closed (``additionalProperties`` false),
    and the bounds it doesn't enforce (``minItems`` above 1 included) moved into the description."""
    if not isinstance(schema, Mapping):
        return schema
    out: dict[str, Any] = {}
    moved: dict[str, Any] = {}
    for key, value in schema.items():
        if key in ANTHROPIC_UNENFORCED or (key == "minItems" and value > 1):
            moved[key] = value
        elif key == "properties":
            out[key] = {name: _anthropic_schema(sub) for name, sub in value.items()}
        elif key == "items":
            out[key] = _anthropic_schema(value)
        elif key == "anyOf":
            out[key] = [_anthropic_schema(sub) for sub in value]
        else:
            out[key] = value
    if "properties" in out:
        out["additionalProperties"] = False
    if moved:
        bounds = "{" + ", ".join(f"{k}: {json.dumps(v)}" for k, v in moved.items()) + "}"
        out["description"] = f"{out['description']}\n\n{bounds}" if out.get("description") else bounds
    return out


def _code(status: int) -> str:
    if status in (401, 403):
        return "refused"
    if status == 408:
        return "timeout"
    if status >= 500:
        return "unavailable"
    return "provider"


def _retry_after(exc: urllib.error.HTTPError, default: float) -> float:
    try:
        return min(max(float(exc.headers.get("Retry-After", "")), 0.0), 30.0)
    except (TypeError, ValueError):
        return default


def _error_detail(exc: urllib.error.HTTPError) -> str:
    try:
        raw = exc.read(MAX_ERROR_BYTES)
    except OSError:
        raw = b""
    try:
        data = json.loads(raw)
        error = data.get("error") if isinstance(data, dict) else None
        if isinstance(error, dict) and isinstance(error.get("message"), str):
            return error["message"][:500]
        if isinstance(error, str):
            return error[:500]
    except ValueError:
        pass
    text = raw.decode("utf-8", "replace").strip()
    return text[:500] or str(exc.reason)
