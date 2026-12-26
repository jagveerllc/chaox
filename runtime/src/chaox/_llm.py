"""cx.llm() and cx.llm_batch(): language-model calls from a simulation, recorded so a run can be replayed.

A call goes to the run's provider: on a Chaox server, the run worker's bridge to the server's model (metered,
with per-run caps); on a laptop, the provider the environment names (``CHAOX_LLM_PROVIDER``, see
``_llm_providers``); in a replay, the calls a recording made. In the browser there is none. A check never calls a
model: it gets placeholders. Every call is kept as an entry of ``llm.jsonl`` (C18), with the hash of the request
as sent, so a replay can check that it asks the same things in the same order.
"""

from __future__ import annotations

import hashlib
import json
import math
import sys
import threading
from collections.abc import Mapping, Sequence
from dataclasses import dataclass, field
from typing import TYPE_CHECKING, Any, Protocol

from . import _context

if TYPE_CHECKING:
    from ._session import Session

__all__ = [
    "LLMError",
    "LLMRequest",
    "PlaceholderProvider",
    "ReplayProvider",
    "llm",
    "llm_batch",
    "read_replay",
]

# Per prompt and per system text, in characters; a server refuses more.
MAX_PROMPT_CHARS = 32_000
# Prompts per provider request; llm_batch splits longer lists into requests of this size.
MAX_BATCH = 64
MAX_OUTPUT_TOKENS = 16_384
# A model id: printable ASCII without spaces, at most this long (a server checks that it offers it).
MAX_MODEL_CHARS = 200
# How much of a prompt (and system text) llm.jsonl keeps, in UTF-8 bytes. The hash covers all of it.
RECORDED_PROMPT_BYTES = 8 * 1024
LLM_FILE = "llm.jsonl"
BROWSER_MESSAGE = (
    "cx.llm needs a server run: the browser can't call a model. Run it on the server, or on your machine with "
    "chaox run and CHAOX_LLM_PROVIDER"
)

CODES = (
    "no-provider",  # nothing to call: no CHAOX_LLM_PROVIDER locally
    "browser",  # cx.llm needs a server run
    "cap",  # the run's calls or tokens are used up
    "refused",  # the server or the provider refused: AI off, not in the plan, no budget, a bad key
    "invalid-json",  # with a schema: the answer wasn't valid JSON for it, after one retry
    "timeout",
    "unavailable",  # the provider or the server couldn't be reached
    "provider",  # the provider answered with an error
    "replay",  # a replay asked something the recording didn't
    "invalid",  # the request was refused as malformed
)


class LLMError(Exception):
    """A language-model call failed: ``code`` says why (``cap``, ``refused``, ``no-provider``, ``browser``,
    ``invalid-json``, ``timeout``, ``unavailable``, ``provider``, ``replay``, ``invalid``)."""

    def __init__(self, code: str, message: str):
        super().__init__(f"{code}: {message}")
        self.code = code if code in CODES else "provider"
        self.message = message


@dataclass(frozen=True)
class LLMRequest:
    """One prompt as it goes to the provider: the system text (a schema's instructions included), the prompt,
    the output cap, the temperature and the model the call chose (``None``: the run's own). ``sha256`` identifies it
    in llm.jsonl and in replays.

    ``schema``, when set, is the call's schema as a provider may enforce it itself (structured output,
    ``_llm_schema.native``). It isn't part of ``sha256``: the system text already holds the schema, and a provider
    may leave it out. ``model`` is, when set (so requests without one hash as they always did)."""

    system: str | None
    prompt: str
    max_tokens: int
    temperature: float | None
    schema: Mapping[str, Any] | None = field(default=None, compare=False, repr=False)
    model: str | None = None

    @property
    def sha256(self) -> str:
        fields: dict[str, Any] = {
            "max_tokens": self.max_tokens,
            "prompt": self.prompt,
            "system": self.system,
            "temperature": self.temperature,
        }
        if self.model is not None:
            fields["model"] = self.model
        canonical = json.dumps(fields, ensure_ascii=False, separators=(",", ":"), sort_keys=True)
        return hashlib.sha256(canonical.encode("utf-8", "surrogatepass")).hexdigest()


