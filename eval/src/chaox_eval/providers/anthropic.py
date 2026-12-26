"""Anthropic Messages API, through the official SDK. Environment: ``ANTHROPIC_API_KEY``, ``ANTHROPIC_BASE_URL``.

Since API version 2026-10-21 the Messages API takes no ``temperature``, so the adapter never sends one and
records it as unset. Thinking is left to the model's default; ``effort`` sets ``output_config.effort``. The
system prompt is cached (it is the same for every task of an arm). Server-side refusal fallbacks stay off:
the eval measures the model it names. The SDK retries rate limits; an answer that says the credit or a spend limit is
used up raises ``QuotaExhausted``.
"""

from __future__ import annotations

import os
import time
from typing import Any

import anthropic

from .base import (
    Completion,
    GenerationSettings,
    Message,
    Provider,
    ProviderError,
    QuotaExhausted,
    RequestContext,
    env_key,
    quota_exhausted,
)


class AnthropicProvider(Provider):
    name = "anthropic"

    def __init__(
        self,
        model: str,
        settings: GenerationSettings,
        *,
        base_url: str | None = None,
        max_retries: int = 4,
        http_client: Any = None,
        api_key: str | None = None,
    ):
        super().__init__(model, settings)
        if settings.temperature is not None:
            self.drop_temperature("not sent: the Messages API takes no temperature since API version 2026-10-21")
        key = env_key("ANTHROPIC_API_KEY", given=api_key)
        self._secrets = (key,)
        self.base_url = base_url or os.environ.get("ANTHROPIC_BASE_URL") or None
        self.client = anthropic.Anthropic(
            api_key=key, base_url=self.base_url, max_retries=max_retries, timeout=600.0, http_client=http_client
        )

    def complete(self, system: str, messages: list[Message], *, context: RequestContext) -> Completion:
        kwargs: dict[str, Any] = {
            "model": self.model,
            "max_tokens": self.generation.max_tokens,
            "system": [{"type": "text", "text": system}],
            "messages": [{"role": m.role, "content": m.content} for m in messages],
            "cache_control": {"type": "ephemeral"},
        }
        if self.generation.effort:
            kwargs["output_config"] = {"effort": self.generation.effort}
        start = time.monotonic()
        try:
            response = self.client.messages.create(**kwargs)
        except anthropic.APIStatusError as e:
            message = self.redact(f"Anthropic API answered {e.status_code}: {e.message}")
            if quota_exhausted(e.status_code, f"{e.message} {e.response.text}"):
                raise QuotaExhausted(message) from None
            raise ProviderError(message) from None
        except anthropic.APIConnectionError as e:
            raise ProviderError(self.redact(f"can't reach the Anthropic API: {e}")) from None
        seconds = round(time.monotonic() - start, 3)
        text = "".join(block.text for block in response.content if block.type == "text")
        usage = response.usage
        cache_write = getattr(usage, "cache_creation_input_tokens", None) or 0
        cache_read = getattr(usage, "cache_read_input_tokens", None) or 0
        return Completion(
            text=text,
            model=response.model,
            input_tokens=(usage.input_tokens or 0) + cache_write + cache_read,
            output_tokens=usage.output_tokens,
            stop_reason=response.stop_reason,
            seconds=seconds,
            usage={
                "input_tokens": usage.input_tokens,
                "cache_creation_input_tokens": cache_write,
                "cache_read_input_tokens": cache_read,
                "output_tokens": usage.output_tokens,
            },
        )

    def describe(self) -> dict[str, Any]:
        return {**super().describe(), "base_url": self.base_url or "default"}
