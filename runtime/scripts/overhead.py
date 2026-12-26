"""How much time the runtime adds per step: run tiny simulations whose own work is negligible.

    python scripts/overhead.py [--steps 50000]

Prints microseconds per step through Session.step() (what a live host pays) and through cx.run() (which
also records), best of three, for an empty step, a step with two metrics, and one with 100 points.
"""

from __future__ import annotations

import argparse
import time

import chaox as cx

EMPTY = "import numpy as np\nimport chaox as cx\ndef setup(sim):\n    sim.c = 0\ndef step(sim, dt):\n    sim.c += 1\n"
CASES = {
    "empty step": EMPTY,
    "two metrics": EMPTY + "    cx.metric('c', sim.c)\n    cx.metric('t', sim.t)\n",
    "100 points": EMPTY + "    cx.points('p', np.zeros((100, 2)), color=np.ones(100))\n",
}


def per_step(run, steps: int) -> float:
    best = float("inf")
    for _ in range(3):
        began = time.perf_counter()
        run()
        best = min(best, (time.perf_counter() - began) / steps * 1e6)
    return best


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument("--steps", type=int, default=50_000)
    steps = parser.parse_args().steps
    for name, source in CASES.items():

        def session_steps(source: str = source) -> None:
            session = cx.Session(source, seed=1)
            session.setup()
            for _ in range(steps):
                session.step()

        live = per_step(session_steps, steps)
        recorded = per_step(lambda source=source: cx.run(source, seed=1, steps=steps), steps)
        print(f"{name:12s}  Session.step {live:6.2f} µs   cx.run {recorded:6.2f} µs per step")


if __name__ == "__main__":
    main()
