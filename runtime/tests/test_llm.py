"""cx.llm and cx.llm_batch: the API, schemas, recording (llm.jsonl), replays, caps, the local providers (against
a stand-in server, never a real model) and the browser's refusal."""

from __future__ import annotations

import json
import sys
import threading
import time

import pytest
from llm_stub import StubModel

import chaox as cx
from chaox import _llm_schema as schema_
from chaox._llm import RECORDED_PROMPT_BYTES, LLMRequest, ReplayProvider
from chaox._llm_providers import HttpProvider, provider_from_env
from chaox.cli import main
from conftest import sim

ASK = sim(
    """
    def setup(sim):
        sim.answers = []

    def step(sim, dt):
        sim.answers.append(cx.llm(f"step {sim.step}", system="be brief"))
        cx.metric("n", len(sim.answers))

    def summary(sim):
        return {"answers": sim.answers}
    """
)

DECIDE = {"type": "object", "properties": {"action": {"enum": ["buy", "sell"]}}, "required": ["action"]}


class Fake:
    """A provider that answers from a function of the prompt and remembers every request."""

    def __init__(self, answer=lambda r: f"ok: {r.prompt}", max_batch=64):
        self.answer = answer
        self.max_batch = max_batch
        self.requests: list[list[LLMRequest]] = []

    def complete(self, requests):
        self.requests.append(list(requests))
        out = []
        for r in requests:
            value = self.answer(r)
            out.append(
                value
                if isinstance(value, dict)
                else {"text": value, "model": "fake", "input_tokens": 3, "output_tokens": 2}
            )
        return out


def run(source, **kwargs):
    kwargs.setdefault("seed", 1)
    return cx.run(source, **kwargs)


# -- the API ---------------------------------------------------------------------------------------------------


def test_llm_returns_text_and_records_each_call():
    fake = Fake()
    r = run(ASK, steps=3, llm=fake)
    assert r.status == "completed", r.error and r.error.describe()
    assert r.summary == {"answers": ["ok: step 0", "ok: step 1", "ok: step 2"]}
    assert [c["i"] for c in r.llm_calls] == [0, 1, 2]
    first = r.llm_calls[0]
    assert first["step"] == 1 and first["t"] == 1.0 and first["model"] == "fake"
    assert first["prompt"] == "step 0" and first["system"] == "be brief" and first["response"] == "ok: step 0"
    assert first["input_tokens"] == 3 and first["output_tokens"] == 2
    assert first["prompt_sha256"] == LLMRequest("be brief", "step 0", 512, None).sha256
    manifest = r.manifest()["llm"]
    assert manifest == {
        "file": "llm.jsonl",
        "calls": 3,
        "input_tokens": 9,
        "output_tokens": 6,
        "models": ["fake"],
        "errors": {},  # every call was answered
    }


def test_llm_batch_answers_in_order_and_splits_long_lists():
    source = sim(
        """
        def setup(sim):
            sim.out = cx.llm_batch([f"p{i}" for i in range(7)], max_tokens=50, temperature=0.2)

        def step(sim, dt):
            cx.metric("x", 1)

        def summary(sim):
            return {"out": sim.out, "empty": cx.llm_batch([])}
        """
    )
    fake = Fake(max_batch=3)
    r = run(source, steps=1, llm=fake)
    assert r.summary["out"] == [f"ok: p{i}" for i in range(7)] and r.summary["empty"] == []
    assert [len(batch) for batch in fake.requests] == [3, 3, 1]
    assert {(q.max_tokens, q.temperature) for batch in fake.requests for q in batch} == {(50, 0.2)}
    assert [c["step"] for c in r.llm_calls] == [0] * 7  # from setup


def test_schema_answers_are_parsed_and_retried_once():
    attempts = {}

    def answer(request):
        attempts[request.prompt.split("\n")[0]] = attempts.get(request.prompt.split("\n")[0], 0) + 1
        if "previous answer" in request.prompt:
            return '```json\n{"action": "sell"}\n```'
        return "Sure! I would buy." if request.prompt.startswith("a") else 'I think {"action": "buy"} is best'

    source = sim(
        f"""
        DECIDE = {DECIDE!r}

        def setup(sim):
            sim.out = cx.llm_batch(["a", "b"], schema=DECIDE)

        def step(sim, dt):
            cx.metric("x", 1)

        def summary(sim):
            return {{"out": sim.out}}
        """
    )
    fake = Fake(answer)
    r = run(source, steps=1, llm=fake)
    assert r.status == "completed", r.error and r.error.describe()
    assert r.summary["out"] == [{"action": "sell"}, {"action": "buy"}]
    assert attempts == {"a": 2, "b": 1}
    system = fake.requests[0][0].system
    assert system.startswith("Answer with only a JSON value") and '"enum":["buy","sell"]' in system
    retry = fake.requests[1][0].prompt
    assert (
        retry.startswith("a\n\nYour previous answer was:\nSure! I would buy.")
        and "isn't valid: the answer is not JSON" in retry
    )
    assert len(r.llm_calls) == 3  # the retry is recorded like any call


def test_schema_answer_still_wrong_after_the_retry_fails_with_invalid_json():
    source = sim(
        f"""
        def setup(sim):
            cx.llm("x", schema={DECIDE!r})

        def step(sim, dt):
            pass
        """
    )
    r = run(source, steps=1, llm=Fake(lambda q: '{"action": "hold"}'))
    assert r.status == "failed" and r.error.phase == "setup"
    assert r.error.message.startswith("LLMError: invalid-json: the model's answer isn't JSON that matches the schema")
    assert '"hold" is not one of' in r.error.message
    assert len(r.llm_calls) == 2