class Provider(Protocol):
    """What a run's LLM provider does. ``complete`` answers every request, in order, with a dict
    ``{"text", "model", "input_tokens", "output_tokens"}`` or ``{"error": {"code", "message"}}``; it raises
    LLMError when the whole request fails (a cap, a refusal). It gets at most ``max_batch`` requests (default
    MAX_BATCH) that share their system text, output cap, temperature and model."""

    def complete(self, requests: Sequence[LLMRequest]) -> list[dict[str, Any]]: ...


# -- the calls --------------------------------------------------------------------------------------------------


def _session(call: str) -> Session:
    session = _context._running
    if session is None:
        if _context._loading is not None:
            raise RuntimeError(f"{call}() can only be called from setup(), step() or done(), not at the top level")
        raise RuntimeError(f"{call}() can only be called while a simulation runs (from setup() or step())")
    return session


def _text(value: Any, what: str) -> str:
    if not isinstance(value, str):
        raise TypeError(f"{what} must be text (str), got {type(value).__name__}")
    if len(value) > MAX_PROMPT_CHARS:
        raise ValueError(f"{what} has {len(value)} characters; the limit is {MAX_PROMPT_CHARS}")
    return value


def _model(model: Any, call: str) -> str | None:
    if model is None:
        return None
    if not isinstance(model, str) or not 1 <= len(model) <= MAX_MODEL_CHARS or not all("!" <= c <= "~" for c in model):
        raise ValueError(
            f"{call}() model must be a model id of 1 to {MAX_MODEL_CHARS} printable characters without spaces "
            f"(or None for the run's own), got {model!r}"
        )
    return model


def _options(system: Any, max_tokens: Any, temperature: Any, call: str) -> tuple[str | None, int, float | None]:
    if system is not None:
        system = _text(system, f"{call}() system")
    if isinstance(max_tokens, bool) or not isinstance(max_tokens, int) or not 1 <= max_tokens <= MAX_OUTPUT_TOKENS:
        raise ValueError(
            f"{call}() max_tokens must be a whole number from 1 to {MAX_OUTPUT_TOKENS}, got {max_tokens!r}"
        )
    if temperature is not None:
        if isinstance(temperature, bool) or not isinstance(temperature, (int, float)):
            raise ValueError(f"{call}() temperature must be a number from 0 to 2, got {temperature!r}")
        temperature = float(temperature)
        if not (math.isfinite(temperature) and 0 <= temperature <= 2):
            raise ValueError(f"{call}() temperature must be a number from 0 to 2, got {temperature!r}")
    return system, max_tokens, temperature


def llm(
    prompt: str,
    *,
    system: str | None = None,
    schema: Mapping[str, Any] | None = None,
    max_tokens: int = 512,
    temperature: float | None = None,
    model: str | None = None,
) -> Any:
    """Ask the run's language model once and return its answer: text, or with ``schema`` (a JSON schema) the
    parsed JSON value, checked against the schema (one retry when the model's answer doesn't fit).

    ``model`` picks another model than the run's own: on a server one of the models it offers (some count more
    usage per token), on a laptop any model of ``CHAOX_LLM_PROVIDER``. Calls work in server runs (when the server
    and the workspace have AI) and on a laptop with ``CHAOX_LLM_PROVIDER`` set; in the browser they raise
    ``cx.LLMError`` ("cx.llm needs a server run"). Every call is recorded in the run's llm.jsonl, so
    ``chaox run --llm-replay`` can repeat the run exactly. For many agents, ask them all at once with
    ``cx.llm_batch``.
    """
    session = _session("cx.llm")
    prompt = _text(prompt, "cx.llm() prompt")
    return session._llm.ask(session, [prompt], system, schema, max_tokens, temperature, "cx.llm", model)[0]


