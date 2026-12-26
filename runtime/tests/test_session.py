from __future__ import annotations

import random
import sys

import numpy as np
import pytest

import chaox as cx
from conftest import sim


def run_steps(session: cx.Session, n: int) -> list[cx.Frame]:
    return [session.setup()] + [session.step() for _ in range(n)]


def test_lifecycle_and_reserved_attributes():
    src = sim(
        """
        params = cx.params(n=3)
        cx.settings(steps=4, dt=0.25)
        seen = []

        def setup(sim):
            seen.append(("setup", sim.t, sim.step, sim.steps, sim.dt, sim.seed, sim.params.n, params.n))

        def step(sim, dt):
            seen.append(("step", sim.t, sim.step, dt))

        def done(sim):
            seen.append(("done", sim.t, sim.step))
            return sim.step >= 2
        """
    )
    s = cx.Session(src, params={"n": 7}, seed=42)
    assert s.info() == {
        "params": [{"name": "n", "kind": "integer", "default": 3}],
        "settings": {"steps": 4, "dt": 0.25},
        "seed": 42,
        "channels": {"order": [], "items": {}},
    }
    frames = run_steps(s, 2)
    assert [(f.step, f.t) for f in frames] == [(0, 0.0), (1, 0.25), (2, 0.5)]
    assert s.namespace["seen"] == [
        ("setup", 0.0, 0, 4, 0.25, 42, 7, 7),
        ("step", 0.0, 0, 0.25),
        ("done", 0.25, 1),
        ("step", 0.25, 1, 0.25),
        ("done", 0.5, 2),
    ]
    assert s.done and s.steps_completed == 2 and s.t == 0.5


def test_session_overrides_and_open_ended_steps(minimal):
    s = cx.Session(minimal, seed=1, steps=7, dt=2.0)
    assert s.info()["settings"] == {"steps": 7, "dt": 2.0}
    s.steps = None
    assert s.sim.steps is None and s.info()["settings"]["steps"] is None
    s.setup()
    frame = s.step(dt=0.5)
    assert frame.t == 0.5 and s.sim.dt == 0.5
    with pytest.raises(ValueError, match="dt"):
        s.step(dt=0)


def test_reserved_attributes_are_read_only():
    s = cx.Session(sim("def setup(sim): pass\ndef step(sim, dt): pass\n"), seed=1)
    for name in ("params", "rng", "seed", "t", "dt", "step", "steps"):
        with pytest.raises(AttributeError, match=f"sim.{name} is set by Chaox"):
            setattr(s.sim, name, 1)
    with pytest.raises(AttributeError, match="set it first"):
        _ = s.sim.pos
    s.sim.pos = 1
    assert "pos" in repr(s.sim)


def test_time_advances_tidily():
    s = cx.Session(sim("def setup(sim): pass\ndef step(sim, dt): pass\n"), seed=1, dt=0.1)
    frames = run_steps(s, 3)
    assert [f.t for f in frames] == [0.0, 0.1, 0.2, 0.3]


def test_step_without_dt_argument():
    s = cx.Session(sim("def setup(sim): sim.seen = []\ndef step(sim): sim.seen.append(sim.dt)\n"), dt=0.5, seed=1)
    run_steps(s, 2)
    assert s.sim.seen == [0.5, 0.5]


def test_order_of_calls_is_enforced(minimal):
    s = cx.Session(minimal, seed=1)
    with pytest.raises(RuntimeError, match="setup"):
        s.step()
    s.setup()
    with pytest.raises(RuntimeError, match="already"):
        s.setup()


def test_determinism_and_global_generators():
    src = sim(
        """
        import random
        def setup(sim):
            sim.values = []
        def step(sim, dt):
            sim.values.append((sim.rng.random(), random.random(), np.random.random()))
            cx.metric("r", sim.values[-1][0])
        """
    )

    def values(seed):
        s = cx.Session(src, seed=seed)
        run_steps(s, 5)
        return s.sim.values

    assert values(3) == values(3)
    assert values(3) != values(4)
    first = values(3)[0]
    assert first[0] == np.random.Generator(np.random.PCG64(3)).random()
    assert first[1] == random.Random(3).random()


def test_random_seed_is_recorded_when_not_given(minimal):
    s = cx.Session(minimal)
    assert 0 <= s.seed < 2**32 and s.sim.seed == s.seed
    with pytest.raises(ValueError, match="seed"):
        cx.Session(minimal, seed=-1)
    with pytest.raises(ValueError, match="seed"):
        cx.Session(minimal, seed=2**32)


