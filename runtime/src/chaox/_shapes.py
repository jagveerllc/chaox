"""Shapes in the picture's own coordinates: lines, arrows, rectangles, polygons and circles, and the content of a
GeoJSON file (cx.shapes).
"""

from __future__ import annotations

from collections.abc import Iterator, Mapping, Sequence
from typing import Any, NamedTuple

import numpy as np

from ._channels import (
    ChannelError,
    LimitError,
    Limits,
    _bounds,
    _finite,
    _layer,
    _name,
    _per_item,
    _scale,
    _session,
    _states,
    _texts,
)

__all__ = ["shapes"]

# How a part of a shape is drawn, as the recording has it.
LINE, ARROW, AREA = 0, 1, 2
# What a shape can be: {"line": points}, ...
WORDS = ("line", "arrow", "polygon", "rect", "circle")
CIRCLE = np.linspace(0, 2 * np.pi, 64, endpoint=False)
CIRCLE_POINTS = np.column_stack([np.cos(CIRCLE), np.sin(CIRCLE)])
# The space around shapes whose bounds aren't given, as a share of their extent.
MARGIN = 0.04

_Part = tuple[int, np.ndarray]


def _points(data: Any, what: str, least: int) -> np.ndarray:
    """An (n, 2) array of x, y; a third number per point (an altitude) is left out."""
    try:
        arr = np.asarray(data, dtype=np.float64)
    except (TypeError, ValueError):
        try:
            arr = np.array([[p[0], p[1]] for p in data], dtype=np.float64)
        except (TypeError, ValueError, LookupError):
            raise ChannelError(f"{what} must be a list of (x, y) points") from None
    if arr.ndim != 2 or arr.shape[1] not in (2, 3):
        raise ChannelError(f"{what} must be a list of (x, y) points, got shape {arr.shape}")
    if len(arr) < least:
        raise ChannelError(f"{what} needs {least} or more points, got {len(arr)}")
    arr = arr[:, :2]
    if not np.isfinite(arr).all():
        raise ChannelError(f"{what} has a point that isn't two finite numbers")
    return arr


def _area(data: Any, what: str) -> _Part:
    arr = _points(data, what, 3)
    # Files repeat the first point at the end. The player closes the outline by itself.
    return AREA, arr[:-1] if len(arr) > 3 and (arr[0] == arr[-1]).all() else arr


def _numbers(data: Any, n: int, what: str, names: str) -> list[float]:
    try:
        numbers = list(data)
    except TypeError:
        numbers = []
    if len(numbers) != n:
        raise ChannelError(f"{what} must be {names}, got {data!r:.60}")
    return [_finite(x, what) for x in numbers]


def _geometry(geometry: Any, what: str) -> list[_Part]:
    """The parts of a GeoJSON geometry. A feature without one (null) has no parts."""
    if geometry is None:
        return []
    kind = geometry.get("type") if isinstance(geometry, Mapping) else None
    if kind not in ("Polygon", "MultiPolygon", "LineString", "MultiLineString"):
        hint = "; draw places with cx.points()" if kind in ("Point", "MultiPoint") else ""
        raise ChannelError(
            f"{what} is a {kind or type(geometry).__name__}; cx.shapes() draws Polygon, MultiPolygon, LineString and "
            f"MultiLineString{hint}"
        )
    coordinates = geometry.get("coordinates")
    if not isinstance(coordinates, (list, tuple)):
        raise ChannelError(f"{what} has no coordinates")
    if kind == "LineString":
        return [(LINE, _points(coordinates, what, 2))]
    if kind == "MultiLineString":
        return [(LINE, _points(line, what, 2)) for line in coordinates]
    polygons = [coordinates] if kind == "Polygon" else coordinates
    # The first ring of a polygon is its outline and the others are its holes: filled even-odd, they need no difference.
    return [_area(ring, what) for polygon in polygons for ring in polygon]


def _shape(shape: Any, what: str) -> list[_Part]:
    """The parts of one shape: a GeoJSON feature or geometry, or one of WORDS."""
    if isinstance(shape, Mapping) and "type" in shape:
        return _geometry(shape.get("geometry") if shape["type"] == "Feature" else shape, what)
    word = next(iter(shape)) if isinstance(shape, Mapping) and len(shape) == 1 else None
    if word not in WORDS:
        raise ChannelError(
            f'{what} must be one of {{"line": points}}, {{"arrow": points}}, {{"polygon": points}}, '
            f'{{"rect": (x, y, width, height)}}, {{"circle": (x, y, radius)}} or a GeoJSON feature, got {shape!r:.60}'
        )
    data = shape[word]
    what = f"{what} ({word})"
    if word == "polygon":
        return [_area(data, what)]
    if word == "rect":
        x, y, width, height = _numbers(data, 4, what, "(x, y, width, height)")
        return [(AREA, np.array([(x, y), (x + width, y), (x + width, y + height), (x, y + height)]))]
    if word == "circle":
        x, y, radius = _numbers(data, 3, what, "(x, y, radius)")
        if radius < 0:
            raise ChannelError(f"{what} has a negative radius")
        return [(AREA, CIRCLE_POINTS * radius + (x, y))]
    return [(ARROW if word == "arrow" else LINE, _points(data, what, 2))]


