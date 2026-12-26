"""The provider interface: one non-streaming chat completion per call, with usage and timing."""

from __future__ import annotations

import os
import random
import re
import time
from abc import ABC, abstractmethod
from collections.abc import Callable
from dataclasses import dataclass, field, replace
from typing import Any, Literal

Role = Literal["user", "assistant"]


@dataclass(frozen=True)
class Message:
    role: Role
    content: str


@dataclass(frozen=True)
class RequestContext:
    """Who is asking: the stub provider answers by task and arm; real providers ignore it."""

    task: str
    arm: str
    repeat: int
    attempt: int


@dataclass
class Completion:
    text: str
    model: str  # as the API reports it
    input_tokens: int | None = None
    output_tokens: int | None = None
    stop_reason: str | None = None
    seconds: float = 0.0
    usage: dict[str, Any] = field(default_factory=dict)  # the provider's own usage fields (cache, thinking)
    temperature: float | None = None  # what was sent (None: the provider's default)


class ProviderError(RuntimeError):
    """The provider failed (after retries): infrastructure, not the model's answer."""


class RequestRejected(ProviderError):
    """The API refused the request (a 4xx other than rate limits): ``status`` and the response ``body``."""

    def __init__(self, message: str, status: int, body: str):
        super().__init__(message)
        self.status = status
        self.body = body


class QuotaExhausted(ProviderError):
    """The account is out of quota or credit (see ``quota_exhausted``): waiting won't help, so it isn't retried, and a
    few of them in a row stop the eval (``--max-quota-errors``)."""


# Quota errors in a row (no reply between) that stop the eval by default: one could be a fluke, three aren't.
MAX_QUOTA_ERRORS = 3


# Signs, in an error answer, that the quota or credit is used up rather than a rate limit hit: OpenAI's
# insufficient_quota, Anthropic's low credit balance and spend limits, OpenRouter's credits, and Gemini's per-day
# quotas or a quota of zero (its QuotaFailure details name the quota, "...PerDay...", and its value).
_QUOTA = re.compile(
    r"insufficient[_ ]quota|billing_error|credit balance is too low|insufficient credits"
    r"|reached your specified api usage limits|per ?day|\"quotaValue\"\s*:\s*\"0\"|\blimit:\s*0\b",
    re.IGNORECASE,
)
# Gemini says "You exceeded your current quota" for per-minute limits too: those are rate limits.
_RATE = re.compile(r"per ?minute|per ?second", re.IGNORECASE)


def quota_exhausted(status: int, body: str) -> bool:
    """Whether an error answer (HTTP ``status``, response ``body``) says the account's quota or credit is used up, as
    opposed to a rate limit (requests or tokens per minute), which passes after a wait."""
    if status == 402:  # Payment Required: no credit left
        return True
    if status not in (400, 403, 429):
        return False
    if _QUOTA.search(body):
        return True
    return "exceeded your current quota" in body.lower() and not _RATE.search(body)


@dataclass(frozen=True)
class GenerationSettings:
    temperature: float | None = 0.4  # Eval default. None leaves it to the provider.
    max_tokens: int = 32768  # Same default as Ai:Agent:MaxOutputTokens.
    effort: str | None = None  # how much the model thinks (not for gemini)


class Provider(ABC):
    name: str

    def __init__(self, model: str, settings: GenerationSettings):
        self.model = model
        self.generation = settings
        self.requested_temperature = settings.temperature
        self.temperature_note: str | None = None
        self._secrets: tuple[str, ...] = ()

    def drop_temperature(self, why: str) -> None:
        """Stop sending a temperature (the model or API refuses one), and say why in the results."""
        if self.generation.temperature is not None or self.temperature_note is None:
            self.generation = replace(self.generation, temperature=None)
            self.temperature_note = why

    @abstractmethod
    def complete(self, system: str, messages: list[Message], *, context: RequestContext) -> Completion: ...

    def describe(self) -> dict[str, Any]:
        """What results record about the provider: never keys or headers."""
        out = {
            "provider": self.name,
            "model": self.model,
            "temperature": self.generation.temperature,
            "max_tokens": self.generation.max_tokens,
            "effort": self.generation.effort,
        }
        if self.temperature_note:
            out["temperature_requested"] = self.requested_temperature
            out["temperature_note"] = self.temperature_note
        return out

    def redact(self, text: str) -> str:
        for secret in self._secrets:
            if secret:
                text = text.replace(secret, "[redacted]")
        return text


def env_key(*names: str, given: str | None = None) -> str:
    """The key passed in (from ``--key-command``), else the first of ``names`` set in the environment."""
    if given:
        return given.strip()
    for name in names:
        value = os.environ.get(name, "").strip()
        if value:
            return value
    raise ProviderError(f"set {' or '.join(names)} to use this provider")


def with_retries[T](
    call: Callable[[], T],
    *,
    retryable: Callable[[Exception], float | None],
    attempts: int = 5,
    sleep: Callable[[float], None] = time.sleep,
) -> T:
    """Call ``call``; on an error ``retryable`` gives a delay for (or None), back off and try again."""
    for attempt in range(attempts):
        try:
            return call()
        except Exception as e:
            delay = retryable(e)
            if delay is None or attempt == attempts - 1:
                raise
            sleep(delay if delay > 0 else min(60.0, 2.0 * 2**attempt) * (0.5 + random.random()))
    raise AssertionError("unreachable")
