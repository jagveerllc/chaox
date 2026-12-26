"""A provider that answers from files instead of a model, so the whole pipeline runs without keys.

By default it answers with the task's reference solution (``references/<task>.py``). A script
(``{"task/arm": [reply, ...]}``, ``*`` matching any task) gives replies per attempt instead; the last reply
repeats. In replies, ``{reference}`` and ``{broken}`` become that code in a python block.
"""

from __future__ import annotations

import json
from collections.abc import Mapping, Sequence
from pathlib import Path

from ..extract import fence
from ..paths import REFERENCES_DIR
from .base import Completion, GenerationSettings, Message, Provider, ProviderError, RequestContext


def _estimate_tokens(text: str) -> int:
    return max(1, len(text) // 4)


class StubProvider(Provider):
    name = "stub"

    def __init__(
        self,
        settings: GenerationSettings,
        *,
        script: Mapping[str, Sequence[str]] | None = None,
        references: Path = REFERENCES_DIR,
    ):
        super().__init__("stub", settings)
        self.script = dict(script or {})
        self.references = references

    @classmethod
    def from_file(cls, settings: GenerationSettings, path: Path) -> StubProvider:
        script = json.loads(path.read_text(encoding="utf-8"))
        if not isinstance(script, dict) or not all(isinstance(v, list) for v in script.values()):
            raise ValueError(f"{path}: a stub script maps 'task/arm' to a list of replies")
        return cls(settings, script=script)

    def _code(self, kind: str, task: str) -> str:
        path = {
            "reference": self.references / f"{task}.py",
            "broken": self.references / "broken" / f"{task}.py",
        }[kind]
        if not path.exists():
            raise ProviderError(f"stub: no {kind} code for {task} ({path})")
        return path.read_text(encoding="utf-8").strip()

    def _expand(self, reply: str, task: str) -> str:
        for kind in ("reference", "broken"):
            token = "{" + kind + "}"
            if token in reply:
                reply = reply.replace(token, fence(self._code(kind, task)))
        return reply

    def reply_for(self, context: RequestContext) -> str:
        for key in (f"{context.task}/{context.arm}", f"*/{context.arm}", context.task, "*"):
            if self.script.get(key):
                replies = self.script[key]
                return replies[min(context.attempt, len(replies)) - 1]
        return "Here is the simulation.\n\n{reference}\n"

    def complete(self, system: str, messages: list[Message], *, context: RequestContext) -> Completion:
        text = self._expand(self.reply_for(context), context.task)
        prompt = system + "".join(m.content for m in messages)
        return Completion(text, "stub", _estimate_tokens(prompt), _estimate_tokens(text), "end_turn", 0.0)
