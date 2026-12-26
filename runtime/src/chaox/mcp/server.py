"""The local MCP server: the C12 tools, the guide and the player over stdio, on the MCP Python SDK.

Needs the mcp extra (``pip install 'chaox[mcp]'``); ``chaox mcp`` starts it. Nothing here runs user code: the
tools (``_tools``) start a child process for every check and run.
"""

from __future__ import annotations

import os
import signal
import sys
from pathlib import Path
from typing import Any

import anyio
import mcp_types as types
from mcp.server import Server
from mcp.server.apps import APP_MIME_TYPE, EXTENSION_ID, client_supports_apps
from mcp.server.stdio import stdio_server
from mcp.shared.exceptions import MCPError

from .._jobs import kill_all
from .._version import __version__
from ._content import guide_section
from ._contract import contract, player_html
from ._project import Project
from ._tools import LocalTools, Settings

__all__ = ["PLAYER_URI", "build_server", "serve"]

PLAYER_URI = "ui://chaox/player"
# JSON-RPC error for an unknown resource (MCP).
RESOURCE_NOT_FOUND = -32002
# The player is one self-contained page and recordings come inline, so it needs no outside origins (C14).
PLAYER_META = {"ui": {"csp": {"connectDomains": [], "resourceDomains": []}, "prefersBorder": True}}


def _supports_apps(ctx: Any) -> bool:
    try:
        return client_supports_apps(ctx)
    except Exception:  # an SDK change, a context without a session: assume a client without MCP Apps
        return False


def build_server(tools: LocalTools) -> Server:
    spec = contract()
    tool_list = [types.Tool.model_validate(t) for t in spec["tools"]]
    resource_list = [types.Resource.model_validate(r) for r in spec["resources"]]
    topics: dict[str, str] = spec["guide"]["topics"]

    async def list_tools(ctx: Any, params: Any) -> types.ListToolsResult:
        return types.ListToolsResult(tools=tool_list)

    async def call_tool(ctx: Any, params: types.CallToolRequestParams) -> types.CallToolResult:
        try:
            structured, text, is_error = await tools.call(params.name, params.arguments, apps=_supports_apps(ctx))
        except LookupError as exc:
            raise MCPError(code=types.INVALID_PARAMS, message=str(exc))
        return types.CallToolResult(
            content=[types.TextContent(text=text)], structured_content=structured, is_error=is_error
        )

    async def list_resources(ctx: Any, params: Any) -> types.ListResourcesResult:
        return types.ListResourcesResult(resources=resource_list)

    async def read_resource(ctx: Any, params: types.ReadResourceRequestParams) -> types.ReadResourceResult:
        uri = str(params.uri)
        if uri == PLAYER_URI:
            content = types.TextResourceContents(
                uri=uri, mime_type=APP_MIME_TYPE, text=player_html(), _meta=PLAYER_META
            )
            return types.ReadResourceResult(contents=[content])
        if uri == "chaox://guide" or (
            uri.startswith("chaox://guide/") and uri.removeprefix("chaox://guide/") in topics
        ):
            topic = uri.removeprefix("chaox://guide").lstrip("/")
            text = guide_section(topics[topic] if topic else None)
            return types.ReadResourceResult(
                contents=[types.TextResourceContents(uri=uri, mime_type="text/markdown", text=text)]
            )
        raise MCPError(code=RESOURCE_NOT_FOUND, message=f"No resource {uri}")

    server = Server(
        "chaox",
        version=__version__,
        title="Chaox",
        instructions=spec["instructions"],
        on_list_tools=list_tools,
        on_call_tool=call_tool,
        on_list_resources=list_resources,
        on_read_resource=read_resource,
    )
    server.extensions[EXTENSION_ID] = {}
    return server


def _stop_on(signum: int, frame: Any) -> None:
    """SIGTERM or SIGHUP (the client, or the terminal, closing): stop every run first, then exit."""
    kill_all(f"the server got signal {signum}")
    os._exit(128 + signum)


def serve(directory: Path, settings: Settings) -> None:
    """Serves the tools over stdio until the client closes the connection, the server gets SIGTERM or SIGHUP, or
    Ctrl-C; runs still going are killed then. (A server killed outright leaves its runs to their lifelines.)"""
    server = build_server(LocalTools(Project(directory), settings))
    for name in ("SIGTERM", "SIGHUP"):
        if hasattr(signal, name):
            signal.signal(getattr(signal, name), _stop_on)

    async def main() -> None:
        async with stdio_server() as (read_stream, write_stream):
            await server.run(read_stream, write_stream, server.create_initialization_options())

    try:
        anyio.run(main)
    except KeyboardInterrupt:
        pass
    finally:
        kill_all()
        sys.stderr.flush()