def test_errors_can_be_caught_by_code():
    source = sim(
        """
        def setup(sim):
            sim.code = None

        def step(sim, dt):
            try:
                cx.llm("hello")
            except cx.LLMError as error:
                sim.code = error.code
            cx.metric("x", 1)

        def summary(sim):
            return {"code": sim.code}
        """
    )
    r = run(source, steps=1, llm=Fake(lambda q: {"error": {"code": "cap", "message": "the run's calls are used up"}}))
    assert r.status == "completed" and r.summary == {"code": "cap"}
    assert r.llm_calls[0]["error"] == {"code": "cap", "message": "the run's calls are used up"}
    assert r.llm_calls[0]["response"] is None


def test_a_batch_refused_at_once_records_every_prompt():
    class Refusing:
        max_batch = 2

        def complete(self, requests):
            raise cx.LLMError("refused", "AI isn't included in this workspace's plan")

    source = sim(
        """
        def setup(sim):
            cx.llm_batch(["a", "b", "c", "d", "e"])

        def step(sim, dt):
            pass
        """
    )
    r = run(source, steps=1, llm=Refusing())
    assert r.error.message == "LLMError: refused: prompt 0 of 5: AI isn't included in this workspace's plan"
    assert [c["error"]["code"] for c in r.llm_calls] == ["refused"] * 5
    assert r.manifest()["llm"]["errors"] == {"refused": 5}


@pytest.mark.parametrize(
    ("call", "message"),
    [
        ("cx.llm(3)", "cx.llm() prompt must be text"),
        ("cx.llm('x' * 32001)", "the limit is 32000"),
        ("cx.llm('x', max_tokens=0)", "max_tokens must be a whole number from 1 to 16384"),
        ("cx.llm('x', max_tokens=True)", "max_tokens must be a whole number"),
        ("cx.llm('x', temperature=3)", "temperature must be a number from 0 to 2"),
        ("cx.llm('x', system=1)", "cx.llm() system must be text"),
        ("cx.llm_batch('abc')", "prompts must be a list of texts"),
        ("cx.llm('x', schema={'type': 'string', 'pattern': 'a+'})", "unsupported keyword 'pattern'"),
        ("cx.llm('x', schema=[1])", "schema must be a JSON schema (a dict)"),
    ],
)
def test_bad_arguments_fail_the_step(call, message):
    source = sim(f"def setup(sim):\n    pass\n\ndef step(sim, dt):\n    {call}\n")
    fake = Fake()
    r = run(source, steps=1, llm=fake)
    assert r.status == "failed" and message in r.error.message
    assert fake.requests == []


def test_llm_only_while_the_simulation_runs():
    r = run(sim("cx.llm('x')\n\ndef setup(sim):\n    pass\n\ndef step(sim, dt):\n    pass\n"), llm=Fake())
    assert r.error.phase == "load" and "not at the top level" in r.error.message
    with pytest.raises(RuntimeError, match="while a simulation runs"):
        cx.llm("x")


def test_calls_from_threads_are_taken_one_at_a_time():
    active, most = [0], [0]
    lock = threading.Lock()

    def answer(request):
        with lock:
            active[0] += 1
            most[0] = max(most[0], active[0])
        time.sleep(0.01)
        with lock:
            active[0] -= 1
        return "ok"

    source = sim(
        """
        from concurrent.futures import ThreadPoolExecutor

        def setup(sim):
            with ThreadPoolExecutor(4) as pool:
                sim.out = list(pool.map(lambda i: cx.llm(f"p{i}"), range(8)))

        def step(sim, dt):
            cx.metric("x", 1)
        """
    )
    r = run(source, steps=1, llm=Fake(answer))
    assert r.status == "completed" and most[0] == 1 and len(r.llm_calls) == 8
    assert sorted(c["i"] for c in r.llm_calls) == list(range(8))


# -- recording ---------------------------------------------------------------------------------------------------


def test_the_recording_has_llm_jsonl_and_read_run_returns_it(tmp_path):
    r = run(ASK, steps=2, llm=Fake(), directory=tmp_path / "streamed")
    assert r.run_json["llm"]["calls"] == 2
    lines = (tmp_path / "streamed" / "llm.jsonl").read_text().splitlines()
    assert [json.loads(line)["prompt"] for line in lines] == ["step 0", "step 1"]
    assert cx.read_run(tmp_path / "streamed").llm == [json.loads(line) for line in lines]
    # Written again elsewhere (frames copied) and in memory, the same.
    r.write(tmp_path / "copy")
    assert (tmp_path / "copy" / "llm.jsonl").read_text() == (tmp_path / "streamed" / "llm.jsonl").read_text()
    memory = run(ASK, steps=2, llm=Fake())
    memory.write(tmp_path / "memory")
    assert (tmp_path / "memory" / "llm.jsonl").read_text() == (tmp_path / "streamed" / "llm.jsonl").read_text()


def test_a_run_without_calls_has_no_llm_file(tmp_path, minimal):
    (tmp_path / "llm.jsonl").write_text("stale\n")
    r = run(minimal, steps=2, directory=tmp_path)
    assert "llm" not in r.run_json and not (tmp_path / "llm.jsonl").exists()
    assert cx.read_run(tmp_path).llm == []


def test_long_prompts_are_cut_in_the_recording_but_hashed_whole():
    source = sim("def setup(sim):\n    cx.llm('é' * 20000)\n\ndef step(sim, dt):\n    pass\n")
    r = run(source, steps=1, llm=Fake(lambda q: "ok"))
    entry = r.llm_calls[0]
    assert len(entry["prompt"].encode()) <= RECORDED_PROMPT_BYTES and entry["prompt"] == "é" * (
        RECORDED_PROMPT_BYTES // 2
    )
    assert entry["prompt_sha256"] == LLMRequest(None, "é" * 20000, 512, None).sha256
    assert "system" not in entry


