"""Run every example for a fixed number of steps and seed, and print a JSON digest of the results.

    python scripts/parity.py [--steps 300] [--seed 1] [--examples DIR] [--only NAME ...]

An example that calls a language model (cx.llm) replays the calls recorded next to it (NAME.llm.jsonl), so it runs
the same everywhere without a model, and one that reads data files (cx.data) gets the data/ directory next to it, as
chaox run does. One more case, "(data files)", writes a data directory (C16) and runs a simulation that reads it with
cx.data: the same listing (no links, directories or invalid names), values, errors, check warnings and run.json data
everywhere.

The digest holds each run's status, summary and the sha256 of its metric rows, recorded frames (the CXF
chunk before gzip, so it doesn't depend on the host's zlib) and logs, plus the metric values of the first
steps. scripts/pyodide-parity.mjs runs this same script in Pyodide and compares the two digests.

Arithmetic, sqrt and numpy's reductions give the same bits everywhere; transcendental functions (sin, exp,
log, pow, ...) and BLAS products can differ in the last bit between hosts, and chaotic models amplify that.
The comparison tells the two cases apart with the early metric values.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import sys
import tempfile
from pathlib import Path

import numpy as np

import chaox as cx
from chaox._recording import encode_chunk, logs_jsonl, metrics_csv, runtime_versions


def sha256(data: bytes | str) -> str:
    return hashlib.sha256(data.encode() if isinstance(data, str) else data).hexdigest()


EARLY_STEPS = 10


def digest(
    source: str, filename: str, steps: int, seed: int, llm_replay: Path | None = None, data_dir: Path | None = None
) -> dict:
    result = cx.run(source, seed=seed, steps=steps, filename=filename, llm_replay=llm_replay, data_dir=data_dir)
    early = [[step, name, value] for step, _, name, value in result.iter_metrics() if step <= EARLY_STEPS]
    return {
        "status": result.status,
        "steps_completed": result.steps_completed,
        "t": result.t,
        "summary": result.summary,
        "error": None if result.error is None else result.error.to_json(),
        "metric_rows": result.metric_rows,
        "metrics_sha256": sha256(metrics_csv(result.iter_metrics())),
        "frames": len(result.frames),
        "frames_sha256": sha256(encode_chunk(result.frames, compress=False)),
        "logs_sha256": sha256(logs_jsonl(result.logs)),
        "early_metrics": early,
        "data": result.manifest().get("data"),
    }


DATA_SIM = '''"""Data files: the same listing, values and errors in every host."""

import json

import numpy as np

import chaox as cx

TABLE = np.loadtxt(cx.data("table.csv"), delimiter=",", skiprows=1, ndmin=2)
REGIONS = json.loads(cx.data("regions.json").read_text(encoding="utf-8"))


def setup(sim):
    sim.weights = np.load(cx.data("weights.npy"))
    sim.total = 0.0
    try:
        cx.data("../table.csv")
    except FileNotFoundError as error:
        sim.refused = str(error)


def step(sim, dt):
    sim.total += float(TABLE[:, 1] @ sim.weights[: len(TABLE)]) * dt
    cx.metric("total", sim.total)


def summary(sim):
    return {"files": cx.data_files(), "regions": REGIONS, "refused": sim.refused, "total": sim.total}
'''


def data_case(steps: int, seed: int) -> dict:
    """The "(data files)" case: a run with a data directory, one without it, and a check without it."""
    with tempfile.TemporaryDirectory() as temp:
        root = Path(temp) / "data"
        root.mkdir()
        (root / "table.csv").write_text("x,y\n1,2\n3,4\n5,6\n", encoding="utf-8")
        np.save(root / "weights.npy", np.array([0.5, 0.25, 0.125, 0.0625]))
        (root / "regions.json").write_text(json.dumps({"north": [1, 2], "south": "é"}), encoding="utf-8")
        (root / "bad name.csv").write_text("x\n", encoding="utf-8")
        (root / "sub").mkdir()
        os.symlink("table.csv", root / "link.csv")
        out = digest(DATA_SIM, "data_files.py", steps, seed, data_dir=root)
    missing = cx.run(DATA_SIM, seed=seed, steps=1, filename="data_files.py")
    checked = cx.check(DATA_SIM, filename="data_files.py")
    out["data"] = {
        "run": out["data"],
        "missing": None if missing.error is None else missing.error.to_json(),
        "check": [{k: v for k, v in p.items() if k != "traceback"} for p in checked["problems"]],
    }
    return out


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument("--steps", type=int, default=300)
    parser.add_argument("--seed", type=int, default=1)
    parser.add_argument("--examples", default=str(Path(__file__).resolve().parents[1] / "examples"))
    parser.add_argument("--only", nargs="*", default=None, help="example names (default: all)")
    args = parser.parse_args(argv)

    paths = sorted(Path(args.examples).glob("*.py"))
    if args.only:
        paths = [p for p in paths if p.stem in args.only]
    out = {"runtime": runtime_versions(), "steps": args.steps, "seed": args.seed, "examples": {}}
    for path in paths:
        source = path.read_text(encoding="utf-8")
        replay = path.with_name(f"{path.stem}.llm.jsonl")
        data = path.parent / "data" if cx.inspect_source(source, path.name).data else None
        out["examples"][path.stem] = digest(
            source, path.name, args.steps, args.seed, replay if replay.exists() else None, data
        )
    if not args.only or "(data files)" in args.only:
        out["examples"]["(data files)"] = data_case(args.steps, args.seed)
    # Versions are read after the runs, once every package the examples import has been loaded.
    out["runtime"] = runtime_versions()
    json.dump(out, sys.stdout, indent=2, sort_keys=True)
    sys.stdout.write("\n")
    return 0


if __name__ == "__main__":
    sys.exit(main())
