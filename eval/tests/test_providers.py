"""Provider adapters against a local fake API (no network, no keys)."""

from __future__ import annotations

import json
from pathlib import Path

import pytest

from chaox_eval.providers import (
    GenerationSettings,
    Message,
    ProviderError,
    QuotaExhausted,
    RequestContext,
    default_model,
    make_provider,
)
from chaox_eval.providers.anthropic import AnthropicProvider
from chaox_eval.providers.base import quota_exhausted
from chaox_eval.providers.gemini import GeminiProvider
from chaox_eval.providers.openai import OpenAIProvider
from chaox_eval.providers.stub import StubProvider

CTX = RequestContext("bouncing_ball", "new", 1, 1)
CONVERSATION = [
    Message("user", "Simulate a ball."),
    Message("assistant", "```python\nx\n```"),
    Message("user", "Fix it."),
]
SETTINGS = GenerationSettings(temperature=0.4, max_tokens=1234)


def no_sleep(seconds: float) -> None:
    pass


# --- Anthropic ----------------------------------------------------------------------------------------------


def anthropic_message(text: str) -> dict:
    return {
        "id": "msg_1",
        "type": "message",
        "role": "assistant",
        "model": "claude-opus-5-5",
        "content": [{"type": "thinking", "thinking": "", "signature": "s"}, {"type": "text", "text": text}],
        "stop_reason": "end_turn",
        "stop_sequence": None,
        "usage": {
            "input_tokens": 10,
            "output_tokens": 20,
            "cache_creation_input_tokens": 100,
            "cache_read_input_tokens": 5,
        },
    }


def test_anthropic_request_and_usage(fake_api, monkeypatch) -> None:
    monkeypatch.setenv("ANTHROPIC_API_KEY", "sk-ant-test-key")
    fake_api.reply(200, anthropic_message("Here:\n```python\nx = 1\n```"))
    provider = AnthropicProvider("claude-opus-5-5", GenerationSettings(0.4, 1234, effort="high"), base_url=fake_api.url)
    completion = provider.complete("SYSTEM", CONVERSATION, context=CTX)

    (request,) = fake_api.requests
    assert request.path == "/v1/messages"
    assert "sk-ant-test-key" in (request.headers.get("x-api-key", "") + request.headers.get("authorization", ""))
    body = request.body
    assert body["model"] == "claude-opus-5-5" and body["max_tokens"] == 1234
    assert body["system"] == [{"type": "text", "text": "SYSTEM"}]
    assert [m["role"] for m in body["messages"]] == ["user", "assistant", "user"]
    assert body["cache_control"] == {"type": "ephemeral"}
    assert body["output_config"] == {"effort": "high"}
    assert "temperature" not in body  # the Messages API no longer takes it

    assert completion.text == "Here:\n```python\nx = 1\n```"
    assert completion.model == "claude-opus-5-5" and completion.stop_reason == "end_turn"
    assert completion.input_tokens == 115 and completion.output_tokens == 20
    assert provider.describe()["temperature"] is None
    assert "sk-ant" not in json.dumps(provider.describe())


def test_anthropic_retries_then_reports_errors_without_the_key(fake_api, monkeypatch) -> None:
    monkeypatch.setenv("ANTHROPIC_API_KEY", "sk-ant-test-key")
    fake_api.reply(
        429, {"type": "error", "error": {"type": "rate_limit_error", "message": "slow down"}}, {"retry-after": "0"}
    )
    fake_api.reply(200, anthropic_message("ok"))
    provider = AnthropicProvider("claude-opus-5-5", SETTINGS, base_url=fake_api.url, max_retries=2)
    assert provider.complete("s", CONVERSATION, context=CTX).text == "ok"
    assert len(fake_api.requests) == 2

    fake_api.reply(
        401,
        {"type": "error", "error": {"type": "authentication_error", "message": "invalid x-api-key sk-ant-test-key"}},
    )
    with pytest.raises(ProviderError) as err:
        provider.complete("s", CONVERSATION, context=CTX)
    assert "401" in str(err.value) and "sk-ant-test-key" not in str(err.value)


def test_anthropic_needs_a_key(monkeypatch) -> None:
    monkeypatch.delenv("ANTHROPIC_API_KEY", raising=False)
    with pytest.raises(ProviderError, match="ANTHROPIC_API_KEY"):
        AnthropicProvider("claude-opus-5-5", SETTINGS)