def test_a_failed_run_keeps_its_calls(tmp_path):
    source = sim("def setup(sim):\n    pass\n\ndef step(sim, dt):\n    cx.llm('x')\n    1 / 0\n")
    r = run(source, steps=3, llm=Fake(), directory=tmp_path)
    assert r.status == "failed" and r.run_json["llm"]["calls"] == 1
    assert (tmp_path / "llm.jsonl").exists()


def test_snapshots_carry_the_calls_so_far(tmp_path):
    session = cx.Session(ASK, seed=1, steps=10, llm=Fake())
    recorder = cx.Recorder(session)
    recorder.add(session.setup())
    for _ in range(3):
        recorder.add(session.step())
    snap = recorder.snapshot(tmp_path / "snap")
    assert snap.run_json["snapshot"] is True and snap.run_json["llm"]["calls"] == 3
    assert len((tmp_path / "snap" / "llm.jsonl").read_text().splitlines()) == 3
    recorder.add(session.step())
    assert len(recorder.finish().llm_calls) == 4


# -- replays -----------------------------------------------------------------------------------------------------


def test_a_replay_repeats_the_run_exactly(tmp_path):
    counter = iter(range(1000))
    original = run(ASK, steps=4, llm=Fake(lambda q: f"answer {next(counter)}"), directory=tmp_path / "a")
    again = run(ASK, steps=4, llm_replay=tmp_path / "a", directory=tmp_path / "b")
    assert again.status == "completed" and again.summary == original.summary
    assert (tmp_path / "a" / "llm.jsonl").read_text() == (tmp_path / "b" / "llm.jsonl").read_text()
    from_file = run(ASK, steps=4, llm_replay=tmp_path / "a" / "llm.jsonl")
    assert from_file.summary == original.summary


def test_a_replay_fails_on_a_different_prompt_or_one_call_too_many(tmp_path):
    run(ASK, steps=2, llm=Fake(), directory=tmp_path)
    changed = run(ASK.replace('f"step {sim.step}"', 'f"turn {sim.step}"'), steps=2, llm_replay=tmp_path)
    assert changed.status == "failed"
    assert "LLMError: replay: call 0 differs from the recording" in changed.error.message
    assert "recorded prompt 'step 0', asked 'turn 0'" in changed.error.message
    longer = run(ASK, steps=3, llm_replay=tmp_path)
    assert longer.status == "failed" and "call 2 wasn't recorded" in longer.error.message
    system = run(ASK.replace("be brief", "be long"), steps=1, llm_replay=tmp_path)
    assert "call 0 differs" in system.error.message  # the system text is part of the request


def test_a_replay_repeats_recorded_errors(tmp_path):
    source = sim(
        """
        def setup(sim):
            sim.codes = []

        def step(sim, dt):
            try:
                sim.codes.append(cx.llm("x"))
            except cx.LLMError as error:
                sim.codes.append(error.code)
            cx.metric("x", 1)

        def summary(sim):
            return {"codes": sim.codes}
        """
    )
    # U+2028 ends a line for str.splitlines(), but not in JSON lines.
    answers = iter(["fine\u2028thanks", {"error": {"code": "timeout", "message": "slow"}}])
    original = run(source, steps=2, llm=Fake(lambda q: next(answers)), directory=tmp_path)
    assert original.summary == {"codes": ["fine\u2028thanks", "timeout"]}
    assert run(source, steps=2, llm_replay=tmp_path).summary == original.summary


def test_a_replay_steps_past_a_batch_cut_short_by_a_cap(tmp_path):
    # A batch of more than 64 prompts whose second request is refused with "cap": the rest of it is recorded with that
    # error and never sent. A replay must step past those entries too, or the run's next call is compared with them.
    class CapsOnce:
        max_batch = 64

        def __init__(self):
            self.sent = []

        def complete(self, requests):
            self.sent.append(len(requests))
            if len(self.sent) == 2:
                raise cx.LLMError("cap", "the run's calls are used up")
            return [{"text": f"re: {r.prompt}", "model": "m", "input_tokens": 1, "output_tokens": 1} for r in requests]

    source = sim(
        """
        def setup(sim):
            sim.out = []

        def step(sim, dt):
            try:
                cx.llm_batch([f"agent {i} at {sim.step}" for i in range(150)])
                sim.out.append("ok")
            except cx.LLMError as error:
                sim.out.append(error.code)
            sim.out.append(cx.llm(f"after {sim.step}"))
            cx.metric("x", 1)

        def summary(sim):
            return {"out": sim.out}
        """
    )
    provider = CapsOnce()
    original = run(source, steps=2, llm=provider, directory=tmp_path / "a")
    assert original.summary == {"out": ["cap", "re: after 0", "ok", "re: after 1"]}
    assert provider.sent == [64, 64, 1, 64, 64, 22, 1]  # the capped batch's last 22 prompts weren't sent
    assert [c.get("error", {}).get("code") for c in original.llm_calls[64:151]] == ["cap"] * 86 + [None]
    # run.json counts the calls that got no answer by their code, so a reader needn't fetch llm.jsonl for it.
    assert original.run_json["llm"]["errors"] == {"cap": 86}

    again = run(source, steps=2, llm_replay=tmp_path / "a", directory=tmp_path / "b")
    assert again.status == "completed", again.error and again.error.describe()
    assert again.summary == original.summary
    assert (tmp_path / "a" / "llm.jsonl").read_text() == (tmp_path / "b" / "llm.jsonl").read_text()


