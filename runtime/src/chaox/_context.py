"""Which simulation is loading or running in this interpreter.

A Chaox runtime runs one simulation per process (server), Web Worker (browser) or call (tests and the CLI run
them one after another), so plain module state is enough. Session._call sets these around every call into
the simulation's code (directly, without a context manager, to keep the per-step cost small); the channel
functions read them.
"""

from __future__ import annotations

from typing import TYPE_CHECKING

if TYPE_CHECKING:
    from ._session import Session

_loading: Session | None = None
_running: Session | None = None


def loading() -> Session | None:
    return _loading


def running() -> Session | None:
    return _running