# --- OpenAI-compatible --------------------------------------------------------------------------------------


def openai_answer(content) -> dict:
    return {
        "id": "c1",
        "model": "some-model-2026",
        "choices": [{"index": 0, "message": {"role": "assistant", "content": content}, "finish_reason": "stop"}],
        "usage": {"prompt_tokens": 50, "completion_tokens": 7},
    }


def test_openai_request_and_usage(fake_api, monkeypatch) -> None:
    monkeypatch.setenv("OPENAI_API_KEY", "sk-oa-test-key")
    monkeypatch.delenv("OPENAI_MAX_TOKENS_FIELD", raising=False)
    fake_api.reply(200, openai_answer("```python\nx = 1\n```"))
    provider = OpenAIProvider("some-model", SETTINGS, base_url=fake_api.url + "/v1/")
    completion = provider.complete("SYSTEM", CONVERSATION, context=CTX)

    (request,) = fake_api.requests
    assert request.path == "/v1/chat/completions"
    assert request.headers["authorization"] == "Bearer sk-oa-test-key"
    body = request.body
    assert body["messages"][0] == {"role": "system", "content": "SYSTEM"}
    assert [m["role"] for m in body["messages"][1:]] == ["user", "assistant", "user"]
    assert body["temperature"] == 0.4 and body["max_tokens"] == 1234  # a non-OpenAI server: max_tokens
    assert completion.text == "```python\nx = 1\n```" and completion.model == "some-model-2026"
    assert (completion.input_tokens, completion.output_tokens, completion.stop_reason) == (50, 7, "stop")


def test_openai_field_names_parts_and_no_temperature(fake_api, monkeypatch) -> None:
    monkeypatch.delenv("OPENAI_API_KEY", raising=False)
    monkeypatch.setenv("OPENAI_MAX_TOKENS_FIELD", "max_completion_tokens")
    fake_api.reply(200, openai_answer([{"type": "text", "text": "a"}, {"type": "text", "text": "b"}]))
    settings = GenerationSettings(temperature=None, max_tokens=99, effort="medium")
    provider = OpenAIProvider("m", settings, base_url=fake_api.url)
    assert provider.complete("s", CONVERSATION, context=CTX).text == "ab"
    body = fake_api.requests[0].body
    assert body["max_completion_tokens"] == 99 and "temperature" not in body and "max_tokens" not in body
    assert body["reasoning_effort"] == "medium"
    assert "authorization" not in fake_api.requests[0].headers  # local servers need no key
    assert OpenAIProvider("m", SETTINGS, base_url="https://api.openai.com/v1").tokens_field == "max_completion_tokens"


def test_openai_retries_server_errors_and_redacts_the_key(fake_api, monkeypatch) -> None:
    monkeypatch.setenv("OPENAI_API_KEY", "sk-oa-test-key")
    fake_api.reply(503, {"error": "busy"}, {"retry-after": "0"})
    fake_api.reply(200, openai_answer("ok"))
    provider = OpenAIProvider("m", SETTINGS, base_url=fake_api.url, sleep=no_sleep)
    assert provider.complete("s", CONVERSATION, context=CTX).text == "ok"

    fake_api.reply(400, {"error": {"message": "bad request from Bearer sk-oa-test-key"}})
    with pytest.raises(ProviderError) as err:
        provider.complete("s", CONVERSATION, context=CTX)
    assert "400" in str(err.value) and "sk-oa-test-key" not in str(err.value) and "[redacted]" in str(err.value)

    for _ in range(5):
        fake_api.reply(500, {"error": "down"})
    with pytest.raises(ProviderError, match="gave up after 5 attempts"):
        provider.complete("s", CONVERSATION, context=CTX)

    fake_api.reply(200, {"choices": []})
    with pytest.raises(ProviderError, match="no choices"):
        provider.complete("s", CONVERSATION, context=CTX)
    fake_api.reply(200, "not json")
    with pytest.raises(ProviderError, match="other than JSON"):
        provider.complete("s", CONVERSATION, context=CTX)


# --- Gemini -------------------------------------------------------------------------------------------------