def test_a_refusal_before_the_last_answer_of_a_request_stops_the_batch_with_it(tmp_path):
    # The server answers per prompt: a refused prompt followed by answered ones in the same request.
    source = sim("def setup(sim):\n    cx.llm_batch(['p0', 'p1', 'p2', 'p3', 'p4'])\n\ndef step(sim, dt):\n    pass\n")
    refused = {"error": {"code": "refused", "message": "bad key"}}
    fake = Fake(lambda q: refused if q.prompt == "p0" else "fine", max_batch=2)
    r = run(source, steps=1, llm=fake, directory=tmp_path)
    assert r.status == "failed" and r.error.message == "LLMError: refused: prompt 0 of 5: bad key"
    assert [len(batch) for batch in fake.requests] == [2]
    assert [c.get("error", {}).get("code") for c in r.llm_calls] == ["refused", None, "refused", "refused", "refused"]
    again = run(source, steps=1, llm_replay=tmp_path)
    assert again.error.message == r.error.message and again.llm_calls == r.llm_calls


def test_replay_arguments(tmp_path):
    with pytest.raises(ValueError, match="no such file"):
        run(ASK, llm_replay=tmp_path)
    (tmp_path / "llm.jsonl").write_text('{"i": 0}\n')
    with pytest.raises(ValueError, match=r"not an llm\.jsonl entry"):
        run(ASK, llm_replay=tmp_path)
    with pytest.raises(ValueError, match="not both"):
        run(ASK, llm=Fake(), llm_replay=tmp_path)
    provider = ReplayProvider([])
    with pytest.raises(cx.LLMError, match="has 0 calls"):
        provider.complete([LLMRequest(None, "x", 1, None)])


def test_cli_llm_replay(tmp_path, capsys):
    path = tmp_path / "sim.py"
    path.write_text(ASK)
    run(ASK, seed=5, steps=3, llm=Fake(), directory=tmp_path / "first")
    code = main(["run", str(path), "--seed", "5", "--steps", "3", "--llm-replay", str(tmp_path / "first"),
                 "--out", str(tmp_path / "second")])  # fmt: skip
    out = capsys.readouterr().out
    assert code == 0 and "llm: 3 calls, 9 input and 6 output tokens" in out
    assert cx.read_run(tmp_path / "second").run["summary"] == cx.read_run(tmp_path / "first").run["summary"]
    assert main(["run", str(path), "--llm-replay", str(tmp_path / "nowhere")]) == 2
    assert "--llm-replay:" in capsys.readouterr().err
    # A different seed asks the same prompts here, but more steps ask one more: exit 1, the run failed.
    assert (
        main(["run", str(path), "--steps", "4", "--llm-replay", str(tmp_path / "first"), "--out", str(tmp_path / "x")])
        == 1
    )


# -- checks --------------------------------------------------------------------------------------------------------


def test_a_check_never_calls_a_model_and_says_so(monkeypatch):
    monkeypatch.setenv("CHAOX_LLM_PROVIDER", "openai")
    monkeypatch.setenv("CHAOX_LLM_MODEL", "m")
    monkeypatch.setenv("CHAOX_LLM_BASE_URL", "http://127.0.0.1:9/v1")  # nothing listens there
    source = sim(
        f"""
        def setup(sim):
            sim.text = cx.llm("hi")
            sim.choice = cx.llm_batch(["a", "b"], schema={DECIDE!r})

        def step(sim, dt):
            cx.metric("x", 1)

        def summary(sim):
            return {{"text": sim.text, "choice": sim.choice}}
        """
    )
    result = cx.check(source)
    assert result["ok"] and result["problems"] == []
    assert result["summary"] == {"text": "", "choice": [{"action": "buy"}, {"action": "buy"}]}
    assert "cx.llm() returned placeholders for 3 prompt(s)" in result["logs"][0]["message"]
    plain = cx.check(sim("def setup(sim):\n    pass\n\ndef step(sim, dt):\n    cx.metric('x', 1)\n"))
    assert not any("placeholders" in e["message"] for e in plain["logs"])


# -- the browser -------------------------------------------------------------------------------------------------


def test_in_the_browser_cx_llm_needs_a_server_run(monkeypatch, tmp_path):
    monkeypatch.setattr(sys, "platform", "emscripten")
    monkeypatch.setenv("CHAOX_LLM_PROVIDER", "openai")
    monkeypatch.delitem(sys.modules, "chaox._llm_providers", raising=False)
    r = run(ASK, steps=1)
    assert r.status == "failed"
    assert r.error.message.startswith("LLMError: browser: cx.llm needs a server run")
    assert "chaox._llm_providers" not in sys.modules  # the HTTP client isn't even loaded
    # A replay needs no model, so it works there too.
    monkeypatch.setattr(sys, "platform", "linux")
    run(ASK, steps=1, llm=Fake(), directory=tmp_path)
    monkeypatch.setattr(sys, "platform", "emscripten")
    assert run(ASK, steps=1, llm_replay=tmp_path).status == "completed"


# -- caps ----------------------------------------------------------------------------------------------------------


def test_local_caps_on_calls_and_tokens():
    with StubModel() as stub:
        provider = HttpProvider("openai", "m", "", stub.url + "/v1", max_calls=3, custom_base=True)
        source = sim(
            """
            def setup(sim):
                sim.codes = []

            def step(sim, dt):
                try:
                    cx.llm_batch(["a", "b"])
                    sim.codes.append("ok")
                except cx.LLMError as error:
                    sim.codes.append(error.code)
                cx.metric("x", 1)

            def summary(sim):
                return {"codes": sim.codes}
            """
        )
        r = run(source, steps=3, llm=provider)
        assert r.summary == {"codes": ["ok", "cap", "cap"]} and len(stub.requests) == 2
        assert "may make 3 model calls (CHAOX_LLM_MAX_CALLS)" in r.llm_calls[2]["error"]["message"]

        tokens = HttpProvider("openai", "m", "", stub.url + "/v1", max_tokens=5, custom_base=True)
        r = run(source, steps=2, llm=tokens)
        assert r.summary == {"codes": ["ok", "cap"]}
        assert "CHAOX_LLM_MAX_TOKENS" in r.llm_calls[-1]["error"]["message"]


