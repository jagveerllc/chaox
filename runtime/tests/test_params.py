from __future__ import annotations

import math

import numpy as np
import pytest

import chaox as cx
from chaox._params import ParamValues, resolve_values, spec_from_value


def test_number_and_integer_json():
    assert cx.number(0.5, min=0, max=1, step=0.1, help="Rate", unit="1/s").to_json("rate") == {
        "name": "rate",
        "kind": "number",
        "default": 0.5,
        "min": 0.0,
        "max": 1.0,
        "step": 0.1,
        "help": "Rate",
        "unit": "1/s",
    }
    assert cx.integer(300, min=10, max=5000).to_json("n") == {
        "name": "n",
        "kind": "integer",
        "default": 300,
        "min": 10,
        "max": 5000,
    }


def test_boolean_and_choice_json():
    assert cx.boolean(True, help="Wrap").to_json("wrap") == {
        "name": "wrap",
        "kind": "boolean",
        "default": True,
        "help": "Wrap",
    }
    assert cx.choice("grid", ["random", "grid"]).to_json("layout") == {
        "name": "layout",
        "kind": "choice",
        "default": "grid",
        "options": ["random", "grid"],
    }


def test_plain_values_become_specs():
    assert spec_from_value("a", 2.0).kind == "number"
    assert spec_from_value("b", 3).kind == "integer"
    assert spec_from_value("c", False).kind == "boolean"
    with pytest.raises(cx.ParamError, match=r"cx\.choice"):
        spec_from_value("d", "text")
    with pytest.raises(cx.ParamError, match="identifier"):
        spec_from_value("_private", 1)
    with pytest.raises(cx.ParamError):
        spec_from_value("e", [1, 2])


@pytest.mark.parametrize(
    "build, message",
    [
        (lambda: cx.number(5, min=10), "below min"),
        (lambda: cx.number(5, max=1), "above max"),
        (lambda: cx.number(1, min=2, max=0), "greater than max"),
        (lambda: cx.number(1, step=0), "step must be positive"),
        (lambda: cx.number(math.nan), "finite"),
        (lambda: cx.number("1"), "must be a number"),
        (lambda: cx.integer(1.5), "whole number"),
        (lambda: cx.integer(True), "whole number"),
        (lambda: cx.boolean(1), "True or False"),
        (lambda: cx.choice("x", []), "non-empty"),
        (lambda: cx.choice("x", ["a", "b"]), "not one of"),
        (lambda: cx.choice(None, [None]), "text, numbers or booleans"),
        (lambda: cx.number(1, help=3), "help must be text"),
    ],
)
def test_bad_declarations(build, message):
    with pytest.raises(cx.ParamError, match=message):
        build()


def test_coerce():
    n = cx.integer(5, min=1, max=10)
    assert n.coerce(7) == 7
    assert n.coerce(7.0) == 7 and isinstance(n.coerce(7.0), int)
    for bad in (7.5, "7", True, 0, 11):
        with pytest.raises(cx.ParamError):
            n.coerce(bad)
    x = cx.number(0.5, min=0, max=1)
    assert x.coerce(1) == 1.0 and isinstance(x.coerce(1), float)
    with pytest.raises(cx.ParamError):
        x.coerce(math.inf)
    c = cx.choice(1, [1, 2, "three"])
    assert c.coerce("three") == "three"
    with pytest.raises(cx.ParamError):
        c.coerce(True)  # True == 1, but it's not the same option


def test_parse_command_line_values():
    assert cx.integer(5).parse("12") == 12
    assert cx.integer(5).parse("12.0") == 12
    assert cx.number(1.0).parse(" 2.5 ") == 2.5
    assert cx.boolean(False).parse("yes") is True
    assert cx.boolean(True).parse("off") is False
    assert cx.choice("a", ["a", "b"]).parse("b") == "b"
    assert cx.choice(1, [1, 2]).parse("2") == 2
    for spec, text in (
        (cx.integer(5), "abc"),
        (cx.integer(5), "1.5"),
        (cx.boolean(True), "maybe"),
        (cx.choice("a", ["a", "b"]), "c"),
    ):
        with pytest.raises(cx.ParamError):
            spec.parse(text, "p")


def test_resolve_values():
    specs = {"n": cx.integer(5, min=1), "rate": cx.number(0.1)}
    assert resolve_values(specs, None) == {"n": 5, "rate": 0.1}
    assert resolve_values(specs, {"rate": 1}) == {"n": 5, "rate": 1.0}
    with pytest.raises(cx.ParamError, match=r"unknown parameter.*speed.*parameters: n, rate"):
        resolve_values(specs, {"speed": 2})
    with pytest.raises(cx.ParamError, match="at least 1"):
        resolve_values(specs, {"n": 0})


def test_param_values_are_read_only():
    values = ParamValues({"n": 3})
    assert values.n == 3 and values["n"] == 3 and dict(values) == {"n": 3} and len(values) == 1
    with pytest.raises(AttributeError, match="read-only"):
        values.n = 4
    with pytest.raises(AttributeError, match="no parameter named 'm'"):
        _ = values.m


def test_params_object_outside_a_run_reads_defaults():
    p = cx.params(n=cx.integer(4), wrap=True)
    assert p.n == 4 and p.wrap is True
    assert dict(p.defaults()) == {"n": 4, "wrap": True}
    with pytest.raises(AttributeError, match="no parameter named 'm'"):
        _ = p.m
    with pytest.raises(AttributeError, match="read-only"):
        p.n = 2


def test_settings_validation():
    cx.settings(steps=10, dt=0.5, record_every=2)  # outside a run: just checked
    with pytest.raises(cx.ParamError, match="steps"):
        cx.settings(steps=0)
    with pytest.raises(cx.ParamError, match="dt"):
        cx.settings(dt=-1)
    with pytest.raises(cx.ParamError, match="record_every"):
        cx.settings(record_every=0)


def test_huge_and_numpy_values():
    for huge in (10**400, 10**5000, float("inf")):
        with pytest.raises(cx.ParamError, match="finite"):
            cx.number(1.0).coerce(huge, "x")
    assert cx.integer(1).coerce(10**30) == 10**30
    assert cx.number(1.0).coerce(np.float64(2.0)) == 2.0 and cx.integer(1).coerce(np.int32(4)) == 4
    assert cx.choice("a", ["a", "b"]).coerce(np.str_("b")) == "b"
    with pytest.raises(cx.ParamError, match="valid Unicode"):
        cx.number(1.0, help="\udc80")