def llm_batch(
    prompts: Sequence[str],
    *,
    system: str | None = None,
    schema: Mapping[str, Any] | None = None,
    max_tokens: int = 512,
    temperature: float | None = None,
    model: str | None = None,
) -> list[Any]:
    """Ask the run's language model every prompt at once (they run concurrently on the host's side) and return
    the answers in order: one call per step can serve every agent. Options as for ``cx.llm``. If any prompt
    fails, ``cx.LLMError`` is raised (the calls that succeeded are still recorded and counted)."""
    session = _session("cx.llm_batch")
    if isinstance(prompts, (str, bytes)) or not isinstance(prompts, Sequence):
        raise TypeError(f"cx.llm_batch() prompts must be a list of texts, got {type(prompts).__name__}")
    texts = [_text(p, f"cx.llm_batch() prompt {i}") for i, p in enumerate(prompts)]
    if not texts:
        return []
    return session._llm.ask(session, texts, system, schema, max_tokens, temperature, "cx.llm_batch", model)


# -- the run's state ---------------------------------------------------------------------------------------------


def _cut(text: str | None, limit: int = RECORDED_PROMPT_BYTES) -> str | None:
    """text cut to at most limit UTF-8 bytes, at a character boundary."""
    if text is None:
        return None
    data = text.encode("utf-8", "surrogatepass")
    if len(data) <= limit:
        return text
    return data[:limit].decode("utf-8", "ignore")


def _count(value: Any) -> int:
    return int(value) if isinstance(value, (int, float)) and not isinstance(value, bool) and value >= 0 else 0