# -- local providers (a stand-in server) -------------------------------------------------------------------------


def env_for(provider: str, url: str, **more: str) -> dict[str, str]:
    return {"CHAOX_LLM_PROVIDER": provider, "CHAOX_LLM_MODEL": "the-model", "CHAOX_LLM_BASE_URL": url, **more}


def ask_once(provider, prompt="hello", system="sys", max_tokens=64, temperature=1.5):
    return provider.complete([LLMRequest(system, prompt, max_tokens, temperature)])[0]


def test_openai_compatible_server():
    with StubModel() as stub:
        provider = provider_from_env(env_for("openai", stub.url + "/v1"))
        answer = ask_once(provider)
        assert answer["text"] == "stub answer to: hello" and answer["model"] == "the-model"
        assert answer["input_tokens"] == 2 and answer["output_tokens"] == 6
        request = stub.requests[0]
        assert request["path"] == "/v1/chat/completions" and "authorization" not in request["headers"]
        assert request["body"] == {
            "model": "the-model",
            "messages": [{"role": "system", "content": "sys"}, {"role": "user", "content": "hello"}],
            "max_tokens": 64,
            "temperature": 1.5,
        }
        keyed = provider_from_env(env_for("openai", stub.url + "/v1", OPENAI_API_KEY="sk-secret"))
        ask_once(keyed, system=None, temperature=None)
        assert stub.requests[1]["headers"]["authorization"] == "Bearer sk-secret"
        assert stub.requests[1]["body"]["messages"] == [{"role": "user", "content": "hello"}]
        assert "temperature" not in stub.requests[1]["body"]
    # OpenAI's own API gets max_completion_tokens (checked without a request).
    own = provider_from_env({"CHAOX_LLM_PROVIDER": "openai", "CHAOX_LLM_MODEL": "m", "OPENAI_API_KEY": "k"})
    assert own.base_url == "https://api.openai.com/v1"
    assert "max_completion_tokens" in own._openai_request(LLMRequest(None, "x", 9, None))[2]


def test_anthropic():
    with StubModel() as stub:
        provider = provider_from_env(env_for("anthropic", stub.url, ANTHROPIC_API_KEY="ak-secret"))
        answer = ask_once(provider)
        assert answer == {"text": "stub answer to: hello", "model": "the-model", "input_tokens": 2, "output_tokens": 6}
        request = stub.requests[0]
        assert request["path"] == "/v1/messages"
        assert (
            request["headers"]["x-api-key"] == "ak-secret" and request["headers"]["anthropic-version"] == "2023-06-01"
        )
        assert request["body"] == {
            "model": "the-model",
            "max_tokens": 64,
            "messages": [{"role": "user", "content": "hello"}],
            "system": "sys",
            "temperature": 1.0,  # the Messages API's range is 0 to 1
        }


def test_gemini_keeps_the_key_out_of_the_url():
    with StubModel() as stub:
        provider = provider_from_env(env_for("gemini", stub.url + "/v1beta", GEMINI_API_KEY="gk-secret"))
        answer = ask_once(provider)
        assert answer["text"] == "stub answer to: hello" and answer["model"] == "the-model"
        request = stub.requests[0]
        assert request["path"] == "/v1beta/models/the-model:generateContent" and "gk-secret" not in request["path"]
        assert request["headers"]["x-goog-api-key"] == "gk-secret"
        assert request["body"]["systemInstruction"] == {"parts": [{"text": "sys"}]}
        assert request["body"]["generationConfig"] == {
            "maxOutputTokens": 64 + 4096,
            "thinkingConfig": {"thinkingLevel": "LOW"},
            "temperature": 1.5,
        }


def test_a_call_names_its_model_and_the_providers_send_it():
    with StubModel() as stub:
        for name, url in (("openai", stub.url + "/v1"), ("anthropic", stub.url), ("gemini", stub.url + "/v1beta")):
            provider = provider_from_env(env_for(name, url, CHAOX_LLM_API_KEY="k"))
            answer = provider.complete([LLMRequest(None, "hi", 8, None, model="other-model")])[0]
            assert answer["model"] == "other-model", name
            assert provider.complete([LLMRequest(None, "hi", 8, None)])[0]["model"] == "the-model", name
        paths = [r["path"] for r in stub.requests]
        bodies = [r["body"].get("model") for r in stub.requests]
        assert bodies[:4] == ["other-model", "the-model", "other-model", "the-model"]
        assert paths[4:] == ["/v1beta/models/other-model:generateContent", "/v1beta/models/the-model:generateContent"]


# -- choosing a model ---------------------------------------------------------------------------------------------


def test_model_goes_with_each_request_and_in_the_hash_only_when_named():
    source = sim(
        """
        def setup(sim):
            sim.out = [cx.llm("a", model="big-model"), *cx.llm_batch(["b", "c"], model="big-model"), cx.llm("d")]

        def step(sim, dt):
            cx.metric("x", 1)

        def summary(sim):
            return {"out": sim.out}
        """
    )
    fake = Fake(answer=lambda r: {"text": r.prompt, "input_tokens": 1, "output_tokens": 1})
    r = run(source, steps=1, llm=fake)
    assert r.status == "completed", r.error and r.error.describe()
    assert [[q.model for q in batch] for batch in fake.requests] == [["big-model"], ["big-model", "big-model"], [None]]
    # The provider didn't say which model answered: the recording names the one the call chose.
    assert [c["model"] for c in r.llm_calls] == ["big-model", "big-model", "big-model", None]
    plain = LLMRequest(None, "a", 512, None)
    assert LLMRequest(None, "a", 512, None, model=None).sha256 == plain.sha256  # recordings before model= replay
    assert LLMRequest(None, "a", 512, None, model="big-model").sha256 != plain.sha256
    assert r.llm_calls[0]["prompt_sha256"] == LLMRequest(None, "a", 512, None, model="big-model").sha256


