from __future__ import annotations

import json

import networkx as nx
import numpy as np
import pytest

import chaox as cx
from conftest import frame, setting_up, sim


@pytest.fixture
def session():
    with setting_up(
        max_channels=8,
        max_points=100,
        max_nodes=50,
        max_edges=60,
        max_grid_cells=400,
        max_value_bytes=200,
        max_metric_rows=30,
        max_text_chars=40,
    ) as session:
        yield session


def test_metric(session):
    cx.metric("a", 1)
    cx.metric("a", np.float32(2.5))  # replaces the first value in the same step
    cx.metric("b", np.array([3]), group="g", unit="m")
    cx.metric("c", float("inf"))
    cx.metric("d", None)
    f = frame(session)
    assert f.metrics == [("a", 2.5), ("b", 3.0), ("c", None), ("d", None)]
    assert session.channels["items"]["b"] == {"kind": "metric", "group": "g", "unit": "m"}
    cx.metric("a", 1, group="later")  # a group can be given later, but not changed
    with pytest.raises(cx.ChannelError, match="already has group 'g'"):
        cx.metric("b", 1, group="other")


@pytest.mark.parametrize(
    "call, message",
    [
        (lambda: cx.metric("", 1), "non-empty text"),
        (lambda: cx.metric(3, 1), "non-empty text"),
        (lambda: cx.metric("x" * 81, 1), "at most 80"),
        (lambda: cx.metric("a", [1, 2]), "single number, got list of shape"),
        (lambda: cx.metric("a", np.zeros(3)), "single number"),
        (lambda: cx.metric("a", "1"), "single number, got str"),
        (lambda: cx.metric("a", 1, group=""), "group"),
        (lambda: cx.metric("a", 1, unit=5), "unit"),
    ],
)
def test_metric_errors(session, call, message):
    with pytest.raises(cx.ChannelError, match=message):
        call()


def test_points(session):
    xy = np.array([[0.0, 1.0], [2.0, 3.0], [4.0, 5.0]])
    cx.points(
        "p",
        xy,
        color=[0.1, 0.5, 0.9],
        size=4,
        label=["a", "b", "c"],
        bounds=(0, 0, 10, 10),
        trail=3,
        palette="magma",
        vmin=0,
        vmax=1,
    )
    cx.points("q", (1, 2), color="tomato")
    cx.points("r", np.zeros((2, 2)), color=["red", "#00ff00"], size=[1, 2], label="all")
    cx.points("empty", np.zeros((0, 2)))
    xy[0, 0] = 99.0  # the channel keeps its own copy
    f = frame(session)
    p = f.channels["p"]
    assert p["kind"] == "points" and p["xy"].dtype == np.float32 and p["xy"][0, 0] == 0.0
    assert p["color"].tolist() == pytest.approx([0.1, 0.5, 0.9]) and p["size"] == 4.0
    assert (p["label"], p["bounds"], p["trail"], p["palette"], p["vmin"], p["vmax"]) == (
        ["a", "b", "c"],
        [0.0, 0.0, 10.0, 10.0],
        3,
        "magma",
        0.0,
        1.0,
    )
    assert f.channels["q"]["xy"].shape == (1, 2) and f.channels["q"]["color"] == "tomato"
    assert "palette" not in f.channels["q"]  # CSS colors don't use a palette
    assert f.channels["r"]["color"] == ["red", "#00ff00"] and f.channels["r"]["label"] == "all"
    assert f.channels["empty"]["xy"].shape == (0, 2)