def test_gemini_request_and_usage(fake_api, monkeypatch) -> None:
    monkeypatch.setenv("GEMINI_API_KEY", "gm-test-key")
    fake_api.reply(
        200,
        {
            "candidates": [
                {
                    "content": {
                        "role": "model",
                        "parts": [
                            {"text": "thinking...", "thought": True},
                            {"text": "Here:\n"},
                            {"text": "```python\nx = 1\n```"},
                        ],
                    },
                    "finishReason": "STOP",
                }
            ],
            "usageMetadata": {"promptTokenCount": 300, "candidatesTokenCount": 40, "thoughtsTokenCount": 60},
            "modelVersion": "gemini-3.8-flash-001",
        },
    )
    provider = GeminiProvider("gemini-3.8-flash", SETTINGS, base_url=fake_api.url)
    completion = provider.complete("SYSTEM", CONVERSATION, context=CTX)

    (request,) = fake_api.requests
    assert request.path == "/v1beta/models/gemini-3.8-flash:generateContent"
    assert request.headers["x-goog-api-key"] == "gm-test-key"
    assert "key=" not in request.path  # the key never goes in the URL
    body = request.body
    assert body["systemInstruction"] == {"parts": [{"text": "SYSTEM"}]}
    assert [c["role"] for c in body["contents"]] == ["user", "model", "user"]
    assert body["generationConfig"] == {"maxOutputTokens": 1234, "temperature": 0.4}
    assert completion.text == "Here:\n```python\nx = 1\n```"
    assert completion.model == "gemini-3.8-flash-001" and completion.stop_reason == "STOP"
    assert (completion.input_tokens, completion.output_tokens) == (300, 100)  # thinking counts as output


def test_gemini_blocked_prompt_and_errors(fake_api, monkeypatch) -> None:
    monkeypatch.setenv("GEMINI_API_KEY", "gm-test-key")
    fake_api.reply(200, {"promptFeedback": {"blockReason": "SAFETY"}, "usageMetadata": {"promptTokenCount": 3}})
    provider = GeminiProvider(
        "gemini-3.8-flash", GenerationSettings(temperature=None), base_url=fake_api.url, sleep=no_sleep
    )
    blocked = provider.complete("s", CONVERSATION, context=CTX)
    assert blocked.text == "" and blocked.stop_reason == "blocked: SAFETY" and blocked.output_tokens is None
    assert "temperature" not in fake_api.requests[0].body["generationConfig"]

    fake_api.reply(429, {"error": {"message": "quota"}}, {"retry-after": "0"})
    fake_api.reply(403, {"error": {"message": "key gm-test-key is not allowed"}})
    with pytest.raises(ProviderError) as err:
        provider.complete("s", CONVERSATION, context=CTX)
    assert "403" in str(err.value) and "gm-test-key" not in str(err.value)
    fake_api.reply(200, {"usageMetadata": {}})
    with pytest.raises(ProviderError, match="no candidates"):
        provider.complete("s", CONVERSATION, context=CTX)


# --- Quota exhausted vs rate limited --------------------------------------------------------------------------


def gemini_429(description: str, quota_id: str, value: str, delay: str = "37s") -> dict:
    """A Gemini 429 as the API sends it: the same message for a rate limit and a used-up quota, and the details."""
    return {
        "error": {
            "code": 429,
            "message": "You exceeded your current quota, please check your plan and billing details. "
            "For more information on this error, head to: https://ai.google.dev/gemini-api/docs/rate-limits.\n"
            "* Quota exceeded for metric: generativelanguage.googleapis.com/generate_content_free_tier_requests, "
            f"limit: {value}, model: gemini-3.8-flash, description: {description}\nPlease retry in 37.1s.",
            "status": "RESOURCE_EXHAUSTED",
            "details": [
                {
                    "@type": "type.googleapis.com/google.rpc.QuotaFailure",
                    "violations": [
                        {
                            "quotaMetric": "generativelanguage.googleapis.com/generate_content_free_tier_requests",
                            "quotaId": quota_id,
                            "quotaDimensions": {"location": "global", "model": "gemini-3.8-flash"},
                            "quotaValue": value,
                        }
                    ],
                },
                {"@type": "type.googleapis.com/google.rpc.RetryInfo", "retryDelay": delay},
            ],
        }
    }