@pytest.mark.parametrize("model", ["", "a b", "x" * 201, 3, "caf\u00e9"])
def test_a_model_that_isnt_an_id_is_refused(model):
    source = sim(
        f"""
        def setup(sim):
            cx.llm("a", model={model!r})

        def step(sim, dt):
            pass
        """
    )
    r = run(source, steps=1, llm=Fake())
    assert r.status == "failed" and "model must be a model id" in r.error.message


# -- structured output --------------------------------------------------------------------------------------------

DECISION = {
    "type": "object",
    "properties": {
        "action": {"enum": ["buy", "sell"]},
        "size": {"type": "integer", "minimum": 1, "maximum": 9, "description": "lots"},
        "notes": {"type": "array", "items": {"type": "string", "maxLength": 40}, "minItems": 2},
    },
    "required": ["action"],
    "$comment": "the prompt keeps annotations",
}


def test_native_schemas_are_closed_objects_without_annotations():
    native = schema_.native_schema(DECISION)
    assert native == {k: v for k, v in DECISION.items() if k != "$comment"}
    assert native is not DECISION and native["properties"] is not DECISION["properties"]
    nested = {"type": "object", "properties": {"at": {"type": ["object", "null"], "properties": {"x": {}}}}}
    assert schema_.native_schema(nested) == nested
    assert schema_.native_schema({"type": "object", "properties": {"when": {"type": "string", "format": "date"}}}) == {
        "type": "object",
        "properties": {"when": {"type": "string"}},
    }
    left_to_the_prompt = [
        {"type": "array", "items": {"type": "number"}},  # not an object at the top
        {"enum": ["yes", "no"]},
        {"type": "object", "properties": {"a": {}}, "anyOf": [{"required": ["a"]}]},
        {"type": "object"},  # free-form: a provider would close it to {}
        {"type": "object", "additionalProperties": {"type": "number"}},  # a map
        {"type": "object", "properties": {"a": {}}, "additionalProperties": True},
        {"type": "object", "properties": {"m": {"type": "object", "additionalProperties": {"type": "number"}}}},
        {"type": "object", "properties": {"a": True}},
        {"type": "object", "properties": {"a": {"type": "array", "items": False}}},
    ]
    for schema in left_to_the_prompt:
        assert schema_.native_schema(schema) is None, schema


def test_the_schema_isnt_part_of_a_requests_hash():
    plain = LLMRequest("sys", "p", 10, None)
    assert LLMRequest("sys", "p", 10, None, schema_.native_schema(DECISION)).sha256 == plain.sha256


def test_each_provider_gets_the_schema_as_its_response_format():
    native = schema_.native_schema(DECISION)
    request = LLMRequest("sys", "p", 64, None, native)
    openai = HttpProvider("openai", "m", "", "http://127.0.0.1:9/v1", custom_base=True)
    assert openai._openai_request(request, native)[2]["response_format"] == {
        "type": "json_schema",
        "json_schema": {"name": "answer", "schema": native, "strict": False},
    }
    anthropic = HttpProvider("anthropic", "m", "k", "http://127.0.0.1:9")
    assert anthropic._anthropic_request(request, native)[2]["output_config"] == {
        "format": {
            "type": "json_schema",
            "schema": {
                "type": "object",
                "properties": {
                    "action": {"enum": ["buy", "sell"]},
                    "size": {"type": "integer", "description": "lots\n\n{minimum: 1, maximum: 9}"},
                    "notes": {
                        "type": "array",
                        "items": {"type": "string", "description": "{maxLength: 40}"},
                        "description": "{minItems: 2}",
                    },
                },
                "required": ["action"],
                "additionalProperties": False,
            },
        }
    }
    gemini = HttpProvider("gemini", "m", "k", "http://127.0.0.1:9/v1beta")
    config = gemini._gemini_request(request, native)[2]["generationConfig"]
    assert (config["responseMimeType"], config["responseJsonSchema"]) == ("application/json", native)
    for provider in (openai, anthropic, gemini):
        body = getattr(provider, f"_{provider.name}_request")(request, None)[2]
        assert not {"response_format", "output_config"} & set(body) and "responseJsonSchema" not in str(body)


def test_a_run_asks_for_structured_output_and_still_checks_the_answer():
    source = sim(
        """
        def setup(sim):
            sim.answers = []

        def step(sim, dt):
            sim.answers.append(cx.llm("trade?", schema=SCHEMA))
            cx.metric("x", 1)

        def summary(sim):
            return {"answers": sim.answers}
        """
    ).replace("def setup", f"SCHEMA = {DECISION!r}\n\ndef setup", 1)
    with StubModel() as stub:
        answers = iter(['{"action": "buy", "size": 12}', '{"action": "sell", "size": 3}'])
        stub.script = lambda system, prompt: next(answers)
        provider = HttpProvider("openai", "the-model", "", stub.url + "/v1", custom_base=True)
        r = run(source, steps=1, llm=provider)
        # size 12 is past the maximum the format doesn't enforce: asked again, with the same format.
        assert r.summary == {"answers": [{"action": "sell", "size": 3}]} and len(stub.requests) == 2
        for request in stub.requests:
            assert request["body"]["response_format"]["json_schema"]["schema"] == schema_.native_schema(DECISION)
            assert "matches this JSON schema" in request["body"]["messages"][0]["content"]
        assert (
            r.llm_calls[0]["prompt_sha256"]
            == LLMRequest(schema_.instructions(None, DECISION), "trade?", 512, None).sha256
        )


