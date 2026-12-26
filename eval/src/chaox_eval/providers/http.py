"""JSON over HTTP for the providers without an SDK here (OpenAI-compatible, Gemini), with retries.

Rate limits and server errors are retried with backoff, waiting as long as the server asks; an answer that says the
quota or credit is used up (``quota_exhausted``) raises ``QuotaExhausted`` at once, since waiting won't help.
"""

from __future__ import annotations

import re
from collections.abc import Callable
from typing import Any

import httpx2

from .base import ProviderError, QuotaExhausted, RequestRejected, quota_exhausted, with_retries

RETRY_STATUS = frozenset({408, 409, 429, 500, 502, 503, 504})


class _Retryable(Exception):
    def __init__(self, message: str, delay: float):
        super().__init__(message)
        self.delay = delay


# Gemini says how long to wait in the answer (google.rpc.RetryInfo), not in a Retry-After header.
_RETRY_DELAY = re.compile(r'"retryDelay"\s*:\s*"(\d+(?:\.\d+)?)s"')


def _retry_after(response: httpx2.Response) -> float:
    """How long the server asks to wait (Retry-After, or Gemini's retryDelay), at most 120 s; 0: back off as usual."""
    try:
        return min(120.0, max(0.0, float(response.headers.get("retry-after", ""))))
    except ValueError:
        pass
    found = _RETRY_DELAY.search(response.text)
    return min(120.0, float(found.group(1))) if found else 0.0


def post_json(
    client: httpx2.Client,
    url: str,
    *,
    headers: dict[str, str],
    body: dict[str, Any],
    redact: Callable[[str], str],
    label: str,
    attempts: int = 5,
    sleep: Callable[[float], None] | None = None,
) -> dict[str, Any]:
    def call() -> dict[str, Any]:
        try:
            response = client.post(url, headers=headers, json=body)
        except httpx2.TransportError as e:
            raise _Retryable(f"{label}: {type(e).__name__}: {e}", 0.0) from None
        if quota_exhausted(response.status_code, response.text):
            raise QuotaExhausted(redact(f"{label} answered {response.status_code}: {response.text[:1000]}"))
        if response.status_code in RETRY_STATUS:
            raise _Retryable(f"{label} answered {response.status_code}: {response.text[:500]}", _retry_after(response))
        if response.status_code >= 400:
            raise RequestRejected(
                redact(f"{label} answered {response.status_code}: {response.text[:1000]}"),
                response.status_code,
                redact(response.text[:4000]),
            )
        try:
            data = response.json()
        except ValueError:
            raise ProviderError(
                redact(f"{label} answered with something other than JSON: {response.text[:300]}")
            ) from None
        if not isinstance(data, dict):
            raise ProviderError(f"{label} answered with JSON that isn't an object")
        return data

    def retryable(error: Exception) -> float | None:
        return error.delay if isinstance(error, _Retryable) else None

    try:
        if sleep is None:
            return with_retries(call, retryable=retryable, attempts=attempts)
        return with_retries(call, retryable=retryable, attempts=attempts, sleep=sleep)
    except _Retryable as e:
        raise ProviderError(redact(f"{e} (gave up after {attempts} attempts)")) from None