def test_print_and_warnings_become_logs():
    src = sim(
        """
        import sys, warnings
        print("loading")

        def setup(sim):
            print("a", 1)
            print("partial", end="")

        def step(sim, dt):
            print("two\\nlines")
            print("oops", file=sys.stderr)
            warnings.warn("careful")
            cx.log("debugging", level="debug")
        """
    )
    s = cx.Session(src, seed=1)
    setup, first = run_steps(s, 1)
    assert [(e["level"], e["message"]) for e in setup.logs] == [
        ("info", "loading"),
        ("info", "a 1"),
        ("info", "partial"),
    ]
    assert [(e["step"], e["t"], e["level"], e["message"]) for e in first.logs] == [
        (1, 1.0, "info", "two"),
        (1, 1.0, "info", "lines"),
        (1, 1.0, "warn", "oops"),
        (1, 1.0, "warn", "UserWarning: careful (line 13)"),
        (1, 1.0, "debug", "debugging"),
    ]
    assert sys.stdout is sys.__stdout__ or not isinstance(sys.stdout, type(s._stdout))


def test_log_limits():
    src = sim(
        """
        def setup(sim): pass
        def step(sim, dt):
            for i in range(5):
                cx.log("x" * 50)
        """
    )
    s = cx.Session(src, seed=1, limits={"max_log_entries": 7, "max_log_chars": 10})
    frames = run_steps(s, 3)
    entries = [e for f in frames for e in f.logs]
    assert len(entries) == 8 and s.logs_truncated
    assert entries[0]["message"] == "x" * 9 + "…"
    assert entries[-1]["level"] == "warn" and "log limit" in entries[-1]["message"]


def test_an_error_quotes_the_line_python_counts():
    # str.splitlines() also splits at U+2028 and form feeds; Python's own line numbers don't.
    for newline in ("\n", "\r\n"):
        src = ["import chaox as cx", "# a\u2028b\x0c c", "def setup(sim): pass", "def step(sim, dt):", "    1 / 0", ""]
        result = cx.run(newline.join(src), seed=1, steps=1)
        assert result.error.line == 5 and result.error.source_line == "1 / 0"
        assert "1 / 0" in result.error.traceback


def test_summary_default_and_custom():
    base = """
        def setup(sim): sim.n = 0
        def step(sim, dt):
            sim.n += 1
            cx.metric("n", sim.n)
            cx.metric("nan", float("nan"))
        """
    s = cx.Session(sim(base), seed=1)
    run_steps(s, 3)
    assert s.summary() == {"n": 3.0, "nan": None}

    s = cx.Session(sim(base + "def summary(sim): return {'n': np.int64(sim.n), 'arr': np.arange(3)}\n"), seed=1)
    run_steps(s, 2)
    assert s.summary() == {"n": 2, "arr": [0, 1, 2]}


def test_a_summary_too_large_to_keep_is_left_out_with_a_warning():
    src = """
        def setup(sim): pass
        def step(sim, dt): pass
        def summary(sim): return {{'text': 'é' * {n}}}
        """
    # Counted as the server stores it: JSON text with é written as \\u00e9.
    for n, kept in ((10_000, True), (11_000, False)):
        s = cx.Session(sim(src.format(n=n)), seed=1)
        run_steps(s, 1)
        assert bool(s.summary()) is kept
        logs = s.drain_logs()
        assert [e["level"] for e in logs] == ([] if kept else ["warn"])
        assert kept or "too large to keep (66,011 characters of JSON; the most is 65,536)" in logs[0]["message"]
    result = cx.run(sim(src.format(n=11_000)), seed=1, steps=1)
    assert result.status == "completed" and result.summary == {} and result.logs[-1]["level"] == "warn"


