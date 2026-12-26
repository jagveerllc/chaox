"""The LLM bridge (C18): the simulation's cx.llm() calls reach the cloudrunner through the worker, with the token,
and only the answers come back."""

from __future__ import annotations

import json
import socket
import struct
import threading
import time
import urllib.error

import pytest

from chaox_worker import llm
from chaox_worker.client import Client
from conftest import FakeRunner, run_spec


def test_a_run_asks_through_the_worker_and_gets_the_answers(make_worker):
    w, runner = make_worker(run_spec(source="llm hello world"))
    assert w.run() == 0
    # The worker sent each batch once, with only the protocol's fields, authenticated with the task's token.
    assert (
        runner.llm_bodies
        == [{"maxTokens": 64, "prompts": ["hello", "world"], "system": "be brief", "temperature": 0.5}] * 2
    )
    llm_requests = [(m, p) for m, p, _ in runner.requests if p.endswith("/llm")]
    assert llm_requests == [("POST", "/v1/tasks/run-x/llm")] * 2
    summary = json.loads(runner.uploads["run.json"])["summary"]
    assert summary["provider"] == "BridgeProvider" and summary["argv"] == 7
    assert summary["answers"][0] == [
        {"text": "answer to hello", "model": "m", "input_tokens": 2, "output_tokens": 3},
        {"text": "answer to world", "model": "m", "input_tokens": 2, "output_tokens": 3},
    ]
    # The recording's llm.jsonl is uploaded with the other C4 files, before run.json.
    names = [p.split("/files/", 1)[1] for m, p, _ in runner.requests if m == "PUT"]
    assert "llm.jsonl" in names and names[-1] == "run.json"


def test_the_simulation_gets_answers_never_the_token(make_worker, monkeypatch):
    monkeypatch.setenv("CHAOX_TOKEN", "cxr_test")  # as if inherited
    w, runner = make_worker(run_spec(source="llm x"))
    # The cloudrunner's error mentions the token (it never does; if it did, it mustn't reach the simulation).
    runner.llm_answer = lambda body: (403, {"error": f"refused for Bearer {runner.token}", "code": "cap"})
    assert w.run() == 0
    run_json = runner.uploads["run.json"].decode()
    summary = json.loads(run_json)["summary"]
    assert summary["answers"][0] == {"code": "cap", "message": "refused for Bearer [redacted]"}
    assert runner.token not in run_json and runner.token not in runner.uploads["llm.jsonl"].decode()
    assert summary["seen"]["env"] is False and summary["seen"]["parent_environ"] in (None, False)


def test_a_check_gets_no_bridge(make_worker):
    w, runner = make_worker(run_spec(kind="check", source="ok", timeLimitSeconds=10))
    assert w.run() == 0
    assert runner.check_result["summary"]["argv"] == 6  # MODE SPEC OUT RESULT PROGRESS_FD, no LLM_FD


@pytest.mark.parametrize(
    ("status", "body", "code"),
    [
        (403, {"error": "the run has made its 2000 calls", "code": "cap"}, "cap"),
        (403, {"error": "AI isn't included in this workspace's plan", "code": "refused"}, "refused"),
        (403, {"error": "no"}, "refused"),
        (400, {"error": "prompts must be a list"}, "invalid"),
        (413, {"error": "body too large"}, "invalid"),
        (401, {"error": "invalid or expired task token"}, "unavailable"),
        (502, {"error": "the API couldn't be reached"}, "unavailable"),
        (504, {"error": "the model didn't answer in time"}, "timeout"),
    ],
)
def test_cloudrunner_errors_become_llm_errors_without_retrying(status, body, code):
    runner = FakeRunner(run_spec())
    try:
        runner.llm_answer = lambda _: (status, body)
        client = Client(runner.url, "run-x", runner.token)
        with pytest.raises(llm.LLMCallError) as info:
            client.llm({"maxTokens": 8, "prompts": ["p"]})
        assert info.value.code == code and info.value.message == body["error"]
        assert len(runner.llm_bodies) == 1  # a batch costs tokens: sent once
    finally:
        runner.close()


def test_a_busy_task_is_asked_again():
    runner = FakeRunner(run_spec())
    try:
        answers = iter([(429, {"error": "busy"}), (429, {"error": "busy"})])
        runner.llm_answer = lambda body: next(answers, (200, {"results": [{"text": "ok"}]}))
        client = Client(runner.url, "run-x", runner.token)
        client.sleep = lambda s: None
        assert client.llm({"maxTokens": 8, "prompts": ["p"]}) == {"results": [{"text": "ok"}]}
        assert len(runner.llm_bodies) == 3
    finally:
        runner.close()


