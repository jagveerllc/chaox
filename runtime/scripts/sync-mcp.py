#!/usr/bin/env python3
"""Copies the MCP tool contract into the package: shared/mcp/tools.json -> src/chaox/mcp/tools.json.

    python3 scripts/sync-mcp.py           # copy
    python3 scripts/sync-mcp.py --check   # exit 1 if the copy differs (CI)

`chaox mcp` serves the copy, so its tools/list is exactly the contract. The player page it serves
(src/chaox/mcp/player.html) is built from sandbox/ by `npm run build:mcp-app -- --sync` there.
"""

from __future__ import annotations

import sys
from pathlib import Path

RUNTIME = Path(__file__).resolve().parents[1]
SOURCE = RUNTIME.parent / "shared" / "mcp" / "tools.json"
TARGET = RUNTIME / "src" / "chaox" / "mcp" / "tools.json"


def main(argv: list[str]) -> int:
    contract = SOURCE.read_bytes()
    if "--check" in argv:
        if not TARGET.exists() or TARGET.read_bytes() != contract:
            rel = TARGET.relative_to(RUNTIME.parent)
            print(f"{rel} differs from shared/mcp/tools.json: run python3 runtime/scripts/sync-mcp.py", file=sys.stderr)
            return 1
        return 0
    TARGET.write_bytes(contract)
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
