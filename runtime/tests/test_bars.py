"""cx.bars() and cx.histogram(): the payload the player draws, the bins, and what is refused."""

from __future__ import annotations

import itertools

import numpy as np
import pytest

import chaox as cx
from conftest import frame, setting_up, sim

EMPTY = "def setup(sim): pass\ndef step(sim, dt): pass\n"


@pytest.fixture
def session():
    with setting_up(max_bars=40, max_text_chars=60) as session:
        yield session


def shown(session: cx.Session, name: str = "b") -> dict:
    return frame(session).channels[name]


def edges(session: cx.Session, values, **options) -> list[float]:
    cx.histogram("b", values, **options)
    return [round(float(x), 6) for x in shown(session)["edges"]]


def test_bars_have_labels_edges_or_numbers(session):
    cx.bars("b", [1, 2.5, 3], labels=["Red", "Blue", 7], color=["red", "blue", "#777"], y_label="votes")
    assert session.channels["items"]["b"] == {"kind": "bars"}
    payload = shown(session)
    assert payload["values"].dtype == np.float32 and payload["values"].tolist() == [1, 2.5, 3]
    assert payload["labels"] == ["Red", "Blue", "7"]
    assert payload["color"] == ["red", "blue", "#777"] and payload["y_label"] == "votes"

    cx.bars("b", {"Red": 1, "Blue": 2}, vmin=0, vmax=10)
    payload = shown(session)
    assert (payload["labels"], payload["values"].tolist()) == (["Red", "Blue"], [1, 2])
    assert (payload["vmin"], payload["vmax"]) == (0, 10)

    cx.bars("b", np.array([5, 6]), edges=[0, 18, 65], color="tomato", x_label="age")
    payload = shown(session)
    assert payload["edges"].dtype == np.float32 and payload["edges"].tolist() == [0, 18, 65]
    assert payload["color"] == "tomato" and payload["x_label"] == "age"

    cx.bars("b", [])
    assert shown(session)["values"].shape == (0,)
    cx.bars("b", [1, float("nan"), float("inf")])  # no bar there
    assert np.isnan(shown(session)["values"][1:]).all()


@pytest.mark.parametrize(
    "call, message",
    [
        (lambda: cx.bars("b", [[1, 2]]), "one number per bar, got shape"),
        (lambda: cx.bars("b", "abc"), "must be numbers"),
        (lambda: cx.bars("b", [1, 2], labels=["a"]), r"one entry per item \(2\), got 1"),
        (lambda: cx.bars("b", [1, 2], labels=["a", "b"], edges=[0, 1, 2]), "labels= or edges=, not both"),
        (lambda: cx.bars("b", {"a": 1}, labels=["a"]), "a dict has its own labels"),
        (lambda: cx.bars("b", [1, 2], edges=[0, 1]), "3 numbers for 2 bars, got 2"),
        (lambda: cx.bars("b", [1, 2], edges=[0, 2, 1]), "each larger than the one before"),
        (lambda: cx.bars("b", [1], edges=[1e9, 1e9 + 1]), "each larger than the one before"),
        (lambda: cx.bars("b", [1, 2], color=3), "color must be a CSS color"),
        (lambda: cx.bars("b", [1, 2], color=[3, 4]), "color must be a CSS color"),
        (lambda: cx.bars("b", [1], vmin=2, vmax=1), "vmin must be less than vmax"),
        (lambda: cx.bars("b", [1], x_label=""), "x_label must be non-empty text"),
        (lambda: cx.bars("b", np.ones(41)), "41 bars; the limit is 40"),
        (lambda: cx.histogram("b", ["a"]), "must be numbers"),
        (lambda: cx.histogram("b", [1], bins=0), "bins must be at least 1"),
        (lambda: cx.histogram("b", [1], bins=41), "41 bars; the limit is 40"),
        (lambda: cx.histogram("b", [1], bins=[1, 1]), "each larger than the one before"),
        (lambda: cx.histogram("b", [1], bins=np.arange(50)), "49 bars; the limit is 40"),
        (lambda: cx.histogram("b", [1], bins=[0, 1], range=(0, 1)), "leave out range="),
        (lambda: cx.histogram("b", [1], range=(1, 1)), r"\(low, high\) with low < high"),
        (lambda: cx.histogram("b", [1], range=3), r"\(low, high\) with low < high"),
        (lambda: cx.histogram("b", [1], color=["red"]), "one CSS color"),
    ],
)
def test_what_is_refused(session, call, message):
    with pytest.raises(cx.ChannelError, match=message):
        call()