def test_an_unreachable_cloudrunner_and_a_timeout():
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        port = s.getsockname()[1]
    with pytest.raises(llm.LLMCallError) as info:
        Client(f"http://127.0.0.1:{port}", "t", "cxr_tok").llm({"maxTokens": 1, "prompts": ["p"]})
    assert info.value.code == "unavailable" and "cxr_tok" not in info.value.message
    runner = FakeRunner(run_spec())
    try:
        runner.llm_answer = lambda body: (time.sleep(1), (200, {"results": []}))[1]
        client = Client(runner.url, "run-x", runner.token)
        client._llm_timeout = 0.2
        with pytest.raises(llm.LLMCallError) as info:
            client.llm({"maxTokens": 1, "prompts": ["p"]})
        assert info.value.code == "timeout"
    finally:
        runner.close()


# -- the bridge, driven as a misbehaving simulation would ---------------------------------------------------------


class Bridged:
    """A Bridge on one end of a socket pair; the test is the simulation on the other."""

    def __init__(self, answer=None) -> None:
        self.bodies: list[dict] = []
        self.answer = answer or (lambda body: {"results": [{"text": p} for p in body["prompts"]]})
        ours, self.sim = socket.socketpair()
        self.bridge = llm.Bridge(ours, self.call).start()

    def call(self, body):
        self.bodies.append(body)
        return self.answer(body)

    def ask(self, value):
        llm.send_frame(self.sim, value)
        return llm.recv_frame(self.sim, 1 << 20)

    def close(self):
        self.sim.close()
        self.bridge.close()


@pytest.mark.parametrize(
    ("request_", "message"),
    [
        ([], "a request must be a JSON object"),
        ({"maxTokens": 8}, "prompts must be a list of 1 to 64 texts"),
        ({"maxTokens": 8, "prompts": []}, "prompts must be a list of 1 to 64 texts"),
        ({"maxTokens": 8, "prompts": ["p"] * 65}, "prompts must be a list of 1 to 64 texts"),
        ({"maxTokens": 8, "prompts": [3]}, "every prompt must be text"),
        ({"maxTokens": 8, "prompts": ["x" * 32_001]}, "every prompt must be text"),
        ({"maxTokens": 0, "prompts": ["p"]}, "maxTokens must be a whole number"),
        ({"maxTokens": True, "prompts": ["p"]}, "maxTokens must be a whole number"),
        ({"maxTokens": 8, "prompts": ["p"], "temperature": "hot"}, "temperature must be a number"),
        ({"maxTokens": 8, "prompts": ["p"], "system": 1}, "system must be text"),
        ({"maxTokens": 8, "prompts": ["p"], "schema": ["object"]}, "schema must be a JSON object"),
        ({"maxTokens": 8, "prompts": ["p"], "schema": {"d": "x" * 32_768}}, "schema must be a JSON object of at most"),
        ({"maxTokens": 8, "prompts": ["p"], "model": ""}, "model must be a model id"),
        ({"maxTokens": 8, "prompts": ["p"], "model": "a b"}, "model must be a model id"),
        ({"maxTokens": 8, "prompts": ["p"], "model": "m" * 201}, "model must be a model id"),
        ({"maxTokens": 8, "prompts": ["p"], "model": 4}, "model must be a model id"),
    ],
)
def test_bad_requests_are_refused_without_a_call(request_, message):
    b = Bridged()
    try:
        reply = b.ask(request_)
        assert reply["error"]["code"] == "invalid" and message in reply["error"]["message"]
        assert b.bodies == []
    finally:
        b.close()


def test_only_known_fields_go_out_and_come_back():
    def answer(body):
        return {
            "results": [
                {"text": "a", "model": "m", "inputTokens": 1, "outputTokens": 2, "note": "n" * 600, "secret": "x"}
            ],
            "token": "cxr_leak",
        }

    b = Bridged(answer)
    try:
        reply = b.ask({"maxTokens": 8, "prompts": ["p"], "url": "http://elsewhere", "headers": {"x": "y"}})
        assert b.bodies == [{"maxTokens": 8, "prompts": ["p"]}]
        assert reply == {
            "results": [{"text": "a", "model": "m", "inputTokens": 1, "outputTokens": 2, "note": "n" * 500}]
        }
    finally:
        b.close()


def test_a_schema_goes_through_with_the_batch(cx):
    schema = {"type": "object", "properties": {"action": {"enum": ["buy", "sell"]}}}
    b = Bridged(lambda body: {"results": [{"text": "{}", "model": "m", "inputTokens": 1, "outputTokens": 1}] * 2})
    provider = provider_of(b)
    try:
        requests = [cx.LLMRequest("s", p, 8, None) for p in ("a", "b")]
        for request in requests:
            request.schema = schema
        provider.complete(requests)
        provider.complete([cx.LLMRequest("s", "c", 8, None)] * 2)  # a runtime request without one
        assert b.bodies == [
            {"maxTokens": 8, "prompts": ["a", "b"], "system": "s", "schema": schema},
            {"maxTokens": 8, "prompts": ["c", "c"], "system": "s"},
        ]
    finally:
        b.close()