def test_a_model_that_takes_no_temperature_answers_without_it():
    source = """
import chaox as cx

def setup(sim):
    sim.answers = [cx.llm("one", temperature=0.2), cx.llm("two", temperature=0.2)]

def step(sim, dt):
    pass

def summary(sim):
    return {"answers": len(sim.answers)}
"""
    with StubModel() as stub:
        provider = HttpProvider("openai", "m", "", stub.url + "/v1", custom_base=True)
        stub.fail, stub.refusal = [400], "Unsupported value: 'temperature' does not support 0.2"
        r = cx.run(source, steps=1, llm=provider)
        assert r.status == "completed" and r.summary == {"answers": 2}, r.error
        assert ["temperature" in q["body"] for q in stub.requests] == [True, False, False]
        assert [e["message"] for e in r.logs if e["level"] == "warn"] == [
            "m takes no temperature: it answers without one"
        ]
        # Another model still gets one, and another error isn't tried again.
        stub.fail, stub.refusal = [400], "bad request"
        answer = provider.complete([LLMRequest(None, "u", 8, 0.2, None, "other")])[0]
        assert "HTTP 400" in answer["error"]["message"] and "temperature" in stub.requests[-1]["body"]
        assert len(stub.requests) == 4


@pytest.mark.parametrize("status", [400, 422])
def test_a_server_that_refuses_the_format_gets_the_prompt_alone(status):
    native = schema_.native_schema(DECISION)
    other = schema_.native_schema({"type": "object", "properties": {"n": {"type": "integer"}}})
    with StubModel() as stub:
        provider = HttpProvider("openai", "m", "", stub.url + "/v1", custom_base=True)
        stub.fail = [status]
        assert provider.complete([LLMRequest("s", "p", 8, None, native)])[0]["text"] == "stub answer to: p"
        assert provider.complete([LLMRequest("s", "q", 8, None, native)])[0]["text"] == "stub answer to: q"
        assert provider.complete([LLMRequest("s", "r", 8, None, other)])[0]["text"] == "stub answer to: r"
        formats = ["response_format" in request["body"] for request in stub.requests]
        assert formats == [True, False, False, True]  # once refused, that schema goes without; another one is tried
        assert provider.calls == 3  # the refused request isn't a call of the run's
        stub.fail = [400, 400]  # refused without the format too: that error is the answer
        error = provider.complete([LLMRequest("s", "t", 8, None, other)])[0]["error"]
        assert error["code"] == "provider" and "HTTP 400" in error["message"]
        stub.fail = [429, 401]  # other statuses aren't a refused format: retried as before, then the error
        provider.sleep = lambda s: None
        assert provider.complete([LLMRequest("s", "u", 8, None, native)])[0]["error"]["code"] == "refused"


def test_retries_then_errors_with_the_key_redacted():
    with StubModel() as stub:
        provider = provider_from_env(env_for("anthropic", stub.url, ANTHROPIC_API_KEY="ak-very-secret"))
        provider.sleep = lambda s: None
        stub.fail = [429, 503]
        assert ask_once(provider)["text"] == "stub answer to: hello" and len(stub.requests) == 3
        stub.fail = [401]
        error = ask_once(provider)["error"]
        assert error["code"] == "refused" and "HTTP 401" in error["message"]
        assert "ak-very-secret" not in error["message"] and "[redacted]" in error["message"]
        assert "ak-very-secret" not in repr(provider)
        stub.fail = [500, 500, 500]
        assert ask_once(provider)["error"]["code"] == "unavailable"
        stub.fail = [400]
        assert ask_once(provider)["error"]["code"] == "provider"


def test_timeouts_and_unreachable_servers():
    with StubModel() as stub:
        stub.delay = 1.0
        provider = provider_from_env(env_for("openai", stub.url + "/v1", CHAOX_LLM_TIMEOUT="1"))
        provider.timeout = 0.2
        error = ask_once(provider)["error"]
        assert error["code"] == "timeout" and "didn't answer within 0.2 s" in error["message"]
    gone = provider_from_env(env_for("openai", "http://127.0.0.1:9/v1"))
    assert ask_once(gone)["error"]["code"] == "unavailable"


def test_a_batch_runs_concurrently():
    with StubModel() as stub:
        stub.delay = 0.3
        provider = provider_from_env(env_for("openai", stub.url + "/v1", CHAOX_LLM_CONCURRENCY="8"))
        began = time.perf_counter()
        answers = provider.complete([LLMRequest(None, f"p{i}", 10, None) for i in range(8)])
        assert time.perf_counter() - began < 1.5  # one at a time would take 2.4 s
        assert [a["text"] for a in answers] == [f"stub answer to: p{i}" for i in range(8)]


def test_a_run_with_a_local_provider_from_the_environment(monkeypatch, tmp_path):
    with StubModel() as stub:
        for name, value in env_for("openai", stub.url + "/v1").items():
            monkeypatch.setenv(name, value)
        path = tmp_path / "sim.py"
        path.write_text(ASK)
        assert main(["run", str(path), "--steps", "2", "--out", str(tmp_path / "out"), "--quiet"]) == 0
        recording = cx.read_run(tmp_path / "out")
        assert [c["response"] for c in recording.llm] == ["stub answer to: step 0", "stub answer to: step 1"]
        assert recording.run["llm"]["models"] == ["the-model"]