class LLMState:
    """One session's calls: its provider (resolved on the first call when not given), the llm.jsonl entries and
    the token counts. Calls from several threads are taken one at a time."""

    def __init__(self, provider: Any = None):
        self.provider = provider
        self.entries: list[dict[str, Any]] = []
        self.input_tokens = 0
        self.output_tokens = 0
        self.placeholders = 0  # answers a check made up instead of calling a model
        self._notes: set[str] = set()  # what the log already says about the answers
        self._lock = threading.Lock()

    def _resolve(self) -> Any:
        if self.provider is None:
            if in_browser():  # before loading the HTTP client, which the browser couldn't use anyway
                raise LLMError("browser", BROWSER_MESSAGE)
            from ._llm_providers import provider_from_env

            self.provider = provider_from_env()
        return self.provider

    def ask(
        self,
        session: Session,
        prompts: list[str],
        system: Any,
        schema: Mapping[str, Any] | None,
        max_tokens: Any,
        temperature: Any,
        call: str,
        model: Any = None,
    ) -> list[Any]:
        system, max_tokens, temperature = _options(system, max_tokens, temperature, call)
        model = _model(model, call)
        native: Mapping[str, Any] | None = None
        if schema is not None:
            from ._llm_schema import check_schema, instructions, native_schema

            check_schema(schema, call)
            system = instructions(system, schema)
            native = native_schema(schema)
        with self._lock:
            provider = self._resolve()
            if isinstance(provider, PlaceholderProvider):
                self.placeholders += len(prompts)
                return [provider.answer(schema) for _ in prompts]
            requests = [LLMRequest(system, p, max_tokens, temperature, native, model) for p in prompts]
            answers = self._call(session, provider, requests)
            failed = next((i for i, a in enumerate(answers) if "error" in a), None)
            if failed is not None:
                raise self._error(answers[failed], failed, len(prompts), call)
            texts = [a["text"] for a in answers]
            if schema is None:
                return texts
            return self._parse(session, provider, requests, texts, schema, call)

    def _parse(
        self,
        session: Session,
        provider: Any,
        requests: list[LLMRequest],
        texts: list[str],
        schema: Mapping[str, Any],
        call: str,
    ) -> list[Any]:
        from ._llm_schema import parse, retry_prompt

        values: list[Any] = [None] * len(texts)
        retry: list[int] = []
        reasons: dict[int, str] = {}
        for i, text in enumerate(texts):
            ok, value = parse(text, schema)
            if ok:
                values[i] = value
            else:
                retry.append(i)
                reasons[i] = value
        if not retry:
            return values
        again = [
            LLMRequest(
                requests[i].system,
                retry_prompt(requests[i].prompt, texts[i], reasons[i]),
                requests[i].max_tokens,
                requests[i].temperature,
                requests[i].schema,
                requests[i].model,
            )
            for i in retry
        ]
        answers = self._call(session, provider, again)
        for i, answer in zip(retry, answers, strict=True):
            if "error" in answer:
                raise self._error(answer, i, len(texts), call)
            ok, value = parse(answer["text"], schema)
            if not ok:
                where = f"prompt {i} of {len(texts)}: " if len(texts) > 1 else ""
                raise LLMError(
                    "invalid-json",
                    f"{where}the model's answer isn't JSON that matches the schema, after one retry ({value})",
                )
            values[i] = value
        return values

    def _call(self, session: Session, provider: Any, requests: list[LLMRequest]) -> list[dict[str, Any]]:
        """Every request answered (a dict with text or error), in order; each one recorded."""
        size = max(1, min(int(getattr(provider, "max_batch", MAX_BATCH) or MAX_BATCH), MAX_BATCH))
        answers: list[dict[str, Any]] = []
        for start in range(0, len(requests), size):
            chunk = requests[start : start + size]
            try:
                got = provider.complete(chunk)
                if not isinstance(got, list) or len(got) != len(chunk):
                    raise LLMError("provider", f"the provider answered {len(got) if isinstance(got, list) else 0} "
                                   f"of {len(chunk)} prompts")  # fmt: skip
                for note in (a.get("note") for a in got if isinstance(a, Mapping)):
                    if isinstance(note, str) and note not in self._notes:
                        self._notes.add(note)
                        session._log("warn", note)
                got = [_answer(a) for a in got]
            except LLMError as exc:
                got = [{"error": {"code": exc.code, "message": exc.message}} for _ in chunk]
            for request, answer in zip(chunk, got, strict=True):
                self._record(session, request, answer)
            answers.extend(got)
            stop = next((a["error"] for a in got if "error" in a and a["error"]["code"] in ("cap", "refused")), None)
            if stop is not None and not isinstance(provider, ReplayProvider):
                # Nothing later in this call would be answered either: the rest is recorded with that error, unsent.
                # A replay goes on instead, so that it steps past those entries of its recording (answering each
                # with it) and asks the next call what the recorded run asked next.
                for request in requests[start + size :]:
                    answer = {"error": dict(stop)}
                    self._record(session, request, answer)
                    answers.append(answer)
                break
        return answers

    def _record(self, session: Session, request: LLMRequest, answer: dict[str, Any]) -> None:
        entry: dict[str, Any] = {
            "i": len(self.entries),
            "step": session._log_step,
            "t": session._log_t,
            "model": answer.get("model") or request.model,
            "prompt_sha256": request.sha256,
            "prompt": _cut(request.prompt),
        }
        if request.system is not None:
            entry["system"] = _cut(request.system)
        entry["response"] = answer.get("text")
        entry["input_tokens"] = _count(answer.get("input_tokens"))
        entry["output_tokens"] = _count(answer.get("output_tokens"))
        if "error" in answer:
            entry["error"] = answer["error"]
        self.input_tokens += entry["input_tokens"]
        self.output_tokens += entry["output_tokens"]
        self.entries.append(entry)

    @staticmethod
    def _error(answer: dict[str, Any], index: int, total: int, call: str) -> LLMError:
        error = answer["error"]
        where = f"prompt {index} of {total}: " if total > 1 else ""
        return LLMError(str(error.get("code") or "provider"), where + str(error.get("message") or "the call failed"))


def _answer(raw: Any) -> dict[str, Any]:
    """A provider's answer, checked: text and counts, or an error with a known code."""
    if not isinstance(raw, Mapping):
        return {"error": {"code": "provider", "message": "the provider gave no answer"}}
    if "error" in raw:
        error = raw["error"] if isinstance(raw["error"], Mapping) else {}
        code = str(error.get("code") or "provider")
        return {
            "error": {"code": code if code in CODES else "provider", "message": str(error.get("message") or "")[:2000]}
        }
    text = raw.get("text")
    if not isinstance(text, str):
        return {"error": {"code": "provider", "message": "the provider's answer has no text"}}
    model = raw.get("model")
    return {
        "text": text,
        "model": model if isinstance(model, str) else None,
        "input_tokens": _count(raw.get("input_tokens")),
        "output_tokens": _count(raw.get("output_tokens")),
    }


