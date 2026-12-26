"""Gemini API (``generateContent``). Environment: ``GEMINI_API_KEY`` (or ``GOOGLE_API_KEY``), ``GEMINI_BASE_URL``."""

from __future__ import annotations

import os
import time
from collections.abc import Callable
from typing import Any
from urllib.parse import quote

import httpx2

from .base import (
    Completion,
    GenerationSettings,
    Message,
    Provider,
    ProviderError,
    RequestContext,
    RequestRejected,
    env_key,
)
from .http import post_json

DEFAULT_BASE_URL = "https://generativelanguage.googleapis.com"


class GeminiProvider(Provider):
    name = "gemini"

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
        self._key = env_key("GEMINI_API_KEY", "GOOGLE_API_KEY", given=api_key)
        self._secrets = (self._key,)
        self.base_url = (base_url or os.environ.get("GEMINI_BASE_URL") or DEFAULT_BASE_URL).rstrip("/")
        self.client = client or httpx2.Client(timeout=httpx2.Timeout(600.0, connect=20.0))
        self._sleep = sleep

    def complete(self, system: str, messages: list[Message], *, context: RequestContext) -> Completion:
        config: dict[str, Any] = {"maxOutputTokens": self.generation.max_tokens}
        if self.generation.temperature is not None:
            config["temperature"] = self.generation.temperature
        body = {
            "systemInstruction": {"parts": [{"text": system}]},
            "contents": [
                {"role": "model" if m.role == "assistant" else "user", "parts": [{"text": m.content}]} for m in messages
            ],
            "generationConfig": config,
        }
        url = f"{self.base_url}/v1beta/models/{quote(self.model, safe='.-_')}:generateContent"
        start = time.monotonic()
        headers = {"x-goog-api-key": self._key}
        try:
            data = post_json(
                self.client, url, headers=headers, body=body, redact=self.redact, label="Gemini API", sleep=self._sleep
            )
        except RequestRejected as e:
            if "temperature" not in config or e.status != 400 or "temperature" not in e.body.lower():
                raise
            self.drop_temperature(f"dropped after the API refused it: {e.body[:200]}")
            config.pop("temperature")
            data = post_json(
                self.client, url, headers=headers, body=body, redact=self.redact, label="Gemini API", sleep=self._sleep
            )
        seconds = round(time.monotonic() - start, 3)
        usage = data.get("usageMetadata") or {}
        output = None
        if "candidatesTokenCount" in usage or "thoughtsTokenCount" in usage:
            output = int(usage.get("candidatesTokenCount", 0)) + int(usage.get("thoughtsTokenCount", 0))
        candidates = data.get("candidates") or []
        if not candidates:
            reason = (data.get("promptFeedback") or {}).get("blockReason")
            if reason is None:
                raise ProviderError(f"the answer has no candidates: {str(data)[:300]}")
            return Completion(
                "",
                str(data.get("modelVersion") or self.model),
                usage.get("promptTokenCount"),
                output,
                f"blocked: {reason}",
                seconds,
                usage,
                config.get("temperature"),
            )
        parts = (candidates[0].get("content") or {}).get("parts") or []
        text = "".join(p.get("text", "") for p in parts if isinstance(p, dict) and not p.get("thought"))
        return Completion(
            text=text,
            model=str(data.get("modelVersion") or self.model),
            input_tokens=usage.get("promptTokenCount"),
            output_tokens=output,
            stop_reason=candidates[0].get("finishReason"),
            seconds=seconds,
            usage=usage,
            temperature=config.get("temperature"),
        )

    def describe(self) -> dict[str, Any]:
        return {**super().describe(), "base_url": self.base_url}
