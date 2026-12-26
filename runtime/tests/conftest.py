from __future__ import annotations

import textwrap
from collections.abc import Iterator
from contextlib import contextmanager

import pytest

import chaox as cx
from chaox import _context


def sim(body: str, header: str = "import numpy as np\nimport chaox as cx\n") -> str:
    """A simulation source from an indented snippet."""
    return header + textwrap.dedent(body).lstrip("\n")


@contextmanager
def setting_up(**limits: int) -> Iterator[cx.Session]:
    """A session whose setup() is running, so channel calls from a test work as they would in setup()."""
    session = cx.Session(sim("def setup(sim): pass\ndef step(sim, dt): pass\n"), seed=1, limits=limits)
    session.setup()
    previous, _context._running = _context._running, session
    try:
        yield session
    finally:
        _context._running = previous


def frame(session: cx.Session) -> cx.Frame:
    """What was emitted since the last frame."""
    return session._take_frame(1, 1.0)


@pytest.fixture
def minimal() -> str:
    return sim(
        """
        params = cx.params(n=cx.integer(10, min=1, max=100), rate=0.5)
        cx.settings(steps=20, dt=0.5)

        def setup(sim):
            sim.x = sim.rng.uniform(0, 1, sim.params.n)

        def step(sim, dt):
            sim.x = sim.x + sim.rng.normal(0, sim.params.rate, sim.x.shape) * dt
            cx.metric("mean", sim.x.mean())
            cx.points("xs", np.column_stack([np.arange(sim.params.n), sim.x]))
        """
    )