@pytest.mark.parametrize(
    "call, message",
    [
        (lambda: cx.points("p", [1, 2, 3]), r"\(n, 2\) array"),
        (lambda: cx.points("p", np.zeros((3, 3))), r"\(n, 2\) array"),
        (lambda: cx.points("p", [["a", "b"]]), "must be numbers"),
        (lambda: cx.points("p", np.zeros((3, 2)), color=[1, 2]), "one number per item"),
        (lambda: cx.points("p", np.zeros((3, 2)), color=["red"]), "one entry per item"),
        (lambda: cx.points("p", np.zeros((3, 2)), size="big"), "must be numbers"),
        (lambda: cx.points("p", np.zeros((3, 2)), trail=-1), "trail"),
        (lambda: cx.points("p", np.zeros((3, 2)), bounds=(0, 0, 0, 1)), "xmin < xmax"),
        (lambda: cx.points("p", np.zeros((3, 2)), bounds=(0, 1)), "bounds"),
        (lambda: cx.points("p", np.zeros((3, 2)), color=[1, 2, 3], palette="rainbow"), "palette must be one of"),
        (lambda: cx.points("p", np.zeros((3, 2)), color=[1, 2, 3], vmin=2, vmax=1), "vmin must be less"),
        (lambda: cx.points("p", np.zeros((3, 2)), label=["a"]), "one entry per item"),
    ],
)
def test_points_errors(session, call, message):
    with pytest.raises(cx.ChannelError, match=message):
        call()


def test_network_from_networkx(session):
    g = nx.Graph()
    g.add_edges_from([("a", "b"), ("b", "c")])
    cx.network("g", g, pos={"a": (0, 0), "b": (1, 0), "c": (1, 1)}, color=[0, 1, 2], vmin=0, vmax=2)
    d = nx.DiGraph([(0, 1)])
    cx.network("d", d, color="black")
    f = frame(session)
    net = f.channels["g"]
    assert net["kind"] == "network" and net["nodes"] == 3
    assert net["edges"].dtype == np.int32 and net["edges"].tolist() == [[0, 1], [1, 2]]
    assert net["pos"].tolist() == [[0, 0], [1, 0], [1, 1]] and net["labels"] == ["a", "b", "c"]
    assert (net["palette"], net["vmin"], net["vmax"]) == ("viridis", 0.0, 2.0)
    assert f.channels["d"]["directed"] is True and f.channels["d"]["color"] == "black"


def test_network_from_edges(session):
    cx.network("e", edges=[[0, 1], [1, 2]], nodes=4, pos=np.zeros((4, 2)), size=[1, 2, 3, 4], labels=list("abcd"))
    cx.network("inferred", edges=np.array([[0, 5]]))
    cx.network("isolated", edges=[], nodes=2)
    f = frame(session)
    assert f.channels["e"]["nodes"] == 4 and f.channels["e"]["labels"] == ["a", "b", "c", "d"]
    assert "labels" not in f.channels["inferred"] and f.channels["inferred"]["nodes"] == 6
    assert f.channels["isolated"]["edges"].shape == (0, 2)


@pytest.mark.parametrize(
    "call, message",
    [
        (lambda: cx.network("n"), "needs a graph"),
        (lambda: cx.network("n", object()), "networkx graph"),
        (lambda: cx.network("n", nx.path_graph(3), edges=[[0, 1]]), "not both"),
        (lambda: cx.network("n", edges=[[0, 3]], nodes=3), "refer to nodes 0..2"),
        (lambda: cx.network("n", edges=[0, 1]), r"\(m, 2\) array"),
        (lambda: cx.network("n", edges=[[0, 1]], nodes=-1), "number of nodes"),
        (lambda: cx.network("n", nx.path_graph(3), pos={0: (0, 0)}), "no position for node 1"),
        (lambda: cx.network("n", nx.path_graph(3), pos=np.zeros((2, 2))), "each of the 3 nodes"),
        (lambda: cx.network("n", nx.path_graph(3), labels="abc"), "one text per item, got the text 'abc'"),
        (lambda: cx.network("n", nx.path_graph(3), labels=5), "one text per item, got int"),
    ],
)
def test_network_errors(session, call, message):
    with pytest.raises(cx.ChannelError, match=message):
        call()


