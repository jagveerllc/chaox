"""cx.shapes: lines, areas and the content of GeoJSON files."""

from __future__ import annotations

import numpy as np
import pytest

import chaox as cx
from chaox._shapes import AREA, ARROW, LINE
from conftest import frame, setting_up, sim

SQUARE = [(0, 0), (4, 0), (4, 4), (0, 4)]
HOLE = [(1, 1), (1, 2), (2, 2), (2, 1)]


@pytest.fixture
def session():
    with setting_up() as session:
        yield session


def closed(ring):
    return [list(p) for p in [*ring, ring[0]]]


def feature(kind, coordinates, **properties):
    return {"type": "Feature", "properties": properties, "geometry": {"type": kind, "coordinates": coordinates}}


def collection(*features):
    return {"type": "FeatureCollection", "features": list(features)}


def drawn(session, name="s"):
    return frame(session).channels[name]


def test_every_shape(session):
    cx.shapes(
        "s",
        [
            {"line": [(0, 0), (1, 1), (2, 0)]},
            {"arrow": np.array([[0, 0], [5, 5]])},
            {"polygon": closed(SQUARE)},
            {"rect": (1, 2, 3, 4)},
            {"circle": (10, 10, 2)},
        ],
    )
    s = drawn(session)
    assert s["kind"] == "shapes" and s["shapes"] == 5
    assert s["parts"].tolist() == [[0, 0, LINE], [1, 3, ARROW], [2, 5, AREA], [3, 9, AREA], [4, 13, AREA]]
    assert s["xy"].dtype == np.float32 and s["parts"].dtype == np.int32
    assert s["xy"][5:9].tolist() == [list(p) for p in SQUARE]  # the outline closes by itself
    assert s["xy"][9:13].tolist() == [[1, 2], [4, 2], [4, 6], [1, 6]]
    np.testing.assert_allclose(np.hypot(*(s["xy"][13:] - 10).T), 2, rtol=1e-5)
    assert not {"color", "width", "fill", "label", "palette", "states"} & s.keys()


def test_geojson_features_are_the_shapes_in_their_order(session):
    cx.shapes(
        "map",
        collection(
            feature("Polygon", [closed(SQUARE), closed(HOLE)], name="Ringland"),
            {"type": "Feature", "properties": None, "geometry": None},
            feature("MultiPolygon", [[closed(SQUARE)], [closed(HOLE)]]),
            feature("LineString", [[0, 0, 120.5], [1, 1, 130]]),
            feature("MultiLineString", [[[0, 0], [1, 1]], [[2, 2], [3, 3]]]),
        ),
        color=[1.0, 2.0, 3.0, 4.0, 5.0],
        label=["a", "b", "c", "d", "e"],
    )
    s = drawn(session, "map")
    assert s["shapes"] == 5
    assert s["parts"][:, 0].tolist() == [0, 0, 2, 2, 3, 4, 4]
    assert s["parts"][:, 2].tolist() == [AREA] * 4 + [LINE] * 3
    assert s["color"].tolist() == [1, 2, 3, 4, 5] and s["palette"] == "viridis"
    assert s["xy"][s["parts"][4, 1]].tolist() == [0, 0]  # the altitude is left out


def test_one_feature_one_geometry_or_some_of_a_file(session):
    regions = collection(feature("Polygon", [closed(SQUARE)], pop=1), feature("Polygon", [closed(HOLE)], pop=5))
    big = [f for f in regions["features"] if f["properties"]["pop"] > 2]
    for given in (big, big[0], big[0]["geometry"], [big[0]["geometry"]]):
        cx.shapes("s", given)
        assert drawn(session)["xy"].tolist() == [list(p) for p in HOLE]
        cx.shapes("s", [])  # the same shapes again wouldn't be drawn again
        frame(session)


