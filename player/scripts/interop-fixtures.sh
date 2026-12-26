#!/usr/bin/env bash
# Regenerates test/fixtures/interop/: recordings written by the chaox runtime's own CLI, which the player's
# tests replay to prove the two sides agree on C3/C4. Usage: scripts/interop-fixtures.sh [path/to/runtime]
set -euo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
runtime="$(cd "${1:-$here/../runtime}" && pwd)"
out="$here/test/fixtures/interop"
rm -rf "$out"
mkdir -p "$out"
run() { uv run -q --project "$runtime" chaox run "$1" --steps "$2" --seed 1 --out "$out/$(basename "$1" .py)" --quiet; }
run "$runtime/examples/boids.py" 50
run "$runtime/examples/network_contagion.py" 50
run "$runtime/examples/forest_fire.py" 12
run "$here/test/fixtures/sims/labels.py" 20  # text labels and per-point CSS colors
uv run -q --project "$runtime" chaox version | head -1