@pytest.mark.parametrize(
    "body, phase, line, message",
    [
        (
            "def setup(sim):\n    x = 1 / 0\ndef step(sim, dt): pass\n",
            "setup",
            4,
            "ZeroDivisionError: division by zero",
        ),
        ("def setup(sim): pass\ndef step(sim, dt):\n    raise ValueError('bad')\n", "step", 5, "ValueError: bad"),
        (
            "def setup(sim): pass\ndef step(sim, dt): pass\ndef done(sim):\n    return [][1]\n",
            "done",
            6,
            "IndexError: list index out of range",
        ),
        (
            "x = undefined\ndef setup(sim): pass\ndef step(sim, dt): pass\n",
            "load",
            3,
            "NameError: name 'undefined' is not defined",
        ),
        (
            "def setup(sim): pass\ndef step(sim, dt): pass\ndef summary(sim):\n    return 3\n",
            "summary",
            5,
            "summary() must return a dict",
        ),
        (
            "def setup(sim): pass\ndef step(sim, dt): pass\ndef summary(sim):\n    return {'f': open}\n",
            "summary",
            5,
            "isn't JSON",
        ),
        ("import sys\ndef setup(sim): sys.exit(3)\ndef step(sim, dt): pass\n", "setup", 4, "SystemExit: 3"),
        ("def setup(sim): pass\ndef step(sim, dt):\n    cx.points('p', np.zeros((10, 2)))\n", "limit", 5, "LimitError"),
    ],
)
def test_errors_point_at_the_user_line(body, phase, line, message):
    src = sim(body)
    with pytest.raises(cx.SimulationError) as caught:
        s = cx.Session(src, seed=1, limits={"max_points": 5})
        run_steps(s, 2)
        s.summary()
    error = caught.value
    assert error.phase == phase
    assert error.line == line
    assert message in error.message
    assert error.source_line == src.splitlines()[line - 1].strip()
    data = error.to_json()
    assert set(data) == {"phase", "message", "line", "step", "source_line", "traceback"}
    assert data["step"] == (0 if phase in ("step", "limit") else 1 if phase == "done" else None)
    if data["traceback"] and phase not in ("summary",):
        assert "chaox/" not in data["traceback"] and 'File "sim.py"' in data["traceback"]


def test_failed_session_keeps_failing_and_keeps_partial_logs():
    src = sim("def setup(sim): pass\ndef step(sim, dt):\n    print('before')\n    1 / 0\n")
    s = cx.Session(src, seed=1)
    s.setup()
    with pytest.raises(cx.SimulationError) as caught:
        s.step()
    assert [e["message"] for e in caught.value.logs] == ["before"]
    assert s.failed is caught.value
    with pytest.raises(cx.SimulationError):
        s.step()


def test_load_errors():
    cases = {
        "def setup(sim): pass\n": "define step(sim, dt) at the top level",
        "def setup(sim): pass\ndef step(sim, dt, extra): pass\n": "step() must take 2 arguments",
        "def setup(): pass\ndef step(sim, dt): pass\n": "setup() must take 1 argument",
        "setup = 3\ndef step(sim, dt): pass\n": "define setup(sim)",
        "import chaox as cx\nparams = cx.params(n=1)\nparams2 = cx.params(n=1)\n": "more than once",
        "import chaox as cx\nf = cx.params\np = f(n=1)\ndef setup(sim): pass\ndef step(sim, dt): pass\n": (
            "once, at the top level"
        ),
        "import chaox as cx\ndef setup(sim):\n    cx.params(n=1)\ndef step(sim, dt): pass\n": "top level",
        "import chaox as cx\nf = cx.settings\nf(steps=3)\ndef setup(sim): pass\ndef step(sim, dt): pass\n": "settings",
    }
    for src, message in cases.items():
        s = None
        with pytest.raises(cx.SimulationError) as caught:
            s = cx.Session(src, seed=1)
            s.setup()
        assert message in caught.value.message, (src, caught.value.message)
        assert s is None or caught.value.phase == "setup"


def test_a_package_chaox_lacks_names_the_ones_it_has():
    with pytest.raises(cx.SimulationError) as caught:
        cx.Session("import simpyy.events\ndef setup(sim): pass\ndef step(sim, dt): pass\n")
    assert caught.value.message == (
        "ModuleNotFoundError: No module named 'simpyy'. Did you mean 'simpy'? "
        "Simulations can use mesa, networkx, numpy, pandas, scipy, simpy and Python's standard library."
    )
    # A mistake inside a package Chaox has keeps Python's own words.
    with pytest.raises(cx.SimulationError) as caught:
        cx.Session("import numpy.nothing\ndef setup(sim): pass\ndef step(sim, dt): pass\n")
    assert caught.value.message == "ModuleNotFoundError: No module named 'numpy.nothing'"


def test_a_supported_package_missing_on_this_machine_says_how_to_install_it(monkeypatch):
    monkeypatch.setitem(sys.modules, "networkx", None)
    with pytest.raises(cx.SimulationError) as caught:
        cx.Session("import networkx as nx\ndef setup(sim): pass\ndef step(sim, dt): pass\n")
    assert "Install it with pip install 'chaox[packages]'." in caught.value.message


def test_param_errors():
    with pytest.raises(cx.SimulationError) as caught:
        cx.Session(
            sim("params = cx.params(n=cx.integer(3, min=1))\ndef setup(sim): pass\ndef step(sim, dt): pass\n"),
            params={"n": 0},
        )
    assert caught.value.phase == "params" and "at least 1" in caught.value.message


