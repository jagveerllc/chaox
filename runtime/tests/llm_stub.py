"""A stand-in model server for tests: the OpenAI Chat Completions, Anthropic Messages and Gemini generateContent
APIs on localhost, answering from a script. Never a real model.

    with StubModel() as stub:                 # stub.url, stub.requests (every request: path, headers, body)
        stub.script = lambda system, prompt: "an answer"
        stub.fail = [429, 500]                # the next requests answer these statuses first
        stub.refusal = "..."                  # what an error answer says

``python tests/llm_stub.py record`` re-records the town-meeting example's calls (examples/*.llm.jsonl) against
the scripted stand-in, whose answers follow the neighbours' majority.
"""

from __future__ import annotations

import json
import re
import sys
import threading
import time
from collections.abc import Callable
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

EXAMPLES = Path(__file__).resolve().parents[1] / "examples"


def town_meeting(system: str | None, prompt: str) -> str:
    """The town meeting's resident, scripted: follows the majority of itself and its neighbours (ties keep
    the stance), and answers with the decision's JSON."""
    own = re.search(r"Your stance so far: (\w+)", prompt)
    heard = re.findall(r"said \((\w+)\)", prompt)
    stance = own.group(1) if own else "undecided"
    votes = [stance, *heard]
    counts = {s: votes.count(s) for s in ("for", "against", "undecided")}
    best = max(counts.values())
    leaders = [s for s, c in counts.items() if c == best]
    choice = stance if stance in leaders else leaders[0]
    if "rarely change" in (system or "") and choice != stance and counts[choice] < 3:
        choice = stance
    name = re.search(r"You are (\w+)", prompt)
    reason = f"{name.group(1) if name else 'I'} hears {', '.join(heard) or 'nobody'} and stays {choice}"
    if choice != stance:
        reason = f"{name.group(1) if name else 'I'} is persuaded by the neighbours: now {choice}"
    return json.dumps({"stance": choice, "reason": reason[:120]})


def default_script(system: str | None, prompt: str) -> str:
    if "Your stance so far" in prompt:
        return town_meeting(system, prompt)
    return f"stub answer to: {prompt[:40]}"


class StubModel:
    def __init__(self) -> None:
        self.script: Callable[[str | None, str], str] = default_script
        self.fail: list[int] = []
        self.refusal = "stub error"
        self.delay = 0.0
        self.requests: list[dict[str, Any]] = []
        self._lock = threading.Lock()
        stub = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args: Any) -> None:
                pass

            def do_POST(self) -> None:
                body = json.loads(self.rfile.read(int(self.headers.get("Content-Length", "0"))) or b"{}")
                with stub._lock:
                    stub.requests.append(
                        {"path": self.path, "headers": {k.lower(): v for k, v in self.headers.items()}, "body": body}
                    )
                    status = stub.fail.pop(0) if stub.fail else 200
                if stub.delay:
                    time.sleep(stub.delay)
                if status != 200:
                    self._send(
                        status,
                        {
                            "error": {
                                "message": f"{stub.refusal} {status} for key {self.headers.get('x-api-key') or ''}"
                            }
                        },
                    )
                    return
                self._send(200, stub.answer(self.path, body))

            def _send(self, status: int, data: dict[str, Any]) -> None:
                raw = json.dumps(data).encode()
                self.send_response(status)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(raw)))
                if status == 429:
                    self.send_header("Retry-After", "0")
                self.end_headers()
                self.wfile.write(raw)

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.url = f"http://127.0.0.1:{self.server.server_address[1]}"
        self._thread = threading.Thread(target=self.server.serve_forever, daemon=True)

    def __enter__(self) -> StubModel:
        self._thread.start()
        return self

    def __exit__(self, *exc: Any) -> None:
        self.server.shutdown()
        self.server.server_close()

    def answer(self, path: str, body: dict[str, Any]) -> dict[str, Any]:
        if path.endswith("/chat/completions"):
            messages = body.get("messages", [])
            system = next((m["content"] for m in messages if m["role"] == "system"), None)
            prompt = next(m["content"] for m in messages if m["role"] == "user")
            text = self.script(system, prompt)
            return {
                "model": body.get("model"),
                "choices": [{"index": 0, "message": {"role": "assistant", "content": text}, "finish_reason": "stop"}],
                "usage": {"prompt_tokens": len(prompt) // 4 + 1, "completion_tokens": len(text) // 4 + 1},
            }
        if path.endswith("/v1/messages"):
            prompt = body["messages"][0]["content"]
            text = self.script(body.get("system"), prompt)
            return {
                "model": body.get("model"),
                "content": [{"type": "text", "text": text}],
                "stop_reason": "end_turn",
                "usage": {"input_tokens": len(prompt) // 4 + 1, "output_tokens": len(text) // 4 + 1},
            }
        if ":generateContent" in path:
            prompt = body["contents"][0]["parts"][0]["text"]
            system = (body.get("systemInstruction") or {}).get("parts", [{}])[0].get("text")
            text = self.script(system, prompt)
            return {
                "candidates": [{"content": {"role": "model", "parts": [{"text": text}]}, "finishReason": "STOP"}],
                "usageMetadata": {"promptTokenCount": len(prompt) // 4 + 1, "candidatesTokenCount": len(text) // 4 + 1},
                "modelVersion": path.split("/models/")[1].split(":")[0],
            }
        return {"error": {"message": f"no route {path}"}}


def record(name: str = "llm_town_meeting") -> Path:
    """Run the example against the stand-in and write its calls next to it as NAME.llm.jsonl."""
    import tempfile

    import chaox as cx
    from chaox._llm_providers import provider_from_env

    source = (EXAMPLES / f"{name}.py").read_text(encoding="utf-8")
    with StubModel() as stub, tempfile.TemporaryDirectory() as out:
        env = {"CHAOX_LLM_PROVIDER": "openai", "CHAOX_LLM_MODEL": "stub-model", "CHAOX_LLM_BASE_URL": stub.url + "/v1"}
        result = cx.run(source, seed=1, filename=f"{name}.py", llm=provider_from_env(env), directory=out)
        if result.status != "completed":
            raise SystemExit(result.error.describe() if result.error else result.status)
        target = EXAMPLES / f"{name}.llm.jsonl"
        target.write_bytes((Path(out) / "llm.jsonl").read_bytes())
    return target


if __name__ == "__main__":
    if sys.argv[1:] == ["record"]:
        print(record())
    else:
        print(__doc__)
