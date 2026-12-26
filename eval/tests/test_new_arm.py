from pathlib import Path

import pytest

from chaox_eval.arms import ArmUnavailable
from chaox_eval.arms.new import (
    OUTPUT_NOTE,
    NewArm,
    chaox_command,
    format_error,
    format_problems,
    parse_json_output,
    unsupported_imports,
)
from chaox_eval.sandbox import Sandbox


def test_imports_chaox_doesnt_have_are_found() -> None:
    code = (
        "import math, json\nimport numpy as np\nimport chaox as cx\nfrom scipy.integrate import solve_ivp\n"
        "import matplotlib.pyplot as plt\nfrom . import helpers\nfrom anthropic import Anthropic\n"
        "def setup(sim):\n    import httpx2\n"
    )
    assert unsupported_imports(code) == [("matplotlib", 5), ("anthropic", 7), ("httpx2", 9)]
    assert unsupported_imports("def setup(sim)\n    import requests") == []  # chaox check reports the syntax


def test_check_problems_read_like_the_cli() -> None:
    problems = [
        {"severity": "warning", "message": "no channels emitted", "line": None, "phase": "step"},
        {
            "severity": "error",
            "message": "ZeroDivisionError: division by zero",
            "line": 7,
            "phase": "step",
            "source_line": "y = 1 / 0",
            "traceback": 'Traceback (most recent call last):\n  File "sim.py", line 7\n',
        },
        {"severity": "error", "message": "params: n must be a literal", "line": 3, "source_line": "n=N"},
    ]
    text = format_problems(problems)
    assert text.splitlines()[0] == "error (step): Traceback (most recent call last):"
    assert "error: line 3: params: n must be a literal\n    n=N" in text
    assert text.endswith("warning: no channels emitted")
    assert format_problems([]) == "chaox check reported a problem without a message"


def test_run_errors() -> None:
    error = {
        "phase": "step",
        "message": "ValueError: x",
        "line": 9,
        "step": 41,
        "source_line": "raise ValueError('x')",
        "traceback": "Traceback ...\nValueError: x\n",
    }
    assert format_error(error) == "Error in step() after 41 completed steps:\nTraceback ...\nValueError: x"
    bare = {"phase": "setup", "message": "KeyError: 'n'", "line": 4, "step": None, "source_line": "p['n']"}
    assert format_error(bare) == "Error in setup:\nline 4: KeyError: 'n'\n    p['n']"


def test_json_output_on_one_line_or_several() -> None:
    assert parse_json_output('{"ok": true}') == {"ok": True}
    assert parse_json_output('{\n  "ok": false,\n  "problems": []\n}\n') == {"ok": False, "problems": []}
    assert parse_json_output('loading...\n{"ok": true}') == {"ok": True}
    assert parse_json_output("") is None
    assert parse_json_output("Traceback (most recent call last): boom") is None


def test_chaox_command(monkeypatch) -> None:
    monkeypatch.setenv("CHAOX_EVAL_CHAOX", "/opt/chaox/bin/chaox --flag")
    assert chaox_command() == ["/opt/chaox/bin/chaox", "--flag"]
    monkeypatch.delenv("CHAOX_EVAL_CHAOX")
    assert Path(chaox_command()[0]).name == "chaox"


def test_guide_file_and_prompt(tmp_path: Path) -> None:
    guide = tmp_path / "guide.md"
    guide.write_text("# My guide\n\nUse cx.metric.\n")
    arm = NewArm(Sandbox(isolation="none"), 60, guide_path=guide)
    arm.prepare()
    assert arm.system_prompt() == "# My guide\n\nUse cx.metric." + OUTPUT_NOTE
    assert arm.describe()["guide"] == str(guide)
    guide.write_text("   \n")
    with pytest.raises(ArmUnavailable, match="empty"):
        arm.prepare()


def test_a_missing_chaox_is_reported(monkeypatch) -> None:
    monkeypatch.setenv("CHAOX_EVAL_CHAOX", "/nonexistent/chaox")
    with pytest.raises(ArmUnavailable, match="can't run /nonexistent/chaox"):
        NewArm(Sandbox(isolation="none"), 60).prepare()


def test_guarded_imports_are_optional() -> None:
    guarded = "try:\n    import matplotlib\nexcept ImportError:\n    matplotlib = None\n"
    assert unsupported_imports(guarded) == []
    broad = "try:\n    from requests import get\nexcept (ValueError, Exception):\n    get = None\n"
    assert unsupported_imports(broad) == []
    wrong_guard = "try:\n    import requests\nexcept ValueError:\n    pass\n"
    assert unsupported_imports(wrong_guard) == [("requests", 2)]
    no_guard = "try:\n    import requests\nfinally:\n    pass\n"
    assert unsupported_imports(no_guard) == [("requests", 2)]
    in_handler = "try:\n    import numpy\nexcept ImportError:\n    import requests\n"
    assert unsupported_imports(in_handler) == [("requests", 4)]