def test_grid(session):
    values = np.arange(6).reshape(2, 3)
    cx.grid("g", values, bounds=(0, 0, 3, 2), vmin=0, vmax=5, palette="coolwarm")
    cx.grid("h", [[True, False]])
    f = frame(session)
    g = f.channels["g"]
    assert g["values"].dtype == np.float32 and g["values"].shape == (2, 3)
    assert (g["palette"], g["vmin"], g["vmax"], g["bounds"]) == ("coolwarm", 0.0, 5.0, [0.0, 0.0, 3.0, 2.0])
    assert f.channels["h"]["values"].tolist() == [[1.0, 0.0]] and f.channels["h"]["palette"] == "viridis"
    for call, message in [
        (lambda: cx.grid("g", [1, 2]), "2D array"),
        (lambda: cx.grid("g", np.zeros((0, 3))), "non-empty"),
        (lambda: cx.grid("g", np.zeros((2, 2)), palette="jet"), "palette"),
        (lambda: cx.grid("g", np.zeros((2, 2)), vmin=1, vmax=1), "vmin must be less"),
    ]:
        with pytest.raises(cx.ChannelError, match=message):
            call()


def test_value_and_log(session):
    cx.value(
        "stats",
        {
            "alive": np.int64(3),
            "ratio": np.float32(0.5),
            "names": ("a", "b"),
            "tags": {"y", "x"},
            "nan": float("nan"),
            1: None,
        },
    )
    cx.log("hello", level="warn")
    f = frame(session)
    assert f.channels["stats"] == {
        "kind": "value",
        "value": {"alive": 3, "ratio": 0.5, "names": ["a", "b"], "tags": ["x", "y"], "nan": None, "1": None},
    }
    assert [(e["level"], e["message"]) for e in f.logs] == [("warn", "hello")]
    with pytest.raises(cx.ChannelError, match="isn't JSON"):
        cx.value("v", {"f": object()})
    with pytest.raises(cx.ChannelError, match="dict key"):
        cx.value("v", {(1, 2): 3})
    with pytest.raises(cx.ChannelError, match="level"):
        cx.log("x", level="fatal")


def test_limits(session):
    with pytest.raises(cx.LimitError, match="101 points; the limit is 100"):
        cx.points("p", np.zeros((101, 2)))
    with pytest.raises(cx.LimitError, match="nodes"):
        cx.network("n", edges=[[0, 1]], nodes=51)
    with pytest.raises(cx.LimitError, match="edges"):
        cx.network("n", edges=np.zeros((61, 2), int), nodes=2)
    with pytest.raises(cx.LimitError, match="cells"):
        cx.grid("g", np.zeros((21, 20)))
    with pytest.raises(cx.LimitError, match="bytes as JSON"):
        cx.value("v", "x" * 300)
    with pytest.raises(cx.LimitError, match="characters"):
        cx.points("p", np.zeros((5, 2)), color=["#123456"] * 5 + [""] * 0, label=["x" * 10] * 5)
    for i in range(8):
        cx.metric(f"m{i}", i)
    with pytest.raises(cx.LimitError, match="at most 8 channels"):
        cx.metric("one more", 1)


def test_metric_row_limit(session):
    for step in range(4):
        for i in range(8):
            if step * 8 + i == 30:
                with pytest.raises(cx.LimitError, match="at most 30 metric values"):
                    cx.metric(f"m{i}", 1)
                return
            cx.metric(f"m{i}", 1)
            cx.metric(f"m{i}", 2)  # a replaced value is still one row
        frame(session)


def test_kind_is_fixed_per_name(session):
    cx.points("x", [[0, 0]])
    with pytest.raises(cx.ChannelError, match="'x' is a points channel"):
        cx.grid("x", [[1]])


def test_channels_outside_a_run():
    with pytest.raises(cx.ChannelError, match="while a simulation runs"):
        cx.metric("a", 1)
    with pytest.raises(cx.ChannelError, match="while a simulation runs"):
        cx.points("a", [[0, 0]])


def test_summary_can_log_but_not_emit():
    src = sim(
        "def setup(sim): pass\ndef step(sim, dt): pass\n"
        "def summary(sim):\n    cx.log('summing up', level='warn')\n    cx.metric('a', 1)\n    return {}\n"
    )
    s = cx.Session(src, seed=1)
    s.setup()
    with pytest.raises(cx.SimulationError, match=r"cx\.metric\(\) can't be called from summary\(\)") as caught:
        s.summary()
    assert caught.value.phase == "summary" and caught.value.line == 7
    assert [(e["level"], e["message"]) for e in caught.value.logs] == [("warn", "summing up")]
    s = cx.Session(src.replace("    cx.metric('a', 1)\n", "    cx.points('p', [[0, 0]])\n"), seed=1)
    s.setup()
    with pytest.raises(cx.SimulationError, match=r"cx\.points\(\) can't be called from summary"):
        s.summary()