def test_a_fixed_range_counts_what_is_outside(session):
    values = [0, 0.1, 0.7, 1, 1.5, -2, float("nan"), float("inf")]
    cx.histogram("b", values, bins=10, range=(0, 1), vmax=5, x_label="share", y_label="people", color="teal")
    payload = shown(session)
    assert payload["values"].tolist() == [1, 1, 0, 0, 0, 0, 0, 1, 0, 1]  # 0.7 is in the bin that starts there
    assert payload["outside"] == 2
    assert (payload["vmax"], payload["x_label"], payload["y_label"]) == (5, "share", "people")
    assert payload["color"] == "teal"
    assert payload["kind"] == "bars"


def test_the_bins_can_be_given(session):
    cx.histogram("b", [1, 5, 30, 99], bins=[0, 18, 65])
    payload = shown(session)
    assert payload["values"].tolist() == [2, 1]
    assert payload["outside"] == 1


def test_the_default_bins_have_round_edges_that_fit_the_values(session):
    assert edges(session, [0.03, 0.98], bins=10) == [round(i / 10, 1) for i in range(11)]
    # Everybody starts equal: the value is in the middle.
    session._bins.clear()
    found = edges(session, np.full(50, 100.0), bins=10)
    assert (found[0], found[-1]) == (50, 150) and np.allclose(np.diff(found), 10)
    session._bins.clear()
    assert edges(session, []) == [round(i / 20, 6) for i in range(21)]


@pytest.mark.parametrize("scale", [1e-30, 1e-3, 1, 7e5, 1e34])
@pytest.mark.parametrize("bins", [1, 3, 20, 40])
def test_every_value_is_in_a_bin(session, scale, bins):
    rng = np.random.default_rng(1)
    for shift in (0, 3, -1000):
        session._bins.clear()
        values = (rng.normal(size=300) + shift) * scale
        cx.histogram("b", values, bins=bins)
        payload = shown(session)
        assert payload["outside"] == 0 and payload["values"].sum() == 300
        assert len(payload["values"]) <= bins + 1
        assert (np.diff(payload["edges"]) > 0).all()


def test_whole_numbers_are_in_the_middle_of_their_bin(session):
    assert edges(session, [0, 1, 1, 3]) == [-0.5, 0.5, 1.5, 2.5, 3.5]
    session._bins.clear()
    assert edges(session, np.arange(100), bins=10)[:3] == [-0.5, 9.5, 19.5]
    # Not once a fraction turns up.
    assert edges(session, [0.5], bins=10)[:3] == [0, 10, 20]


def test_the_bins_move_only_when_a_value_does_not_fit(session):
    seen = []
    rng = np.random.default_rng(1)
    walk = np.zeros(500)
    for _ in range(400):
        walk += rng.normal(size=500)
        found = edges(session, walk)
        assert shown_all(session, walk)
        if not seen or found != seen[-1]:
            seen.append(found)
    assert len(seen) < 25
    ends = [(e[0], e[-1]) for e in seen]
    assert all(a[0] >= b[0] and a[1] <= b[1] for a, b in itertools.pairwise(ends)), "it only gets wider"


def shown_all(session: cx.Session, values: np.ndarray) -> bool:
    cx.histogram("b", values)
    payload = shown(session)
    return payload["outside"] == 0 and payload["values"].sum() == len(values)


def test_room_is_not_made_below_zero(session):
    edges(session, [5.0, 6.0])
    assert edges(session, [0.1, 50.0])[0] == 0


def test_each_run_has_bins_of_its_own():
    source = sim(
        "def setup(sim):\n    cx.histogram('h', [sim.params.top])\ndef step(sim, dt): pass\n",
        "import chaox as cx\ncx.params(top=cx.number(1.0, min=0, max=1000))\n",
    )
    first, second = (cx.Session(source, params={"top": top}).setup().channels["h"]["edges"] for top in (1000.0, 1.0))
    assert first[-1] == 1500 and second[-1] == 1.5


def test_summary_names_the_function_that_was_called():
    source = sim(EMPTY + "def summary(sim):\n    cx.histogram('h', [1])\n")
    result = cx.run(source, steps=1)
    assert "cx.histogram() can't be called from summary()" in str(result.error)


def test_bars_are_recorded_and_read_back(tmp_path):
    source = sim(
        "def setup(sim): show(sim, 1)\ndef step(sim, dt): show(sim, 2)\n"
        "def show(sim, k):\n    cx.bars('votes', {'a': k, 'b': 2})\n    cx.histogram('h', [k, 5])\n"
    )
    cx.run(source, steps=2, directory=tmp_path)
    frames = list(cx.read_run(tmp_path).frames())
    assert frames[2].channels["votes"]["values"].tolist() == [2, 2]
    assert frames[2].channels["votes"]["labels"] == ["a", "b"]
    assert frames[2].channels["h"]["values"].sum() == 2