@pytest.mark.parametrize(
    ("env", "code", "message"),
    [
        ({}, "no-provider", "set CHAOX_LLM_PROVIDER"),
        ({"CHAOX_LLM_PROVIDER": "mystery"}, "no-provider", "must be openai, anthropic or gemini"),
        ({"CHAOX_LLM_PROVIDER": "openai"}, "no-provider", "set CHAOX_LLM_MODEL"),
        ({"CHAOX_LLM_PROVIDER": "openai", "CHAOX_LLM_MODEL": "m"}, "no-provider", "set OPENAI_API_KEY"),
        ({"CHAOX_LLM_PROVIDER": "gemini", "CHAOX_LLM_MODEL": "m"}, "no-provider", "set GEMINI_API_KEY"),
        ({"CHAOX_LLM_PROVIDER": "openai", "CHAOX_LLM_MODEL": "m", "CHAOX_LLM_BASE_URL": "ftp://x"},
         "no-provider", r"an http\(s\) URL"),
        ({"CHAOX_LLM_PROVIDER": "openai", "CHAOX_LLM_MODEL": "m", "OPENAI_API_KEY": "k", "CHAOX_LLM_TIMEOUT": "soon"},
         "no-provider", "CHAOX_LLM_TIMEOUT must be a number"),
    ],
)  # fmt: skip
def test_environment_errors(env, code, message):
    with pytest.raises(cx.LLMError, match=message) as info:
        provider_from_env(env)
    assert info.value.code == code


def test_the_key_variables():
    gemini = provider_from_env({"CHAOX_LLM_PROVIDER": "gemini", "CHAOX_LLM_MODEL": "m", "GOOGLE_API_KEY": "g"})
    assert gemini._key == "g" and gemini.base_url == "https://generativelanguage.googleapis.com/v1beta"
    override = provider_from_env(
        {"CHAOX_LLM_PROVIDER": "anthropic", "CHAOX_LLM_MODEL": "m", "ANTHROPIC_API_KEY": "a", "CHAOX_LLM_API_KEY": "c"}
    )
    assert override._key == "c" and override.base_url == "https://api.anthropic.com"


# -- the schema subset -------------------------------------------------------------------------------------------


@pytest.mark.parametrize(
    ("value", "schema", "problem"),
    [
        ({"action": "buy"}, DECIDE, None),
        ({"action": "hold"}, DECIDE, '$.action: "hold" is not one of'),
        ({}, DECIDE, "$: missing 'action'"),
        ([1, 2.0], {"type": "array", "items": {"type": "integer"}, "maxItems": 2}, None),
        ([1, 2.5], {"type": "array", "items": {"type": "integer"}}, "$[1]: expected integer"),
        ([1, 2, 3], {"type": "array", "maxItems": 2}, "more than 2 items"),
        (5, {"type": "number", "minimum": 0, "exclusiveMaximum": 5}, "must be less than 5"),
        (True, {"type": "number"}, "expected number, got boolean"),
        ("abc", {"type": "string", "maxLength": 2}, "longer than 2"),
        (None, {"type": ["string", "null"]}, None),
        (
            {"a": 1, "b": 2},
            {"type": "object", "properties": {"a": {}}, "additionalProperties": False},
            "unexpected 'b'",
        ),
        ({"a": "x"}, {"type": "object", "additionalProperties": {"type": "integer"}}, "$.a: expected integer"),
        (3, {"anyOf": [{"type": "string"}, {"const": 3}]}, None),
        (1.0, {"enum": [1]}, None),
        (True, {"enum": [1]}, "is not one of"),
    ],
)
def test_validation(value, schema, problem):
    found = schema_.validate(value, schema)
    assert (found is None) if problem is None else (problem in found), found


def test_parse_tolerates_fences_and_prose():
    assert schema_.parse('```json\n{"action": "sell"}\n```', DECIDE) == (True, {"action": "sell"})
    assert schema_.parse('Here: {"action": "buy"}. Done.', DECIDE) == (True, {"action": "buy"})
    assert schema_.parse("[1, 2]", {"type": "array"}) == (True, [1, 2])
    assert schema_.parse("NaN", {"type": "number"}) == (False, "the answer is not JSON")
    assert schema_.parse("no json at all", DECIDE) == (False, "the answer is not JSON")


def test_examples_are_the_simplest_values():
    schema = {
        "type": "object",
        "properties": {
            "n": {"type": "integer", "minimum": 2},
            "x": {"type": "number", "exclusiveMinimum": 0},
            "tags": {"type": "array", "items": {"type": "string", "minLength": 2}, "minItems": 1},
            "ok": {"type": "boolean"},
            "maybe": {"type": ["null", "string"]},
            "optional": {"type": "string"},
        },
        "required": ["n", "x", "tags", "ok", "maybe"],
    }
    value = schema_.example(schema)
    assert value == {"n": 2, "x": 1, "tags": ["xx"], "ok": False, "maybe": ""}
    assert schema_.validate(value, schema) is None
    assert schema_.example({"type": "number", "maximum": -3}) == -3


def test_the_schema_is_checked_once_per_call():
    with pytest.raises(ValueError, match="type must be one of"):
        schema_.check_schema({"type": "date"})
    with pytest.raises(ValueError, match="enum must be a non-empty list"):
        schema_.check_schema({"enum": []})
    with pytest.raises(ValueError, match="plain JSON"):
        schema_.check_schema({"const": float("nan")})
    with pytest.raises(ValueError, match="limit is 8000"):
        schema_.check_schema({"enum": ["x" * 9000]})
    schema_.check_schema({"type": "object", "title": "t", "description": "d", "properties": {"a": True}})