# -- checks and replays ------------------------------------------------------------------------------------------


class PlaceholderProvider:
    """A check's provider: no model is called. Each answer is a placeholder: "" for text, and with a schema the
    simplest value it allows (``_llm_schema.example``)."""

    def answer(self, schema: Mapping[str, Any] | None) -> Any:
        if schema is None:
            return ""
        from ._llm_schema import example

        return example(schema)

    def complete(self, requests: Sequence[LLMRequest]) -> list[dict[str, Any]]:  # pragma: no cover - not called
        return [{"text": "", "model": None} for _ in requests]


def read_replay(path: Any) -> list[dict[str, Any]]:
    """The entries of a recording's llm.jsonl: ``path`` is the recording's directory or the file itself."""
    from pathlib import Path

    target = Path(path)
    if target.is_dir():
        manifest = target / "run.json"
        name = LLM_FILE
        if manifest.is_file():
            try:
                name = (json.loads(manifest.read_text(encoding="utf-8")).get("llm") or {}).get("file") or LLM_FILE
            except (ValueError, AttributeError):
                name = LLM_FILE
        target = target / Path(str(name)).name
    try:
        lines = target.read_text(encoding="utf-8").split("\n")
    except FileNotFoundError:
        raise ValueError(f"{target}: no such file (a replay needs the recording's {LLM_FILE})") from None
    entries = []
    for number, line in enumerate(lines, 1):
        if not line.strip():
            continue
        try:
            entry = json.loads(line)
        except ValueError:
            raise ValueError(f"{target}, line {number}: not JSON") from None
        if not isinstance(entry, dict) or not isinstance(entry.get("prompt_sha256"), str):
            raise ValueError(f"{target}, line {number}: not an llm.jsonl entry (no prompt_sha256)")
        entries.append(entry)
    return entries


class ReplayProvider:
    """Answers with a recording's calls, in order, as long as each request is the one recorded (same system
    text, prompt, max_tokens, temperature and model, by hash). A request that differs, or one more than the recording
    has, raises LLMError ``replay``."""

    max_batch = MAX_BATCH

    def __init__(self, entries: Sequence[Mapping[str, Any]], source: str = "the recording"):
        self.entries = list(entries)
        self.source = source
        self.next = 0

    def complete(self, requests: Sequence[LLMRequest]) -> list[dict[str, Any]]:
        answers = []
        for request in requests:
            if self.next >= len(self.entries):
                raise LLMError(
                    "replay",
                    f"call {self.next} wasn't recorded: {self.source} has {len(self.entries)} calls. The run asks more "
                    "than the recorded one did (different code, parameters, seed or steps?)",
                )
            entry = self.entries[self.next]
            if entry.get("prompt_sha256") != request.sha256:
                raise LLMError(
                    "replay",
                    f"call {self.next} differs from {self.source}'s (recorded at step {entry.get('step')}): "
                    f"recorded prompt {_preview(entry.get('prompt'))}, asked {_preview(request.prompt)}. "
                    "Replays need the same code, parameters, seed and steps",
                )
            self.next += 1
            if isinstance(entry.get("error"), Mapping):
                answers.append({"error": dict(entry["error"])})
            else:
                answers.append(
                    {
                        "text": entry.get("response") if isinstance(entry.get("response"), str) else "",
                        "model": entry.get("model"),
                        "input_tokens": entry.get("input_tokens"),
                        "output_tokens": entry.get("output_tokens"),
                    }
                )
        return answers


def _preview(text: Any, limit: int = 80) -> str:
    text = text if isinstance(text, str) else ""
    text = " ".join(text.split())
    return repr(text if len(text) <= limit else text[: limit - 1] + "…")


def in_browser() -> bool:
    return sys.platform == "emscripten"