def test_a_model_goes_through_with_the_batch(cx):
    b = Bridged(lambda body: {"results": [{"text": "x", "model": "big", "inputTokens": 1, "outputTokens": 1}]})
    provider = provider_of(b)
    try:
        request = cx.LLMRequest(None, "a", 8, None)
        request.model = "gemini-4-neon"
        provider.complete([request])
        provider.complete([cx.LLMRequest(None, "b", 8, None)])
        assert b.bodies == [
            {"maxTokens": 8, "prompts": ["a"], "model": "gemini-4-neon"},
            {"maxTokens": 8, "prompts": ["b"]},
        ]
    finally:
        b.close()
    assert llm.check_request({"maxTokens": 8, "prompts": ["c"], "model": "anthropic/claude:x"}) == {
        "maxTokens": 8,
        "prompts": ["c"],
        "model": "anthropic/claude:x",
    }


def test_answers_that_dont_fit_and_failures_are_errors():
    b = Bridged(lambda body: {"results": []})
    try:
        assert b.ask({"maxTokens": 8, "prompts": ["p"]})["error"]["code"] == "unavailable"
        b.answer = lambda body: {"results": [{"error": {"code": "timeout", "message": "slow"}}, 5]}
        assert b.ask({"maxTokens": 8, "prompts": ["p", "q"]}) == {
            "results": [
                {"error": {"code": "timeout", "message": "slow"}},
                {"error": {"code": "provider", "message": "the server's answer has no text for this prompt"}},
            ]
        }

        def fail(body):
            raise RuntimeError("boom")

        b.answer = fail
        assert b.ask({"maxTokens": 8, "prompts": ["p"]}) == {
            "error": {"code": "unavailable", "message": "the call couldn't be made (RuntimeError)"}
        }
    finally:
        b.close()


def test_a_frame_too_large_or_not_json_ends_the_bridge():
    b = Bridged()
    try:
        b.sim.sendall(struct.pack(">I", llm.MAX_REQUEST_BYTES + 1))
        reply = llm.recv_frame(b.sim, 1 << 20)
        assert reply["error"]["code"] == "invalid" and "limit is" in reply["error"]["message"]
        assert b.sim.recv(1) == b""  # closed: nothing after a broken frame is trusted
    finally:
        b.close()
    b = Bridged()
    try:
        b.sim.sendall(struct.pack(">I", 3) + b"{{{")
        assert llm.recv_frame(b.sim, 1 << 20)["error"]["message"] == "the request was refused: a frame that isn't JSON"
        assert b.bodies == []
    finally:
        b.close()


def test_requests_are_served_one_at_a_time():
    active, most = [0], [0]
    lock = threading.Lock()

    def answer(body):
        with lock:
            active[0] += 1
            most[0] = max(most[0], active[0])
        time.sleep(0.02)
        with lock:
            active[0] -= 1
        return {"results": [{"text": "ok"}]}

    b = Bridged(answer)
    try:
        for _ in range(5):
            llm.send_frame(b.sim, {"maxTokens": 8, "prompts": ["p"]})  # sent before any answer
        replies = [llm.recv_frame(b.sim, 1 << 20) for _ in range(5)]
        assert all(
            r == {"results": [{"text": "ok", "model": None, "inputTokens": 0, "outputTokens": 0}]} for r in replies
        )
        assert most[0] == 1
    finally:
        b.close()


def test_the_simulation_side_raises_llm_errors(monkeypatch):
    import sys

    from conftest import FAKE_CHAOX

    monkeypatch.syspath_prepend(str(FAKE_CHAOX))
    sys.modules.pop("chaox", None)
    import chaox as cx

    request = cx.LLMRequest(None, "p", 8, None)
    b = Bridged(lambda body: {"results": [{"text": "ok", "model": "m", "inputTokens": 4, "outputTokens": 1}]})
    provider = llm.BridgeProvider(b.sim.detach())
    try:
        assert provider.complete([request]) == [{"text": "ok", "model": "m", "input_tokens": 4, "output_tokens": 1}]
        b.answer = lambda body: (_ for _ in ()).throw(llm.LLMCallError("cap", "used up"))
        with pytest.raises(cx.LLMError) as info:
            provider.complete([request])
        assert info.value.code == "cap" and info.value.message == "used up"
        b.bridge.close()  # the worker is gone
        with pytest.raises(cx.LLMError) as info:
            provider.complete([request])
        assert info.value.code == "unavailable"
    finally:
        sys.modules.pop("chaox", None)