def test_a_file_is_prepared_once_and_a_list_each_time(session):
    regions = collection(feature("Polygon", [closed(SQUARE)]))
    walls = [{"polygon": SQUARE}]
    cx.shapes("map", regions, color=[1])
    cx.shapes("walls", walls)
    first = frame(session).channels
    walls.append({"polygon": HOLE})
    cx.shapes("map", regions, color=[2])
    cx.shapes("walls", walls)
    second = frame(session).channels
    assert second["map"]["xy"] is first["map"]["xy"] and second["map"]["color"].tolist() == [2]
    assert second["walls"]["shapes"] == 2 and second["walls"]["parts"].shape == (2, 3)


def test_ragged_positions_and_open_rings(session):
    cx.shapes("s", feature("Polygon", [[[0, 0], [1, 0, 7.5], [1, 1]]]))
    assert drawn(session)["xy"].tolist() == [[0, 0], [1, 0], [1, 1]]


@pytest.mark.parametrize(
    "shapes, message",
    [
        ("regions.geojson", "content of a GeoJSON file"),
        (5, "needs a list of shapes"),
        ({"type": "Topology", "objects": {}}, "TopoJSON; convert the file to GeoJSON"),
        (collection(feature("Point", [0, 0])), r"feature 0 is a Point; .*draw places with cx.points\(\)"),
        (
            collection(feature("Polygon", [closed(SQUARE)]), feature("GeometryCollection", [])),
            "feature 1 is a Geometry",
        ),
        ({"type": "FeatureCollection"}, "is a FeatureCollection"),
        (feature("Polygon", None), "has no coordinates"),
        (feature("Polygon", [[[0, 0], [1, 1]]]), "needs 3 or more points, got 2"),
        (feature("LineString", [["a", "b"], ["c", "d"]]), r"list of \(x, y\) points"),
        ([(0, 0), (1, 1)], "shape 0 must be one of"),
        ([{"line": SQUARE}, {"square": (0, 0, 1)}], "shape 1 must be one of"),
        ([{"line": [(0, 0)]}], r"shape 0 \(line\) needs 2 or more points, got 1"),
        ([{"line": [0, 0, 1, 1]}], r"got shape \(4,\)"),
        ([{"line": [(0, 0), (np.nan, 1)]}], "two finite numbers"),
        ([{"rect": (0, 0, 1)}], r"\(rect\) must be \(x, y, width, height\)"),
        ([{"circle": 5}], r"\(circle\) must be \(x, y, radius\)"),
        ([{"circle": (0, 0, -1)}], "negative radius"),
        ([{"circle": (0, 0, np.inf)}], "finite number"),
    ],
)
def test_what_it_refuses(session, shapes, message):
    with pytest.raises(cx.ChannelError, match=message):
        cx.shapes("s", shapes)
    assert session.channels["order"] == []


@pytest.mark.parametrize(
    "options, message",
    [
        ({"color": [1.0, 2.0]}, "one number per item"),
        ({"width": 0}, "more than 0 pixels"),
        ({"width": [-1]}, "more than 0 pixels"),
        ({"width": "thick"}, "must be numbers"),
        ({"fill": "red"}, "fill must be True or False"),
        ({"label": "one"}, "one text per item"),
        ({"palette": "rainbow"}, "palette must be one of"),
        ({"states": {"On": "#ffffff"}, "color": [3]}, "from 0 to 0"),
        ({"bounds": (0, 0, 0, 1)}, "xmin < xmax"),
        ({"layer_on": "nothing"}, "earlier points, network, grid or shapes"),
    ],
)
def test_the_options_it_refuses(session, options, message):
    with pytest.raises(cx.ChannelError, match=message):
        cx.shapes("s", [{"polygon": SQUARE}], **options)


def test_options_reach_the_player(session):
    cx.shapes(
        "s",
        [{"polygon": SQUARE}, {"line": HOLE}],
        color=[0, 1],
        states={"Dry": "#d3b47a", "Wet": "#245aa1"},
        fill=False,
        width=[1, 3],
        label=["Field", "River"],
    )
    s = drawn(session)
    assert s["states"] == ["Dry", "Wet"] and s["color"].tolist() == [0, 1] and s["fill"] is False
    assert s["width"].tolist() == [1, 3] and s["label"] == ["Field", "River"]


