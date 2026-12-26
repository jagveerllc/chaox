"""The guide's code runs, and it covers the whole API."""

from __future__ import annotations

import ast
import re

import numpy as np

import chaox as cx
from conftest import sim

GUIDE = cx.guide()
BLOCKS = re.findall(r"```python\n(.*?)```", GUIDE, re.S)


def test_the_first_example_checks_and_runs():
    first = BLOCKS[0]
    result = cx.check(first)
    assert result["ok"] and result["problems"] == [], result["problems"]
    run = cx.run(first, seed=1, steps=50)
    assert run.status == "completed" and set(run.summary) == {"mean_x"}


def test_every_python_block_parses():
    for block in BLOCKS:
        ast.parse(block)


def test_the_cellular_automaton_snippet_runs():
    life = re.search(r"(alive = sim\.cells == 1\n.*?palette=\"gray\"\))", GUIDE, re.S).group(1)
    body = "def setup(sim):\n    sim.cells = sim.rng.random((20, 20)) < 0.3\n\ndef step(sim, dt):\n"
    body += "".join(f"    {line}\n" for line in life.splitlines())
    result = cx.run(sim(body), seed=1, steps=5)
    assert result.status == "completed", result.error and result.error.describe()


def test_the_data_files_snippet_runs(tmp_path):
    block = next(b for b in BLOCKS if 'cx.data("cities.csv")' in b)
    data = tmp_path / "data"
    data.mkdir()
    (data / "cities.csv").write_text("name,population\nA,100\nB,250\n")
    np.save(data / "distances.npy", np.ones((2, 2)))
    (data / "regions.geojson").write_text('{"type": "FeatureCollection", "features": []}')
    code = "import json\n\nimport numpy as np\nimport pandas as pd\n\nimport chaox as cx\n\n" + block
    code += "\n\ndef step(sim, dt):\n    cx.metric('people', sim.population.sum())\n"
    result = cx.run(code, steps=2, data_dir=data)
    assert result.status == "completed", result.error and result.error.describe()
    assert result.summary == {"people": 350.0}
    assert cx.check(code)["problems"][0]["data_file"] == "cities.csv"


def test_it_covers_the_api():
    for name in (
        "cx.params",
        "cx.settings",
        "cx.integer",
        "cx.number",
        "cx.boolean",
        "cx.choice",
        "cx.metric",
        "cx.points",
        "cx.network",
        "cx.grid",
        "cx.value",
        "cx.log",
        "sim.rng",
        "sim.seed",
        "sim.t",
        "sim.dt",
        "sim.step",
        "sim.steps",
        "sim.params",
        "def done",
        "def summary",
        "chaox check",
        "cx.data(",
        "cx.data_files()",
        "--data DIR",
    ):
        assert name in GUIDE, name
    for palette in cx.PALETTES:
        assert palette in GUIDE
    for package in cx.SUPPORTED_PACKAGES - {"chaox"}:
        assert package in GUIDE.lower()


def test_it_stays_short():
    # Assistants read all of it before they write a simulation: about 6,000 tokens.
    assert len(GUIDE) < 24_000


def test_it_states_the_limits_and_determinism_rules():
    text = " ".join(GUIDE.split())
    assert "None in an open-ended live run" in text
    assert "200,000 characters" in text and "finite numbers" in text
    assert "sorted(s)" in text and "between hosts" in text
    assert "(draft)" not in text
