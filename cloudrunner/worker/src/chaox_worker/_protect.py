"""Process hardening the worker applies before it does anything else (``__main__`` imports this first)."""

from __future__ import annotations

import ctypes
import sys

# prctl options from <linux/prctl.h>.
PR_SET_PDEATHSIG, PR_SET_DUMPABLE, PR_SET_CHILD_SUBREAPER = 1, 4, 36
libc = ctypes.CDLL(None, use_errno=True) if sys.platform.startswith("linux") else None


def make_non_dumpable() -> None:
    """PR_SET_DUMPABLE=0: /proc/<pid>/environ, mem and fd of this process become unreadable to the same user.

    The process executor writes the task's token to stdin only once this process is non-dumpable, so the token is
    never in any environment. That doesn't hide it from other processes of the same user: one that opened the stdin
    pipe through /proc/<pid>/fd/0 before this call keeps it and can read the token from it.

    A worker that can't do this ends here: the simulation could read its token.
    """
    _prctl("PR_SET_DUMPABLE", PR_SET_DUMPABLE, 0)


def adopt_orphans() -> None:
    """PR_SET_CHILD_SUBREAPER: a process whose parent ends becomes this one's child, not PID 1's, so the worker finds
    whatever the simulation started (``worker.stop_descendants``)."""
    _prctl("PR_SET_CHILD_SUBREAPER", PR_SET_CHILD_SUBREAPER, 1)


def _prctl(name: str, option: int, value: int) -> None:
    if libc is not None and libc.prctl(option, value, 0, 0, 0) != 0:
        print(f"chaox-worker: prctl({name}) failed: errno {ctypes.get_errno()}", file=sys.stderr)
        sys.exit(3)