def test_top_level_params_reads_run_values():
    src = sim(
        """
        params = cx.params(n=cx.integer(3))
        SIZE = params.n * 2

        def setup(sim):
            sim.size = SIZE
        def step(sim, dt): pass
        """
    )
    s = cx.Session(src, params={"n": 5}, seed=1)
    s.setup()
    assert s.sim.size == 10


def test_module_name_and_future_flags():
    src = "import chaox as cx\nNAME = __name__\nANN = {}\ndef setup(sim: 'int'): pass\ndef step(sim, dt): pass\n"
    s = cx.Session(src, seed=1)
    assert s.namespace["NAME"] == "__sim__"
    # The runtime's own `from __future__ import annotations` doesn't leak into the simulation.
    assert s.namespace["setup"].__annotations__ == {"sim": "int"}


def test_dataclasses_in_the_simulation():
    src = sim(
        """
        from dataclasses import dataclass, field

        @dataclass
        class Agent:
            x: float
            tags: list[str] = field(default_factory=list)

        def setup(sim):
            sim.agents = [Agent(1.0)]
        def step(sim, dt):
            cx.metric("x", sim.agents[0].x)
        """,
        header="from __future__ import annotations\nimport chaox as cx\n",
    )
    s = cx.Session(src, seed=1)
    run_steps(s, 1)
    assert s.sim.agents[0].x == 1.0


def test_params_object_reads_the_run_values_in_every_function():
    src = sim(
        """
        params = cx.params(n=cx.integer(3))

        def setup(sim):
            sim.seen = [params.n]
        def step(sim, dt):
            sim.seen.append(params.n)
        def done(sim):
            return params.n == 99
        def summary(sim):
            print("summarising")
            return {"n": params.n, "seen": sim.seen}
        """
    )
    s = cx.Session(src, params={"n": 5}, seed=1)
    run_steps(s, 1)
    assert s.summary() == {"n": 5, "seen": [5, 5]}
    assert [e["message"] for e in s.drain_logs()] == ["summarising"]
    assert s.drain_logs() == []
    assert cx.run(src, params={"n": 6}, seed=1, steps=2).logs[-1]["message"] == "summarising"


def test_done_must_return_a_truth_value():
    src = sim("def setup(sim): pass\ndef step(sim, dt): pass\ndef done(sim):\n    return np.array([True, False])\n")
    s = cx.Session(src, seed=1)
    s.setup()
    with pytest.raises(cx.SimulationError) as caught:
        s.step()
    assert caught.value.phase == "done" and caught.value.line == 5 and caught.value.step == 1
    assert "done() must return True or False, got ndarray" in caught.value.message


def test_summary_failure_keeps_its_logs():
    src = sim(
        "def setup(sim): pass\ndef step(sim, dt): pass\ndef summary(sim):\n    print('about to fail')\n    1 / 0\n"
    )
    result = cx.run(src, seed=1, steps=2)
    assert result.status == "failed" and result.error.phase == "summary"
    assert result.logs[-1]["message"] == "about to fail"


def test_captured_output_behaves_like_a_text_stream():
    src = sim(
        """
        import io, sys

        def setup(sim):
            try:
                sys.stdout.fileno()
            except io.UnsupportedOperation:
                print("no file descriptor")
            sys.stdout.writelines(["a\\n", "b\\n"])
            sys.stdout.flush()
            print(sys.stdout.isatty(), sys.stdout.writable())
        def step(sim, dt): pass
        """
    )
    s = cx.Session(src, seed=1)
    assert [e["message"] for e in s.setup().logs] == ["no file descriptor", "a", "b", "False True"]


def test_star_import():
    src = "from chaox import *\nparams = params(n=integer(4))\nsettings(steps=3)\n"
    src += "def setup(sim): pass\ndef step(sim, dt): metric('n', sim.params.n)\n"
    assert cx.inspect_source(src).params["n"].default == 4
    assert cx.run(src, seed=1).summary == {"n": 4.0}


def test_a_simulation_cannot_change_the_next_one():
    meddler = sim(
        """
        import warnings
        np.seterr(all="raise")
        warnings.simplefilter("error")
        cx.metric = lambda *args, **kwargs: None
        cx.points = None

        def setup(sim): pass
        def step(sim, dt): pass
        """
    )
    cx.Session(meddler, seed=1)
    probe = sim(
        """
        import warnings
        def setup(sim):
            sim.divide = np.geterr()["divide"]
            sim.errors_on_warnings = any(f[0] == "error" and f[2] is Warning for f in warnings.filters)
            cx.metric("m", 1)
        def step(sim, dt): pass
        """
    )
    s = cx.Session(probe, seed=1)
    frame = s.setup()
    assert s.sim.divide == "warn" and not s.sim.errors_on_warnings
    assert frame.metrics == [("m", 1.0)] and cx.points is not None


