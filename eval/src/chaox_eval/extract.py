"""Finds the code in a model's reply, the way the 0.2 AI builder does (``ChaoxAiService.StreamChatCoreAsync``).

A code block is text between triple backticks. Blocks tagged ``python``, ``py`` or untagged count; a block the
reply leaves open at the end counts whatever its tag. Both arms use the same rule.
"""

from __future__ import annotations

FENCE = "```"
CODE_LANGUAGES = ("python", "py", "")


def code_blocks(reply: str) -> list[str]:
    blocks: list[str] = []
    pos = 0
    while True:
        start = reply.find(FENCE, pos)
        if start < 0:
            return blocks
        newline = reply.find("\n", start + len(FENCE))
        if newline < 0:
            return blocks
        language = reply[start + len(FENCE) : newline].strip().lower()
        end = reply.find(FENCE, newline + 1)
        if end < 0:
            code = reply[newline + 1 :].strip()
            if code:
                blocks.append(code)
            return blocks
        code = reply[newline + 1 : end].strip()
        if code and language in CODE_LANGUAGES:
            blocks.append(code)
        pos = end + len(FENCE)


def fence(code: str) -> str:
    """How the repair loop shows the model its own code again (as the AI builder does)."""
    return f"{FENCE}python\n{code}\n{FENCE}"
