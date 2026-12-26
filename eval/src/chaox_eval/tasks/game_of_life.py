import numpy as np

from ..checks import Check
from . import Task

SIZE = 40

PROMPT = """\
Conway's Game of Life on a 40 × 40 grid that wraps around at the edges (the top row is next to the bottom \
row, and the left column next to the right one). Start with a single glider: the live cells are at \
(row, column) = (35, 36), (36, 37), (37, 35), (37, 36) and (37, 37), counting from 0, and every other cell \
is dead. Use the standard rules: a live cell with 2 or 3 live neighbours survives, a dead cell with exactly 3 \
live neighbours comes alive, and all other cells die or stay dead (the 8 surrounding cells are neighbours).

Emit a metric named `alive`, the number of live cells, every step. Show the board as a heatmap named \
`board`, every step, with 1 for alive and 0 for dead. It will run for 100 steps (dt = 1)."""


def _cells(payload: dict) -> np.ndarray:
    return (np.asarray(payload["values"]) != 0).astype(np.int8)


def check(c: Check) -> None:
    alive = c.metric("alive")
    c.conserved(alive, abs_tol=0.0, label=f"{alive.label} (a glider always has 5 cells)")
    c.expect(alive.first == 5, f"the glider has 5 live cells, but {alive.label} starts at {alive.first:g}")
    board = c.spatial("board", "grid")
    shapes = {np.shape(payload["values"]) for _, payload in board}
    if not c.expect(shapes == {(SIZE, SIZE)}, f"the `board` should be 40 × 40, not {sorted(shapes)}"):
        return
    counts = [int(_cells(payload).sum()) for _, payload in board]
    c.expect(
        all(n == 5 for n in counts),
        f"the `board` should always show 5 live cells, but shows {min(counts)} to {max(counts)}",
    )
    # A glider moves one cell diagonally every 4 generations, here across the wrap-around edges: two boards 4k
    # steps apart are the same board moved k cells along both axes (in whichever direction the board is drawn).
    frames = dict(board)
    steps = sorted(frames)
    pairs = [(a, b) for a in steps for b in steps if b - a >= 80 and (b - a) % 4 == 0]
    if not c.expect(bool(pairs), "the `board` isn't shown at two steps 80 or more apart (a multiple of 4)"):
        return
    a, b = max(pairs, key=lambda p: p[1] - p[0])
    k = (b - a) // 4
    start, end = _cells(frames[a]), _cells(frames[b])
    moved = any(np.array_equal(end, np.roll(start, (sr * k, sc * k), axis=(0, 1))) for sr in (1, -1) for sc in (1, -1))
    c.expect(
        moved,
        f"the board at step {b} should be the board at step {a} moved {k} cells diagonally, wrapping around the edges",
    )


TASK = Task(
    id="game_of_life",
    title="Game of Life glider",
    difficulty="easy",
    prompt=PROMPT,
    steps=100,
    dt=1.0,
    metrics=("alive",),
    check=check,
    stochastic=False,
)