GEMINI_PER_MINUTE = gemini_429(
    "Generate content requests per minute limit exceeded on Free Tier",
    "GenerateRequestsPerMinutePerProjectPerModel-FreeTier",
    "5",
)
GEMINI_PER_DAY = gemini_429(
    "Generate content requests per day limit exceeded on Free Tier",
    "GenerateRequestsPerDayPerProjectPerModel-FreeTier",
    "20",
)
GEMINI_NONE = gemini_429(  # a model the free tier doesn't include: a quota of zero, even per minute
    "Generate content requests per minute limit exceeded on Free Tier",
    "GenerateRequestsPerMinutePerProjectPerModel-FreeTier",
    "0",
)
OPENAI_QUOTA = {
    "error": {
        "message": "You exceeded your current quota, please check your plan and billing details.",
        "type": "insufficient_quota",
        "param": None,
        "code": "insufficient_quota",
    }
}
OPENAI_RATE = {
    "error": {
        "message": "Rate limit reached for some-model in organization org-1 on tokens per min (TPM): Limit 30000, "
        "Used 29000, Requested 2000. Please try again in 2s.",
        "type": "tokens",
        "code": "rate_limit_exceeded",
    }
}
ANTHROPIC_CREDIT = {
    "type": "error",
    "error": {
        "type": "invalid_request_error",
        "message": "Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing to "
        "upgrade or purchase credits.",
    },
}


@pytest.mark.parametrize(
    ("status", "body", "quota"),
    [
        (429, GEMINI_PER_DAY, True),
        (429, GEMINI_NONE, True),
        (429, GEMINI_PER_MINUTE, False),
        (429, OPENAI_QUOTA, True),
        (429, OPENAI_RATE, False),
        (429, {"error": {"message": "Rate limit reached on requests per day (RPD): Limit 200"}}, True),
        (400, ANTHROPIC_CREDIT, True),
        (429, {"type": "error", "error": {"type": "rate_limit_error", "message": "50,000 tokens per minute"}}, False),
        (402, {"error": {"message": "Insufficient credits"}}, True),
        (429, {"error": {"message": "quota"}}, False),
        (500, OPENAI_QUOTA, False),
        (401, {"error": {"message": "invalid key"}}, False),
    ],
)
def test_a_used_up_quota_is_told_from_a_rate_limit(status: int, body: dict, quota: bool) -> None:
    assert quota_exhausted(status, json.dumps(body, indent=2)) is quota


def test_the_first_eval_runs_errors_were_quota_errors() -> None:
    # As the first real run recorded them (cut at 500 characters): a daily quota, and a quota of zero.
    head = (
        '{\n  "error": {\n    "code": 429,\n    "message": "You exceeded your current quota, please check your plan '
        "and billing details. For more information on this error, head to: https://ai.google.dev/gemini-api/docs/"
        "rate-limits. To monitor your current usage, head to: https://ai.dev/rate-limit. \\n* Quota exceeded for "
        "metric: generativelanguage.googleapis.com/generate_content_free_tier_requests, "
    )
    assert quota_exhausted(
        429, head + "limit: 20, model: gemini-3.8-flash, description: Generate content requests per day"
    )
    assert quota_exhausted(429, head + "limit: 0, model: gemini-3.1-pro, description: Generate content requests per d")
    assert not quota_exhausted(
        429, head + "limit: 5, model: gemini-3.8-flash, description: Generate content requests per minute"
    )


def test_a_used_up_quota_is_not_retried(fake_api, monkeypatch) -> None:
    monkeypatch.setenv("OPENAI_API_KEY", "sk-oa-test-key")
    sleeps: list[float] = []
    fake_api.reply(429, {**OPENAI_QUOTA, "note": "org of sk-oa-test-key"})
    provider = OpenAIProvider("m", SETTINGS, base_url=fake_api.url, sleep=sleeps.append)

    with pytest.raises(QuotaExhausted) as err:
        provider.complete("s", CONVERSATION, context=CTX)

    assert len(fake_api.requests) == 1 and sleeps == []
    assert "insufficient_quota" in str(err.value) and "sk-oa-test-key" not in str(err.value)