@pytest.fixture
def cx(monkeypatch):
    """The stand-in chaox runtime, as the simulation process imports it."""
    import sys

    from conftest import FAKE_CHAOX

    monkeypatch.syspath_prepend(str(FAKE_CHAOX))
    sys.modules.pop("chaox", None)
    import chaox

    yield chaox
    sys.modules.pop("chaox", None)


def provider_of(b: Bridged) -> llm.BridgeProvider:
    provider = llm.BridgeProvider(b.sim.detach())
    provider._sock.settimeout(20)  # a frame the worker stopped reading fails the test instead of hanging it
    return provider


def test_a_batch_too_large_for_one_frame_goes_as_several_and_the_bridge_stays_up(cx):
    # 64 prompts of 32,000 characters of 3 bytes each: about 6 MB of JSON, three times what one frame may have.
    prompts = [f"{i:02}" + "€" * 31_998 for i in range(64)]
    b = Bridged()  # answers each prompt with itself
    provider = provider_of(b)
    try:
        answers = provider.complete([cx.LLMRequest("be brief", p, 8, 0.5) for p in prompts])
        assert [a["text"] for a in answers] == prompts
        assert [p for body in b.bodies for p in body["prompts"]] == prompts
        assert all(body["system"] == "be brief" and body["temperature"] == 0.5 for body in b.bodies)
        sizes = [len(llm.encode(body)) for body in b.bodies]
        assert len(sizes) > 1 and max(sizes) <= llm.MAX_REQUEST_BYTES
        for size, after in zip(sizes, b.bodies[1:], strict=False):  # each as large as fits: one more prompt wouldn't
            assert size + 1 + len(llm.encode(after["prompts"][0])) > llm.MAX_REQUEST_BYTES
        # The bridge is still there for the run's next call.
        assert provider.complete([cx.LLMRequest(None, "next", 8, None)])[0]["text"] == "next"
    finally:
        b.bridge.close()


def test_a_prompt_too_large_for_a_frame_of_its_own_gets_its_own_error(cx, monkeypatch):
    # Unreachable with 32,000 characters a prompt, so the limit is lowered here.
    monkeypatch.setattr(llm, "MAX_REQUEST_BYTES", 1000)
    b = Bridged()
    provider = provider_of(b)
    try:
        answers = provider.complete([cx.LLMRequest("s", p, 8, None) for p in ["a", "x" * 2000, "b"]])
        assert answers[0]["text"] == "a" and answers[2]["text"] == "b"
        assert answers[1]["error"]["code"] == "invalid"
        assert answers[1]["error"]["message"] == (
            "the prompt is too large to send: its request would be 2043 bytes of JSON with the system text, more than "
            "the 1000 the run worker takes"
        )
        assert [body["prompts"] for body in b.bodies] == [["a", "b"]]
        assert provider.complete([cx.LLMRequest(None, "next", 8, None)])[0]["text"] == "next"
    finally:
        b.bridge.close()


def test_a_request_refused_as_a_whole_answers_its_prompts_and_the_rest_unsent(cx, monkeypatch):
    monkeypatch.setattr(llm, "MAX_REQUEST_BYTES", 1000)  # three of these prompts a request
    b = Bridged()

    def answer(body):
        if len(b.bodies) == 2:
            raise llm.LLMCallError("cap", "used up")
        return {"results": [{"text": p} for p in body["prompts"]]}

    b.answer = answer
    provider = provider_of(b)
    try:
        prompts = [f"{i}" + "y" * 300 for i in range(9)]
        answers = provider.complete([cx.LLMRequest(None, p, 8, None) for p in prompts])
        assert [len(body["prompts"]) for body in b.bodies] == [3, 3]  # the third request wasn't sent
        assert [a.get("text") for a in answers[:3]] == prompts[:3]
        assert all(a == {"error": {"code": "cap", "message": "used up"}} for a in answers[3:])
    finally:
        b.bridge.close()


def test_the_cloudrunner_gets_the_frames_bytes():
    # A frame within the bridge's limit is a body within the cloudrunner's (the same 2 MiB): no spaces are added.
    runner = FakeRunner(run_spec())
    try:
        body = {"maxTokens": 8, "prompts": ["é" * 10, 'say "x"'], "system": "s", "temperature": 0.5}
        Client(runner.url, "run-x", runner.token).llm(body)
        assert [raw for _, path, raw in runner.requests if path.endswith("/llm")] == [llm.encode(body)]
    finally:
        runner.close()


def test_llm_error_bodies_from_the_cloudrunner():
    error = urllib.error.HTTPError("http://x", 418, "teapot", {}, None)  # type: ignore[arg-type]
    from chaox_worker.client import _llm_error

    assert _llm_error(error) == ("unavailable", "teapot")
