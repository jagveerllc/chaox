"""Nothing a simulation emits may turn a run into an internal error: NaN, infinity, invalid Unicode, huge numbers."""

from __future__ import annotations

import json

import numpy as np
import pytest

import chaox as cx
from chaox.cli import main
from conftest import sim

# "\\udc80" in these sources is an escape the simulation turns into a lone surrogate (invalid Unicode) at run time.
SURROGATES = sim(
    """
    cx.settings(steps=3)

    class Weird(Exception):
        pass

    def setup(sim):
        print("bad bytes: \\udc80")
        cx.log("also \\udc81 here", level="warn")

    def step(sim, dt):
        cx.points("p", [[0, 0], [1, 1]], label=["ok", "\\udc82"], color=["red", "\\udc83"])
        cx.points("one", [0, 0], label="\\udc84", color="\\udc85")
        cx.value("v", {"key \\udc86": "value \\udc87", "nan": float("nan"), "big": 10**30, "huge": 10**400})
        cx.metric("m", 1.0)

    def summary(sim):
        return {"text": "\\udc88", "nan": float("nan"), "huge": 10**5000}
    """
)


def test_invalid_unicode_and_odd_numbers_are_recorded(tmp_path):
    result = cx.run(SURROGATES, seed=1, filename="weird\udc89.py")
    assert result.status == "completed", result.error and result.error.describe()
    assert [e["message"] for e in result.logs] == ["bad bytes: \\udc80", "also \\udc81 here"]
    frame = result.frames[-1]
    assert frame.channels["p"]["label"] == ["ok", "\\udc82"] and frame.channels["p"]["color"] == ["red", "\\udc83"]
    assert frame.channels["one"]["label"] == "\\udc84" and frame.channels["one"]["color"] == "\\udc85"
    assert frame.channels["v"]["value"] == {"key \\udc86": "value \\udc87", "nan": None, "big": 1e30, "huge": None}
    assert result.summary == {"text": "\\udc88", "nan": None, "huge": None}
    manifest = result.write(tmp_path)
    assert manifest["filename"] == "weird\\udc89.py"
    rec = cx.read_run(tmp_path)
    assert rec.run["summary"] == result.summary and rec.logs == result.logs
    assert list(rec.frames())[-1].channels["v"]["value"]["key \\udc86"] == "value \\udc87"


def test_write_cleans_whatever_a_result_holds(tmp_path):
    result = cx.run(sim("def setup(sim): pass\ndef step(sim, dt): cx.metric('a', 1)\n"), seed=1, steps=2)
    result.summary = {"nan": float("nan"), "inf": -float("inf"), "obj": object(), "np": np.float32(1.5)}
    result.params = {"bad\udc80": "\udc81"}
    manifest = result.write(tmp_path)
    assert manifest["summary"]["nan"] is None and manifest["summary"]["inf"] is None
    assert manifest["summary"]["np"] == 1.5 and manifest["summary"]["obj"].startswith("<object")
    assert manifest["params"] == {"bad\\udc80": "\\udc81"}
    json.loads((tmp_path / "run.json").read_text(encoding="utf-8"))


@pytest.mark.parametrize(
    "call, message",
    [
        ("cx.points('p', [[0, 0]], size=4 + np.array([]).mean())", "size must be a finite number, got nan"),
        ("cx.points('p', [[0, 0]], color=float('inf'))", "color must be a finite number, got inf"),
        ("cx.points('p', [[0, 0]], color=[1.0], vmin=float('nan'))", "vmin must be a finite number"),
        ("cx.network('n', edges=[[0, 1]], vmax=float('inf'), color=[1, 2])", "vmax must be a finite number"),
        ("cx.grid('g', [[1]], vmin=-float('inf'))", "vmin must be a finite number"),
        ("cx.metric('bad \\udc80', 1)", "name must be valid Unicode text"),
        ("cx.points('\\udc80', [[0, 0]])", "name must be valid Unicode text"),
        ("cx.metric('m', 1, group='g\\udc80')", "group must be valid Unicode text"),
        ("cx.metric('m', 1, unit='\\udc80')", "unit must be valid Unicode text"),
    ],
)
def test_unshowable_values_fail_the_step_not_the_runtime(call, message, tmp_path):
    result = cx.run(sim(f"def setup(sim): pass\ndef step(sim, dt):\n    {call}\n"), seed=1, steps=3)
    assert result.status == "failed" and result.error.phase == "step" and result.error.line == 5
    assert message in result.error.message
    result.write(tmp_path)  # and the failed run's recording writes fine


def test_time_overflow_fails_the_step():
    session = cx.Session(sim("def setup(sim): pass\ndef step(sim, dt): pass\n"), seed=1, dt=1e308)
    session.setup()
    session.step()
    with pytest.raises(cx.SimulationError, match="too large to represent") as caught:
        session.step()
    assert caught.value.phase == "step" and caught.value.step == 1


def test_error_messages_with_invalid_unicode(tmp_path):
    result = cx.run(sim("def setup(sim):\n    raise ValueError('bad \\udc80')\ndef step(sim, dt): pass\n"), seed=1)
    assert result.error.message == "ValueError: bad \\udc80" and "\\udc80" in result.error.traceback
    assert result.write(tmp_path)["error"]["message"] == "ValueError: bad \\udc80"


def test_cli_completes_on_odd_output(tmp_path, capsys):
    path = tmp_path / "weird.py"
    path.write_text(SURROGATES)
    assert main(["run", str(path), "--seed", "1", "--out", str(tmp_path / "a")]) == 0
    assert main(["run", str(path), "--json", "--out", str(tmp_path / "b")]) == 0
    capsys.readouterr()
    assert main(["run", str(path), "--dt", "1e308", "--out", str(tmp_path / "c")]) == 1
    assert "too large to represent" in capsys.readouterr().err
    assert cx.read_run(tmp_path / "c").run["steps_completed"] == 1


def test_a_metric_too_large_for_a_float():
    result = cx.run(sim("def setup(sim): pass\ndef step(sim, dt):\n    cx.metric('m', 10**400)\n"), seed=1, steps=2)
    assert result.status == "failed" and result.error.phase == "step"
    assert result.error.message == "ChannelError: cx.metric('m') value is too large a number"