def test_the_view_fits_the_first_shapes_and_stays(session):
    cx.shapes("s", [])
    assert "bounds" not in drawn(session)
    cx.shapes("s", [{"polygon": SQUARE}])
    first = drawn(session)["bounds"]
    assert first == pytest.approx([-0.16, -0.16, 4.16, 4.16])
    cx.shapes("s", [{"rect": (50, 50, 1, 1)}])
    assert drawn(session)["bounds"] == first
    cx.shapes("s", [{"rect": (50, 50, 1, 1)}], bounds=(0, 0, 100, 100))
    assert drawn(session)["bounds"] == [0, 0, 100, 100]


@pytest.mark.parametrize("line", [[(0, 5), (10, 5)], [(3, 0), (3, 1)], [(7, 7), (7, 7)], [(0, 0), (0, 0)]])
def test_a_straight_line_has_room_around_it(session, line):
    cx.shapes("s", [{"line": line}])
    x0, y0, x1, y1 = drawn(session)["bounds"]
    assert x0 < min(p[0] for p in line) and y0 < min(p[1] for p in line)
    assert x1 > max(p[0] for p in line) and y1 > max(p[1] for p in line)


def test_layers_take_the_bounds_under_them(session):
    cx.shapes("map", [{"polygon": SQUARE}])
    cx.points("people", [[1, 1]], layer_on="map")
    cx.shapes("roads", [{"line": SQUARE}], layer_on="map")
    channels = frame(session).channels
    assert channels["people"]["bounds"] == channels["roads"]["bounds"] == channels["map"]["bounds"]
    assert session.channels["items"]["roads"] == {"kind": "shapes", "layer_on": "map"}
    with pytest.raises(cx.ChannelError, match="must keep its explicit bounds"):
        cx.shapes("map", [{"polygon": SQUARE}], bounds=(0, 0, 9, 9))
    cx.grid("heat", [[1, 2]], bounds=(0, 0, 2, 1))
    cx.shapes("walls", [{"line": [(0, 0), (2, 1)]}], layer_on="heat")
    assert drawn(session, "walls")["bounds"] == [0, 0, 2, 1]
    cx.points("free", [[1, 1]])
    with pytest.raises(cx.ChannelError, match="needs 'free' to have bounds="):
        cx.shapes("over", [], layer_on="free")


def test_shapes_that_stay_the_same_are_recorded_once(tmp_path):
    src = sim(
        "REGIONS = [{'polygon': [(i, 0), (i + 1, 0), (i, 1)]} for i in range(1000)]\n"
        "cx.settings(steps=150)\n"
        "def setup(sim): show(sim)\n"
        "def step(sim, dt): show(sim)\n"
        "def show(sim):\n"
        "    cx.shapes('border', REGIONS, fill=False)\n"
        "    cx.shapes('map', REGIONS, color=np.full(1000, sim.step), vmin=0, vmax=150)\n"
    )
    result = cx.run(src, seed=1, directory=tmp_path)
    frames = list(cx.read_run(tmp_path).frames())
    assert [f.step for f in frames if "border" in f.channels] == [0]
    maps = [f.channels["map"] for f in frames if "map" in f.channels]
    assert len(maps) == len(frames) - 1 == 150  # setup and the first step have the same colors
    assert len({m["xy"].ctypes.data for m in maps}) == len(result.chunks) == 2  # the outlines once in each chunk
    assert maps[-1]["color"].tolist() == [149] * 1000


def test_limits(session):
    src = "def setup(sim): cx.shapes('s', {})\ndef step(sim, dt): pass\n"
    many = cx.run(sim(src.format("[{'circle': (0, 0, 1)}] * 11")), limits={"max_shapes": 10}, steps=1)
    assert many.error.phase == "limit" and "more than 10 shapes" in many.error.message
    long = cx.run(sim(src.format("[{'line': np.zeros((200, 2))}]")), limits={"max_shape_points": 100}, steps=1)
    assert long.error.phase == "limit" and "simplify the file" in long.error.message
