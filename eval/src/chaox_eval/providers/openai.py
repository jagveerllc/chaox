"""Any OpenAI-compatible Chat Completions server (OpenAI, vLLM, Ollama, OpenRouter, Gemini's OpenAI endpoint).

Environment: ``OPENAI_API_KEY`` (optional for local servers), ``OPENAI_BASE_URL`` (default the OpenAI API),
``OPENAI_MAX_TOKENS_FIELD`` (``max_completion_tokens`` for OpenAI's API, ``max_tokens`` elsewhere by default).
A temperature isn't sent to OpenAI reasoning models, and is dropped (and the request sent again) when a
server refuses it; the results record that.
"""

from __future__ import annotations

import os
import re
import time
from collections.abc import Callable
from typing import Any

import httpx2

from .base import Completion, GenerationSettings, Message, Provider, ProviderError, RequestContext, RequestRejected
from .http import post_json

DEFAULT_BASE_URL = "https://api.openai.com/v1"
# OpenAI's reasoning models refuse any temperature but their default.
REASONING_MODELS = re.compile(r"^(o\d|gpt-5)", re.IGNORECASE)


class OpenAIProvider(Provider):
    name = "openai"

    def __init__(
        self,
        model: str,
        settings: GenerationSettings,
        *,
        base_url: str | None = None,
        client: httpx2.Client | None = None,
        sleep: Callable[[float], None] | None = None,
        api_key: str | None = None,
    ):
        super().__init__(model, settings)
        self._key = (api_key or os.environ.get("OPENAI_API_KEY", "")).strip()
        if settings.temperature is not None and REASONING_MODELS.match(model.rsplit("/", 1)[-1]):
            self.drop_temperature("not sent: OpenAI reasoning models accept only their default temperature")
        self._secrets = (self._key,)
        self.base_url = (base_url or os.environ.get("OPENAI_BASE_URL") or DEFAULT_BASE_URL).rstrip("/")
        default_field = "max_completion_tokens" if self.base_url == DEFAULT_BASE_URL else "max_tokens"
        self.tokens_field = os.environ.get("OPENAI_MAX_TOKENS_FIELD", "").strip() or default_field
        self.client = client or httpx2.Client(timeout=httpx2.Timeout(600.0, connect=20.0))
        self._sleep = sleep

    def complete(self, system: str, messages: list[Message], *, context: RequestContext) -> Completion:
        body: dict[str, Any] = {
            "model": self.model,
            "messages": [{"role": "system", "content": system}]
            + [{"role": m.role, "content": m.content} for m in messages],
            self.tokens_field: self.generation.max_tokens,
        }
        if self.generation.temperature is not None:
            body["temperature"] = self.generation.temperature
        if self.generation.effort:
            body["reasoning_effort"] = self.generation.effort
        headers = {"Authorization": f"Bearer {self._key}"} if self._key else {}
        start = time.monotonic()
        url = f"{self.base_url}/chat/completions"
        try:
            data = post_json(
                self.client,
                url,
                headers=headers,
                body=body,
                redact=self.redact,
                label="OpenAI-compatible API",
                sleep=self._sleep,
            )
        except RequestRejected as e:
            if "temperature" not in body or e.status != 400 or "temperature" not in e.body.lower():
                raise
            self.drop_temperature(f"dropped after the API refused it: {e.body[:200]}")
            body.pop("temperature")
            data = post_json(
                self.client,
                url,
                headers=headers,
                body=body,
                redact=self.redact,
                label="OpenAI-compatible API",
                sleep=self._sleep,
            )
        seconds = time.monotonic() - start
        choices = data.get("choices") or []
        if not choices:
            raise ProviderError(f"the answer has no choices: {str(data)[:300]}")
        message = choices[0].get("message") or {}
        content = message.get("content")
        if isinstance(content, list):
            content = "".join(part.get("text", "") for part in content if isinstance(part, dict))
        usage = data.get("usage") or {}
        return Completion(
            text=content or "",
            model=str(data.get("model") or self.model),
            input_tokens=usage.get("prompt_tokens"),
            output_tokens=usage.get("completion_tokens"),
            stop_reason=choices[0].get("finish_reason"),
            seconds=round(seconds, 3),
            usage=usage,
            temperature=body.get("temperature"),
        )

    def describe(self) -> dict[str, Any]:
        return {**super().describe(), "base_url": self.base_url, "max_tokens_field": self.tokens_field}
