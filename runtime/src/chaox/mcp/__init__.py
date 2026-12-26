"""``chaox mcp``: the local MCP server, so an AI agent (Claude Code, Codex, VS Code, Claude Desktop) can write,
check, run and save Chaox simulations on this machine.

It serves the Chaox MCP tools over stdio: the same contract (``tools.json``, C12) as a Chaox server's hosted
``/mcp``. Checks and runs execute in child processes with time limits; runs and saved simulations are files in a
project directory (``./.chaox`` by default). Needs the mcp extra: ``pip install 'chaox[mcp]'``.

Nothing is imported here, so ``import chaox`` never needs the extra.
"""