def test_a_rate_limit_waits_as_long_as_gemini_asks_and_a_daily_quota_stops(fake_api, monkeypatch) -> None:
    monkeypatch.setenv("GEMINI_API_KEY", "gm-test-key")
    sleeps: list[float] = []
    provider = GeminiProvider("gemini-3.8-flash", SETTINGS, base_url=fake_api.url, sleep=sleeps.append)
    fake_api.reply(429, GEMINI_PER_MINUTE)
    fake_api.reply(429, gemini_429("requests per minute", "GenerateRequestsPerMinutePerProjectPerModel", "5", "500s"))
    fake_api.reply(200, {"candidates": [{"content": {"parts": [{"text": "ok"}]}, "finishReason": "STOP"}]})

    assert provider.complete("s", CONVERSATION, context=CTX).text == "ok"
    assert sleeps == [37.0, 120.0], "the retryDelay it gives, at most two minutes"

    fake_api.reply(429, GEMINI_PER_DAY)
    with pytest.raises(QuotaExhausted, match="per day"):
        provider.complete("s", CONVERSATION, context=CTX)
    assert len(fake_api.requests) == 4 and len(sleeps) == 2


def test_anthropic_without_credit_is_a_quota_error(fake_api, monkeypatch) -> None:
    monkeypatch.setenv("ANTHROPIC_API_KEY", "sk-ant-test-key")
    fake_api.reply(400, ANTHROPIC_CREDIT)
    provider = AnthropicProvider("claude-opus-5-5", SETTINGS, base_url=fake_api.url, max_retries=2)

    with pytest.raises(QuotaExhausted, match="credit balance is too low"):
        provider.complete("s", CONVERSATION, context=CTX)
    assert len(fake_api.requests) == 1

    fake_api.reply(400, {"type": "error", "error": {"type": "invalid_request_error", "message": "max_tokens: too big"}})
    with pytest.raises(ProviderError) as err:
        provider.complete("s", CONVERSATION, context=CTX)
    assert not isinstance(err.value, QuotaExhausted)


def test_gemini_needs_a_key(monkeypatch) -> None:
    monkeypatch.delenv("GEMINI_API_KEY", raising=False)
    monkeypatch.delenv("GOOGLE_API_KEY", raising=False)
    with pytest.raises(ProviderError, match="GEMINI_API_KEY or GOOGLE_API_KEY"):
        GeminiProvider("gemini-3.8-flash", SETTINGS)


# --- stub and factory ---------------------------------------------------------------------------------------


def test_stub_answers_with_references_by_default() -> None:
    stub = StubProvider(SETTINGS)
    new = stub.complete("s", CONVERSATION, context=CTX)
    assert "import chaox as cx" in new.text and new.model == "stub" and new.input_tokens > 0


def test_stub_script_gives_a_reply_per_attempt(tmp_path: Path) -> None:
    script = {"bouncing_ball/new": ["first", "{broken}", "{reference}"], "*/other": ["no code here"]}
    stub = StubProvider(SETTINGS, script=script)
    replies = [stub.complete("s", [], context=RequestContext("bouncing_ball", "new", 1, k)).text for k in (1, 2, 3, 4)]
    assert replies[0] == "first"
    assert "Broken:" in replies[1] and "Broken:" not in replies[2]
    assert replies[3] == replies[2]  # the last reply repeats
    assert stub.complete("s", [], context=RequestContext("ising", "other", 1, 1)).text == "no code here"
    with pytest.raises(ProviderError, match="no broken code for missing"):
        StubProvider(SETTINGS, script={"*": ["{broken}"]}).complete(
            "s", [], context=RequestContext("missing", "new", 1, 1)
        )

    path = tmp_path / "script.json"
    path.write_text(json.dumps(script))
    assert StubProvider.from_file(SETTINGS, path).script == script
    path.write_text(json.dumps({"x": "not a list"}))
    with pytest.raises(ValueError, match="list of replies"):
        StubProvider.from_file(SETTINGS, path)


