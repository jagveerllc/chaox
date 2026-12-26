from __future__ import annotations

import pytest

import chaox as cx
from conftest import sim


def messages(info):
    return [(p.severity, p.message, p.line) for p in info.problems]


def test_reads_params_settings_functions_and_imports(minimal):
    info = cx.inspect_source(minimal)
    assert info.ok
    assert list(info.params) == ["n", "rate"]
    assert info.params["n"] == cx.integer(10, min=1, max=100)
    assert info.settings == {"steps": 20, "dt": 0.5}
    assert {"setup", "step"} <= info.functions
    assert {"numpy", "chaox"} <= info.imports


def test_aliases_and_from_imports():
    src = sim(
        """
        from chaox import params as declare, integer
        import chaox as c

        p = declare(n=integer(3), x=c.number(1.0))
        c.settings(steps=5)

        def setup(sim): pass
        def step(sim, dt): pass
        """,
        header="",
    )
    info = cx.inspect_source(src)
    assert info.ok, messages(info)
    assert info.params["n"].default == 3 and info.params["x"].kind == "number"
    assert info.settings == {"steps": 5}


def test_non_literal_params_are_errors():
    src = sim(
        """
        N = 10
        params = cx.params(n=cx.integer(N))

        def setup(sim): pass
        def step(sim, dt): pass
        """
    )
    info = cx.inspect_source(src)
    assert not info.ok
    assert info.problems[0].line == 4 and "literal" in info.problems[0].message


def test_problems():
    src = sim(
        """
        import requests
        params = cx.params(10)
        params2 = cx.params(n=1)
        cx.settings(steps=0)

        async def setup(sim): pass
        """
    )
    found = messages(cx.inspect_source(src))
    assert ("warning", found[0][1], None) == found[0] and "'requests' isn't available" in found[0][1]
    assert any(s == "error" and "keyword arguments only" in m and line == 4 for s, m, line in found)
    assert any(s == "error" and "more than once" in m and line == 5 for s, m, line in found)
    assert any(s == "error" and "steps" in m and line == 6 for s, m, line in found)
    assert any(s == "error" and "must not be async" in m for s, m, _ in found)
    assert any(s == "error" and "define step(sim, dt)" in m for s, m, _ in found)


def test_imports_inside_functions_and_stdlib():
    src = sim(
        """
        import math, collections.abc
        def setup(sim):
            import torch
        def step(sim, dt):
            from scipy import integrate
        """
    )
    info = cx.inspect_source(src)
    assert info.ok
    warnings = [p.message for p in info.problems if p.severity == "warning"]
    assert len(warnings) == 1 and "torch" in warnings[0]


def test_syntax_error():
    info = cx.inspect_source("def setup(sim):\n    x = (\n")
    assert not info.ok
    assert info.problems[0].message.startswith("SyntaxError") and info.problems[0].line == 2
    assert info.problems[0].to_json()["phase"] == "load"


def test_supported_packages_match_packages_json():
    from chaox._recording import pinned_packages

    pinned = pinned_packages()
    assert pinned is not None
    assert set(pinned["packages"]) == cx.SUPPORTED_PACKAGES - {"chaox"}


def test_parameter_names_are_checked_as_the_runtime_checks_them():
    src = "import chaox as cx\nparams = cx.params(_x=cx.number(1.0))\n"
    assert "identifier not starting with _" in cx.inspect_source(src).problems[0].message
    long_name = "a" * 65
    src = f"import chaox as cx\nparams = cx.params({long_name}=cx.integer(1))\n"
    assert "identifier" in cx.inspect_source(src).problems[0].message
    src = "import chaox as cx\nparams = cx.params(x=cx.choice('a', ['a', '\\udc80']))\n"
    assert "valid Unicode" in cx.inspect_source(src).problems[0].message


@pytest.mark.parametrize(
    "source",
    [
        "x = a" + ".b" * 100000,  # RecursionError while compiling
        "x = f" + "()" * 100000,
        "x = " + "-" * 200000 + "1",  # MemoryError: the parser's stack
        "x = " + "+".join(["1"] * 100000),
    ],
)
def test_code_nested_too_deeply_is_a_problem_not_a_crash(source):
    info = cx.inspect_source(source)
    assert not info.ok and "nested too deeply" in info.problems[0].message
    result = cx.check(source)
    assert not result["ok"] and result["problems"][0]["phase"] == "load"
    assert "nested too deeply" in result["problems"][0]["message"]
    run = cx.run(source, steps=1)
    assert run.status == "failed" and run.error.phase == "load" and "nested too deeply" in run.error.message