def test_frame_encode_and_decode(session):
    cx.points("p", [[1, 2], [3, 4]], color=[0.5, 1.5])
    cx.network("n", edges=[[0, 1]], nodes=2)
    cx.grid("g", [[1, 2], [3, 4]])
    cx.value("v", {"$buf": 0, "dtype": "f32", "shape": [1]})  # looks like a buffer, but it's a value
    cx.metric("m", 1.5)
    cx.log("hi")
    f = frame(session)
    header, buffers = f.encode()
    json.dumps(header, allow_nan=False)
    assert header["step"] == 1 and header["t"] == 1.0
    assert header["channels"]["p"]["xy"] == {"$buf": 0, "dtype": "f32", "shape": [2, 2]}
    assert header["channels"]["p"]["color"] == {"$buf": 1, "dtype": "f32", "shape": [2]}
    assert header["channels"]["n"]["edges"] == {"$buf": 2, "dtype": "i32", "shape": [1, 2]}
    assert header["channels"]["g"]["values"] == {"$buf": 3, "dtype": "f32", "shape": [2, 2]}
    assert header["metrics"] == [["m", 1.5]] and header["logs"][0]["message"] == "hi"
    assert buffers[0] == np.array([[1, 2], [3, 4]], "<f4").tobytes()
    assert buffers[2] == np.array([[0, 1]], "<i4").tobytes()
    back = cx.Frame.decode(header, buffers)
    assert back.channels["p"]["xy"].tolist() == [[1, 2], [3, 4]]
    assert back.channels["n"]["edges"].tolist() == [[0, 1]]
    assert back.channels["v"]["value"] == {"$buf": 0, "dtype": "f32", "shape": [1]}
    assert back.metrics == [("m", 1.5)] and back.logs == f.logs
    header, _ = f.encode(metrics_and_logs=False)
    assert "metrics" not in header and "logs" not in header


def test_scene_metadata_and_arrays_round_trip(session):
    world = (0, 0, 10, 10)
    cx.grid("land", [[0, 1]], states={"Water": "#245aa1", "Shore": "#d3b47a"}, bounds=world)
    heading = np.array([np.pi, -1.0])
    ids = [23, -1]
    cx.points(
        "boats",
        [[1, 2], [3, 4]],
        layer_on="land",
        bounds=world,
        heading=heading,
        ids=ids,
        sight=2,
        wrap=True,
        color=heading,
        palette="bearing",
    )
    heading[:] = 3
    ids[1] = 17
    assert session.channels["items"]["boats"] == {"kind": "points", "layer_on": "land"}
    decoded = cx.Frame.decode(*frame(session).encode()).channels
    assert decoded["land"]["states"] == ["Water", "Shore"]
    assert decoded["land"]["state_colors"] == ["#245aa1", "#d3b47a"]
    np.testing.assert_allclose(decoded["boats"]["heading"], [np.pi, -1])
    assert decoded["boats"]["ids"].dtype == np.int32
    assert decoded["boats"]["ids"].tolist() == [23, -1]
    assert decoded["boats"]["wrap"] and decoded["boats"]["sight"] == 2
    with pytest.raises(cx.ChannelError, match="stay the same"):
        cx.points("boats", [], bounds=world)


@pytest.mark.parametrize(
    "kwargs,message",
    [
        ({"ids": [1, 1]}, "unique"),
        ({"ids": [1, 2**31]}, "32-bit"),
        ({"ids": [1, 1.5]}, "32-bit"),
        ({"ids": [0]}, "32-bit"),
        ({"heading": [0]}, "heading"),
        ({"heading": [0, np.inf]}, "finite"),
        ({"heading": [0, 0], "glyph": "person"}, "glyph"),
        ({"glyph": "<svg>"}, "glyph"),
        ({"sight": -5}, "sight"),
        ({"wrap": True}, "bounds"),
        ({"layer_on": "unknown"}, "earlier points, network, grid or shapes"),
    ],
)
def test_point_semantics_rejected_before_emission(session, kwargs, message):
    with pytest.raises(cx.ChannelError, match=message):
        cx.points("items", [[1, 2], [3, 4]], **kwargs)
    assert session.channels["order"] == []