def _items(given: Any, call: str) -> Iterator[tuple[Any, str]]:
    """Each shape with what an error calls it: the features of a GeoJSON file, or the items of a list."""
    if isinstance(given, Mapping):
        kind = given.get("type")
        if kind == "FeatureCollection" and isinstance(given.get("features"), (list, tuple)):
            for i, feature in enumerate(given["features"]):
                yield feature, f"{call} feature {i}"
            return
        if kind == "Topology":
            raise ChannelError(f"{call} got TopoJSON; convert the file to GeoJSON")
        given = [given]
    elif isinstance(given, str) or not hasattr(given, "__iter__"):
        raise ChannelError(
            f"{call} needs a list of shapes or the content of a GeoJSON file (json.loads(...)), "
            f"got {type(given).__name__}"
        )
    for i, shape in enumerate(given):
        yield shape, f"{call} shape {i}"


def _around(xy: np.ndarray) -> list[float]:
    """Bounds with a margin around every point."""
    x0, y0 = xy.min(axis=0).tolist()
    x1, y1 = xy.max(axis=0).tolist()
    size = max(x1 - x0, y1 - y0) or max(abs(x0), abs(y0), 1.0)
    # A straight line has no height of its own.
    dx = (x1 - x0) * MARGIN or size / 2
    dy = (y1 - y0) * MARGIN or size / 2
    return [x0 - dx, y0 - dy, x1 + dx, y1 + dy]


class Outlines(NamedTuple):
    """Shapes as the recording has them."""

    shapes: int
    #: For each line and outline: its shape, its first point in ``xy`` and how it is drawn.
    parts: np.ndarray
    xy: np.ndarray
    #: The bounds of a view that fits them, unless there are none.
    around: list[float] | None


def _outlines(shapes: Any, call: str, limits: Limits) -> Outlines:
    parts: list[tuple[int, int, int]] = []
    points: list[np.ndarray] = []
    n = total = 0
    for n, (shape, what) in enumerate(_items(shapes, call), 1):
        if n > limits.max_shapes:
            raise LimitError(f"{call} has more than {limits.max_shapes} shapes, the limit per channel")
        for how, xy in _shape(shape, what):
            parts.append((n - 1, total, how))
            points.append(xy)
            total += len(xy)
        if total > limits.max_shape_points:
            raise LimitError(
                f"{call} has more than {limits.max_shape_points} points in its lines and outlines; simplify the file"
            )
    xy = np.concatenate(points) if points else np.empty((0, 2))
    return Outlines(n, np.array(parts, np.int32).reshape(-1, 3), xy.astype(np.float32), _around(xy) if total else None)


def shapes(
    name: str,
    shapes: Any,
    *,
    color: Any = None,
    width: Any = None,
    fill: bool = True,
    label: Any = None,
    bounds: Sequence[float] | None = None,
    layer_on: str | None = None,
    palette: str = "viridis",
    vmin: float | None = None,
    vmax: float | None = None,
    states: Mapping[str, str] | None = None,
) -> None:
    """Draw lines, areas and maps in the picture's coordinates: ``cx.shapes("walls", [{"line": [(0, 0), (10, 5)]}])``.

    ``shapes`` is a list with one of ``{"line": points}``, ``{"arrow": points}``, ``{"polygon": points}``,
    ``{"rect": (x, y, width, height)}`` and ``{"circle": (x, y, radius)}`` per shape, or the content of a GeoJSON file,
    whose features are the shapes. ``color``, ``palette``, ``vmin``, ``vmax`` and ``states`` work as in cx.points(),
    one per shape; without a color shapes are gray. ``width`` is the width of lines in pixels, one for all or one per
    shape. ``fill=False`` draws only the outline of areas. ``label`` is one text per shape. Without ``bounds`` the view
    fits the shapes as they are first drawn. ``layer_on`` draws them over an earlier channel, and points can lie on
    shapes.
    """
    session = _session("cx.shapes")
    name = _name(name, "cx.shapes")
    call = f"cx.shapes({name!r})"
    limits = session.limits
    kept = session._outlines.get(name)
    if kept is not None and kept[0] is shapes:
        outlines = kept[1]
    else:
        outlines = _outlines(shapes, call, limits)
        if isinstance(shapes, Mapping):
            # A map is the same object in every step, and reading a large one takes a while. A list may change.
            session._outlines[name] = (shapes, outlines)
    n = outlines.shapes
    payload: dict[str, Any] = {"kind": "shapes", "shapes": n, "parts": outlines.parts, "xy": outlines.xy}
    for key, data, text in (("color", color, True), ("width", width, False)):
        attr = _per_item(data, n, f"{call} {key}", limits, text)
        if attr is not None:
            payload[key] = attr
    if width is not None and not np.greater(payload["width"], 0).all():
        raise ChannelError(f"{call} width must be more than 0 pixels")
    if states is None:
        _scale(payload, palette, vmin, vmax, call)
    else:
        _states(payload, "color", color, states, call, "integer colors")
    if not isinstance(fill, (bool, np.bool_)):
        raise ChannelError(f"{call} fill must be True or False, got {fill!r}")
    if not fill:
        payload["fill"] = False
    if label is not None:
        payload["label"] = _texts(label, n, f"{call} label", limits)
    b = _layer(session, name, layer_on, _bounds(bounds, call), call)
    if b is None:
        b = session._worlds.get(name) or outlines.around
    if b is not None:
        payload["bounds"] = b
    session._emit(name, "shapes", payload)
    if layer_on is not None:
        session._items[name]["layer_on"] = layer_on