def test_make_provider(monkeypatch) -> None:
    assert make_provider("stub", None, SETTINGS).name == "stub"
    with pytest.raises(ProviderError, match="unknown provider"):
        make_provider("nope", None, SETTINGS)
    monkeypatch.delenv("CHAOX_EVAL_OPENAI_MODEL", raising=False)
    with pytest.raises(ProviderError, match="choose a model for openai"):
        make_provider("openai", None, SETTINGS)
    assert default_model("gemini") == "gemini-3.8-flash"
    monkeypatch.setenv("CHAOX_EVAL_GEMINI_MODEL", "gemini-3.1-pro-preview")
    assert default_model("gemini") == "gemini-3.1-pro-preview"
    monkeypatch.setenv("GEMINI_API_KEY", "gm-test-key")
    provider = make_provider("gemini", None, SETTINGS)
    assert provider.model == "gemini-3.1-pro-preview" and "gm-test-key" not in json.dumps(provider.describe())


# --- temperature and keys -----------------------------------------------------------------------------------


def test_openai_reasoning_models_get_no_temperature(fake_api, monkeypatch) -> None:
    monkeypatch.delenv("OPENAI_API_KEY", raising=False)
    fake_api.reply(200, openai_answer("ok"))
    provider = OpenAIProvider("o3-mini", SETTINGS, base_url=fake_api.url)
    completion = provider.complete("s", CONVERSATION, context=CTX)
    assert "temperature" not in fake_api.requests[0].body and completion.temperature is None
    described = provider.describe()
    assert described["temperature"] is None and described["temperature_requested"] == 0.4
    assert "reasoning models" in described["temperature_note"]
    assert OpenAIProvider("gpt-4.1", SETTINGS, base_url=fake_api.url).generation.temperature == 0.4


def test_a_refused_temperature_is_dropped_and_recorded(fake_api, monkeypatch) -> None:
    monkeypatch.delenv("OPENAI_API_KEY", raising=False)
    refusal = {"error": {"message": "Unsupported value: 'temperature' does not support 0.4 with this model."}}
    fake_api.reply(400, refusal)
    fake_api.reply(200, openai_answer("ok"))
    provider = OpenAIProvider("some-model", SETTINGS, base_url=fake_api.url, sleep=no_sleep)
    completion = provider.complete("s", CONVERSATION, context=CTX)
    assert completion.text == "ok" and completion.temperature is None
    assert fake_api.requests[0].body["temperature"] == 0.4 and "temperature" not in fake_api.requests[1].body
    assert provider.describe()["temperature_note"].startswith("dropped after the API refused it")
    # Later calls don't send it either; other refusals still fail.
    fake_api.reply(400, {"error": {"message": "max_tokens is too large"}})
    with pytest.raises(ProviderError, match="400"):
        provider.complete("s", CONVERSATION, context=CTX)
    assert "temperature" not in fake_api.requests[2].body

    monkeypatch.setenv("GEMINI_API_KEY", "gm-test-key")
    fake_api.reply(400, {"error": {"message": "temperature is not supported for this model"}})
    fake_api.reply(200, {"candidates": [{"content": {"parts": [{"text": "hi"}]}, "finishReason": "STOP"}]})
    gemini = GeminiProvider("gemini-x", SETTINGS, base_url=fake_api.url, sleep=no_sleep)
    assert gemini.complete("s", CONVERSATION, context=CTX).text == "hi"
    assert "temperature" not in fake_api.requests[-1].body["generationConfig"]
    assert gemini.describe()["temperature"] is None


def test_keys_can_come_from_the_key_command(fake_api, monkeypatch) -> None:
    monkeypatch.delenv("GEMINI_API_KEY", raising=False)
    monkeypatch.delenv("GOOGLE_API_KEY", raising=False)
    fake_api.reply(200, {"candidates": [{"content": {"parts": [{"text": "hi"}]}, "finishReason": "STOP"}]})
    provider = GeminiProvider("gemini-x", SETTINGS, base_url=fake_api.url, api_key="gm-from-command")
    provider.complete("s", CONVERSATION, context=CTX)
    assert fake_api.requests[0].headers["x-goog-api-key"] == "gm-from-command"
    assert provider.redact("echo gm-from-command") == "echo [redacted]"
    monkeypatch.delenv("ANTHROPIC_API_KEY", raising=False)
    anthropic = AnthropicProvider("claude-opus-5-5", SETTINGS, base_url=fake_api.url, api_key="sk-from-command")
    described = anthropic.describe()
    assert described["temperature"] is None and described["temperature_requested"] == 0.4
    assert "2026-10-21" in described["temperature_note"]