def test_layer_requires_matching_world_and_explicit_positions(session):
    bounds = (0, 0, 1, 1)
    cx.network("base", edges=[], nodes=1, bounds=bounds)
    with pytest.raises(cx.ChannelError, match="positions"):
        cx.points("layer", [], bounds=bounds, layer_on="base")
    cx.network("base", edges=[], nodes=1, pos=[[0.5, 0.5]], bounds=bounds)
    with pytest.raises(cx.ChannelError, match="other bounds than"):
        cx.points("layer", [], bounds=(0, 0, 2, 2), layer_on="base")
    cx.points("layer", [], bounds=bounds, layer_on="base")
    with pytest.raises(cx.ChannelError, match="base layer"):
        cx.points("another", [], bounds=bounds, layer_on="layer")
    with pytest.raises(cx.ChannelError, match="keep"):
        cx.network("base", edges=[], nodes=1, bounds=bounds)


@pytest.mark.parametrize(
    "values,states",
    [
        ([[0]], {}),
        ([[1]], {"One": "#ff0000"}),
        ([[0.4]], {"One": "#ff0000"}),
        ([[1.00000001]], {"Water": "#245aa1", "Shore": "#d3b47a"}),
        ([[-1e-50]], {"Water": "#245aa1"}),
        ([[0]], {"One": "red"}),
        ([[0]], {"One": "#ff0000;"}),
    ],
)
def test_states_need_unambiguous_values_and_colors(session, values, states):
    with pytest.raises(cx.ChannelError, match="states"):
        cx.grid("land", values, states=states)
    with pytest.raises(cx.ChannelError, match="states"):
        cx.points("people", [[0, 0]], color=values[0], states=states)
    with pytest.raises(cx.ChannelError, match="states"):
        cx.network("contacts", edges=[], nodes=1, color=values[0], states=states)
    assert session.channels["order"] == []


def test_points_with_axis_labels_are_a_scatter_plot(session):
    cx.points("income", [(30, 1000)], x_label="age", y_label="coins", bounds=(0, 0, 100, 5000))
    cx.points("dose", [(1, 2)], y_label="effect")
    channels = frame(session).channels
    assert (channels["income"]["x_label"], channels["income"]["y_label"]) == ("age", "coins")
    assert channels["dose"]["y_label"] == "effect" and "x_label" not in channels["dose"]
    with pytest.raises(cx.ChannelError, match="x_label must be non-empty text"):
        cx.points("dose", [(1, 2)], x_label=3)
    with pytest.raises(cx.ChannelError, match="has the axes of 'income', which it lies on"):
        cx.points("others", [(1, 2)], layer_on="income", x_label="age")


def test_points_and_networks_name_their_colors(session):
    states = {"Healthy": "#4c78a8", "Sick": "#e45756"}
    cx.points("people", [[0, 0], [1, 1]], color=np.array([1, 0]), states=states, palette="magma", vmin=0, vmax=9)
    cx.points("ball", [0, 0], color=1, states=states)
    cx.network("contacts", edges=[(0, 1)], nodes=2, color=[0, 1], states=states)
    decoded = cx.Frame.decode(*frame(session).encode()).channels
    for name, color in (("people", [1, 0]), ("contacts", [0, 1])):
        assert decoded[name]["color"].tolist() == color
        assert decoded[name]["states"] == ["Healthy", "Sick"]
        assert decoded[name]["state_colors"] == ["#4c78a8", "#e45756"]
        assert not {"palette", "vmin", "vmax"} & decoded[name].keys()
    assert decoded["ball"]["color"] == 1


@pytest.mark.parametrize("color", [None, "tomato", ["red", "blue"]])
def test_states_need_numbers_for_colors(session, color):
    with pytest.raises(cx.ChannelError, match="integer colors from 0 to 1"):
        cx.points("people", [[0, 0], [1, 1]], color=color, states={"Healthy": "#4c78a8", "Sick": "#e45756"})
