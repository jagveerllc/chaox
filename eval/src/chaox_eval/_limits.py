"""Sets resource limits, then executes the command: ``python -m chaox_eval._limits --cpu S --fsize B -- cmd...``.

A separate launcher instead of ``preexec_fn``, which isn't safe while the runner's threads are running.
"""

from __future__ import annotations

import argparse
import os
import resource
import sys


def _set(limit: int, value: int) -> None:
    try:
        _, hard = resource.getrlimit(limit)
        if hard != resource.RLIM_INFINITY:
            value = min(value, hard)
        resource.setrlimit(limit, (value, value))
    except (ValueError, OSError):
        pass  # not supported here (RLIMIT_AS on macOS); the wall-clock timeout still applies


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--cpu", type=int, required=True, help="CPU seconds")
    parser.add_argument("--fsize", type=int, required=True, help="largest file the process may write, in bytes")
    parser.add_argument("--memory", type=int, default=0, help="address space in bytes (Linux only; 0 = no limit)")
    parser.add_argument("cmd", nargs=argparse.REMAINDER)
    args = parser.parse_args()
    cmd = args.cmd[1:] if args.cmd[:1] == ["--"] else args.cmd
    if not cmd:
        parser.error("no command")
    _set(resource.RLIMIT_CPU, args.cpu)
    _set(resource.RLIMIT_FSIZE, args.fsize)
    _set(resource.RLIMIT_CORE, 0)
    if args.memory and sys.platform.startswith("linux"):
        _set(resource.RLIMIT_AS, args.memory)
    os.execvp(cmd[0], cmd)


if __name__ == "__main__":
    main()
