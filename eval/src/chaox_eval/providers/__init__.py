"""Model providers: Anthropic, OpenAI-compatible, Gemini, and a stub that needs no key.

Keys come from the environment only and never reach results, logs or the sandbox. Default models can be set
per provider with ``CHAOX_EVAL_<PROVIDER>_MODEL``.
"""

from __future__ import annotations

import os
from pathlib import Path

from .base import (
    MAX_QUOTA_ERRORS,
    Completion,
    GenerationSettings,
    Message,
    Provider,
    ProviderError,
    QuotaExhausted,
    RequestContext,
)

PROVIDERS = ("stub", "anthropic", "openai", "gemini")
DEFAULT_MODELS = {"anthropic": "claude-opus-5-5", "gemini": "gemini-3.8-flash", "openai": None, "stub": "stub"}


def default_model(provider: str) -> str | None:
    return os.environ.get(f"CHAOX_EVAL_{provider.upper()}_MODEL", "").strip() or DEFAULT_MODELS.get(provider)


def make_provider(
    name: str,
    model: str | None,
    settings: GenerationSettings,
    *,
    stub_script: Path | None = None,
    api_key: str | None = None,
) -> Provider:
    if name not in PROVIDERS:
        raise ProviderError(f"unknown provider {name!r} ({', '.join(PROVIDERS)})")
    if name == "stub":
        from .stub import StubProvider

        return StubProvider.from_file(settings, stub_script) if stub_script else StubProvider(settings)
    model = model or default_model(name)
    if not model:
        raise ProviderError(f"choose a model for {name}: --model or CHAOX_EVAL_{name.upper()}_MODEL")
    if name == "anthropic":
        from .anthropic import AnthropicProvider

        return AnthropicProvider(model, settings, api_key=api_key)
    if name == "openai":
        from .openai import OpenAIProvider

        return OpenAIProvider(model, settings, api_key=api_key)
    from .gemini import GeminiProvider

    return GeminiProvider(model, settings, api_key=api_key)


__all__ = [
    "DEFAULT_MODELS",
    "MAX_QUOTA_ERRORS",
    "PROVIDERS",
    "Completion",
    "GenerationSettings",
    "Message",
    "Provider",
    "ProviderError",
    "QuotaExhausted",
    "RequestContext",
    "default_model",
    "make_provider",
]