def test_run_and_check_leave_the_host_as_it_was():
    import random
    import sys
    import warnings

    module_before = sys.modules.get("__sim__")
    random.seed(123)
    expected = random.Random(123).random()
    np.random.seed(5)
    expected_np = np.random.RandomState(5).random_sample()
    filters = list(warnings.filters)
    errors = np.geterr()
    meddler = sim(
        "import warnings\nnp.seterr(all='raise')\nwarnings.simplefilter('error')\n"
        "def setup(sim): pass\ndef step(sim, dt): pass\n"
    )
    cx.run(meddler, seed=1, steps=3)
    cx.check(meddler)
    assert random.random() == expected and np.random.random_sample() == expected_np
    assert warnings.filters == filters and np.geterr() == errors
    assert sys.modules.get("__sim__") is module_before


def test_syntax_errors_from_code_the_simulation_parses():
    src = sim("import ast\ndef setup(sim):\n    ast.literal_eval('1 +')\ndef step(sim, dt): pass\n")
    with pytest.raises(cx.SimulationError) as caught:
        cx.Session(src, seed=1).setup()
    assert caught.value.phase == "setup" and caught.value.line == 5  # where the user called it, not line 1
    assert caught.value.message.startswith("SyntaxError: ")
    with pytest.raises(cx.SimulationError) as caught:
        cx.Session("def setup(sim):\npass\n", seed=1)
    assert caught.value.message.startswith("IndentationError: ") and caught.value.line == 2


def test_summary_before_setup_and_limits_in_setup():
    s = cx.Session(sim("def setup(sim): pass\ndef step(sim, dt): pass\n"), seed=1)
    with pytest.raises(RuntimeError, match="setup"):
        s.summary()
    src = sim("def setup(sim):\n    cx.points('p', np.zeros((10, 2)))\ndef step(sim, dt): pass\n")
    with pytest.raises(cx.SimulationError) as caught:
        cx.Session(src, seed=1, limits={"max_points": 5}).setup()
    assert caught.value.phase == "limit" and caught.value.step is None


def test_numpy_parameter_values():
    src = sim("params = cx.params(n=cx.integer(3), x=1.5, flag=True)\ndef setup(sim): pass\ndef step(sim, dt): pass\n")
    s = cx.Session(src, seed=1, params={"n": np.int64(7), "x": np.float32(2.5), "flag": np.bool_(False)})
    assert dict(s.params) == {"n": 7, "x": 2.5, "flag": False}
    assert type(s.params.n) is int and type(s.params.x) is float and type(s.params.flag) is bool


def test_a_hosts_own_patches_of_chaox_stay(monkeypatch):
    import chaox

    calls = []
    real_metric = chaox.metric
    monkeypatch.setattr(chaox, "metric", lambda *args, **kwargs: calls.append(args) or real_metric(*args, **kwargs))
    spy = chaox.metric
    meddler = sim("cx.metric = None\ndef setup(sim): pass\ndef step(sim, dt): pass\n")
    cx.Session(meddler, seed=1)
    assert chaox.metric is spy  # the simulation's change stayed in its own copy of the module
    s = cx.Session(sim("def setup(sim):\n    cx.metric('m', 1)\ndef step(sim, dt): pass\n"), seed=1)
    assert s.setup().metrics == [("m", 1.0)] and calls == [("m", 1)]  # the host's spy is still in place


def test_importing_chaox_inside_functions_also_gets_the_copy():
    import chaox

    real = {name: getattr(chaox, name) for name in ("metric", "points", "log", "value")}
    meddler = sim(
        """
        def setup(sim):
            import chaox
            chaox.metric = lambda *args, **kwargs: None
        def step(sim, dt):
            import chaox as again
            again.points = None
        def done(sim):
            from chaox import value
            import chaox
            chaox.value = None
            return False
        def summary(sim):
            import chaox
            chaox.log = None
            return {}
        """,
        header="",
    )
    assert cx.run(meddler, seed=1, steps=2).status == "completed"
    assert {name: getattr(chaox, name) for name in real} == real
    probe = sim("def setup(sim):\n    import chaox\n    chaox.metric('m', 1)\ndef step(sim, dt): pass\n")
    assert cx.run(probe, seed=1, steps=1).metrics == [(0, 0.0, "m", 1.0)]
