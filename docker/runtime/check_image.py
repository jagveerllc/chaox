"""Checks a runtime image against runtime/packages.json (C7) and the lock. Run inside the image:

    docker run --rm --entrypoint /opt/chaox/bin/python -v "$PWD/runtime/packages.json:/check/packages.json:ro" \\
      -v "$PWD/docker/runtime/requirements.txt:/check/requirements.txt:ro" \\
      -v "$PWD/docker/runtime/check_image.py:/check/check_image.py:ro" \\
      chaox-runtime:local -I /check/check_image.py /check/packages.json /check/requirements.txt

It fails unless Python is packages.json's, the installed distributions are exactly the lock's Linux pins (every
dependency included, nothing more, besides chaox and the run worker), every supported package and the worker
import, and the image runs as a non-root user. lock.py --check ties the lock to packages.json and to the browser
runtime's versions.
"""

import importlib
import importlib.metadata as md
import json
import os
import platform
import re
import sys

PIN = re.compile(r"^([A-Za-z0-9._-]+)==([^\s;\\]+)")
OURS = {"chaox", "chaox-worker"}


def normalize(name: str) -> str:
    return re.sub(r"[-_.]+", "-", name).lower()


def linux_pins(text: str) -> dict[str, str]:
    pins = {}
    for line in text.splitlines():
        m = PIN.match(line)
        if not m:
            continue
        marker = line.split(";", 1)[1] if ";" in line else ""
        if "sys_platform" in marker and "linux" not in marker:
            continue
        pins[normalize(m.group(1))] = m.group(2)
    return pins


def main(packages_path: str, requirements_path: str) -> int:
    with open(packages_path, encoding="utf-8") as f:
        spec = json.load(f)
    with open(requirements_path, encoding="utf-8") as f:
        pins = linux_pins(f.read())
    problems = []
    python = ".".join(platform.python_version_tuple()[:2])
    if python != spec["python"]:
        problems.append(f"Python {platform.python_version()}, packages.json says {spec['python']}")
    installed = {normalize(d.metadata["Name"]): d.version for d in md.distributions()}
    for name, want in spec["packages"].items():
        if installed.get(normalize(name)) != want:
            problems.append(f"{name} {installed.get(normalize(name))}, packages.json says {want}")
    for name, want in sorted(pins.items()):
        if installed.get(name) != want:
            problems.append(f"{name} {installed.get(name)}, the lock says {want}")
    for name in sorted(set(installed) - set(pins) - OURS):
        problems.append(f"{name} {installed[name]} is installed but not in the lock")
    for module in [*spec["packages"], "chaox", "chaox_worker", "chaox_worker.child"]:
        try:
            importlib.import_module(module)
        except Exception as e:  # noqa: BLE001 - report every failure
            problems.append(f"import {module}: {e!r}")
    if os.getuid() == 0:
        problems.append("the image runs as root")
    for p in problems:
        print(f"check_image: {p}", file=sys.stderr)
    if not problems:
        print(
            f"runtime image OK: Python {platform.python_version()}, {len(pins)} locked distributions exactly "
            f"({', '.join(f'{n} {v}' for n, v in sorted(pins.items()))}), chaox {md.version('chaox')}"
        )
    return 1 if problems else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1], sys.argv[2]))
