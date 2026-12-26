from __future__ import annotations

import json

import pytest

import chaox as cx
from conftest import sim


def test_ok(minimal):
    result = cx.check(minimal)
    json.dumps(result, allow_nan=False)
    assert result["ok"] is True and result["problems"] == []
    assert [p["name"] for p in result["params"]] == ["n", "rate"]
    assert result["settings"] == {"steps": 20, "dt": 0.5} and result["seed"] == 0
    assert result["channels"]["order"] == ["mean", "xs"]
    assert result["setup_seconds"] >= 0 and result["step_seconds"] >= 0
    assert set(result["summary"]) == {"mean"}
    assert result["chaox"] == cx.__version__
    assert set(result) == {
        "ok",
        "chaox",
        "problems",
        "params",
        "settings",
        "seed",
        "channels",
        "setup_seconds",
        "step_seconds",
        "summary",
        "logs",
    }


def test_static_errors_skip_running():
    result = cx.check("import chaox as cx\nparams = cx.params(n=cx.integer(1, min=5))\n")
    assert result["ok"] is False and result["setup_seconds"] is None
    messages = [p["message"] for p in result["problems"]]
    assert any("below min" in m for m in messages) and any("define setup" in m for m in messages)
    assert all(p["phase"] == "load" for p in result["problems"])


def test_runtime_error_with_traceback_and_logs():
    src = sim("def setup(sim):\n    print('starting')\ndef step(sim, dt):\n    print('stepping')\n    sim.missing\n")
    result = cx.check(src)
    assert result["ok"] is False and result["step_seconds"] is None
    (problem,) = result["problems"]
    assert problem["phase"] == "step" and problem["line"] == 7 and problem["source_line"] == "sim.missing"
    assert "AttributeError: sim has no attribute 'missing'" in problem["message"]
    assert 'File "sim.py", line 7, in step' in problem["traceback"]
    assert [e["message"] for e in result["logs"]] == ["starting", "stepping"]
    assert result["channels"] == {"order": [], "items": {}}


def test_a_static_check_runs_none_of_the_code(tmp_path):
    ran = tmp_path / "ran"
    src = sim(
        f"open({str(ran)!r}, 'w').close()\nparams = cx.params(n=cx.integer(3, min=1))\ncx.settings(steps=5)\n"
        "cx.data('missing.csv')\ndef setup(sim): sim.missing\ndef step(sim, dt): pass\n"
    )
    result = cx.check(src, static=True)
    assert result["ok"] is True and result["problems"] == [] and not ran.exists()
    assert [p["name"] for p in result["params"]] == ["n"] and result["settings"]["steps"] == 5
    assert result["setup_seconds"] is None and result["summary"] is None and result["logs"] == []


@pytest.mark.parametrize(
    ("body", "message", "line"),
    [
        ("def setup(sim)\n    pass\ndef step(sim, dt): pass\n", "SyntaxError: expected ':'", 3),
        ("def setup(sim): pass\ndef step(sim, dt): pass\nreturn 1\n", "SyntaxError: 'return' outside function", 5),
        ("def setup(sim): pass\n", "define step(sim, dt) at the top level", None),
    ],
)
def test_a_static_check_finds_code_that_cannot_run(body, message, line):
    result = cx.check(sim(body), static=True)
    (problem,) = result["problems"]
    assert result["ok"] is False and problem["severity"] == "error"
    assert message in problem["message"] and problem["line"] == line


def test_warnings_dont_fail_the_check():
    src = sim("import requests\ndef setup(sim): pass\ndef step(sim, dt): pass\n")
    src = src.replace("import requests\n", "try:\n    import requests\nexcept ImportError:\n    pass\n")
    result = cx.check(src)
    assert result["ok"] is True
    messages = [p["message"] for p in result["problems"]]
    assert any("'requests' isn't available" in m for m in messages)
    assert any("emitted no channels" in m for m in messages)
    assert all(p["severity"] == "warning" for p in result["problems"])


def test_slow_step_warning():
    src = sim(
        "import time\ncx.settings(steps=10000)\ndef setup(sim): pass\ndef step(sim, dt):\n"
        "    time.sleep(0.01)\n    cx.metric('a', 1)\n"
    )
    result = cx.check(src)
    assert result["ok"] is True
    assert any("would take about" in p["message"] for p in result["problems"])


def test_params_and_seed():
    src = sim(
        "params = cx.params(n=cx.integer(3, max=5))\ndef setup(sim): sim.r = sim.rng.random()\n"
        "def step(sim, dt): cx.metric('r', sim.r)\ndef summary(sim): return {'n': sim.params.n, 'r': sim.r}\n"
    )
    assert cx.check(src, params={"n": 4})["summary"]["n"] == 4
    assert cx.check(src, seed=7)["summary"] == cx.check(src, seed=7)["summary"]
    assert cx.check(src, seed=7)["seed"] == 7
    bad = cx.check(src, params={"n": 9})
    assert bad["ok"] is False and bad["problems"][0]["phase"] == "params"


def test_logs_are_capped():
    src = sim("def setup(sim):\n    for i in range(80): print(i)\ndef step(sim, dt): cx.metric('a', 1)\n")
    assert len(cx.check(src)["logs"]) == 50
