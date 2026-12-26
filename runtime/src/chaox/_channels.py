"""Output channels: what a simulation shows in the player and returns to agents.

Call them from setup() or step(). The channels one step emits make that step's frame: points, networks, grids
and values keep their last value until emitted again; metrics append to a series.
"""

from __future__ import annotations

import json
import math
import re
from collections.abc import Mapping, Sequence
from dataclasses import dataclass, fields
from typing import TYPE_CHECKING, Any

import numpy as np

from . import _context
from ._params import has_surrogates

if TYPE_CHECKING:
    from ._session import Session

__all__ = [
    "LOG_LEVELS",
    "PALETTES",
    "ChannelError",
    "LimitError",
    "Limits",
    "clean_text",
    "grid",
    "log",
    "metric",
    "network",
    "points",
    "to_json_value",
    "value",
]

PALETTES = ("viridis", "magma", "inferno", "plasma", "cividis", "turbo", "gray", "coolwarm", "bearing")
LOG_LEVELS = ("debug", "info", "warn", "error")
MAX_NAME_LENGTH = 80
# The channels that are pictures in coordinates, which others can be layered on.
SPATIAL = ("points", "network", "grid", "shapes")


class ChannelError(ValueError):
    """A channel was called with data it can't show."""


class LimitError(ChannelError):
    """A run went over one of its output limits (see Limits)."""


@dataclass(frozen=True)
class Limits:
    """Caps that keep one run's output bounded (per channel per frame unless noted)."""

    max_channels: int = 64  # per run
    max_points: int = 250_000
    max_nodes: int = 100_000
    max_edges: int = 500_000
    max_grid_cells: int = 4_000_000
    max_bars: int = 1_000
    max_shapes: int = 20_000
    max_shape_points: int = 250_000  # in the lines and outlines of all of them
    max_text_chars: int = 200_000  # labels and per-item CSS colors
    max_value_bytes: int = 100_000
    max_metric_rows: int = 5_000_000  # per run
    max_measured: int = 5_000  # measured values per run (they travel with the channel index)
    max_log_entries: int = 10_000  # per run
    max_log_chars: int = 2_000  # per entry
    max_recording_bytes: int = 256_000_000  # per run: arrays, texts and values of the recorded frames

    @classmethod
    def of(cls, limits: Limits | Mapping[str, Any] | None) -> Limits:
        """Limits from None (the defaults), a Limits, or a mapping of some of its fields (e.g. from JSON)."""
        if limits is None:
            return cls()
        if isinstance(limits, cls):
            return limits
        if isinstance(limits, Mapping):
            known = {f.name for f in fields(cls)}
            unknown = sorted(set(limits) - known)
            if unknown:
                raise ValueError(f"unknown limit(s) {', '.join(unknown)} (limits: {', '.join(sorted(known))})")
            for key, item in limits.items():
                if not isinstance(item, int) or isinstance(item, bool) or item < 0:
                    raise ValueError(f"limit {key} must be a whole number of at least 0, got {item!r}")
            return cls(**limits)
        raise TypeError(f"limits must be a chaox.Limits or a mapping, got {type(limits).__name__}")


def _session(call: str) -> Session:
    session = _context._running
    if session is None:
        if _context._loading is not None:
            raise ChannelError(f"{call}() can only be called from setup() or step(), not at the top level")
        raise ChannelError(f"{call}() can only be called while a simulation runs (from setup() or step())")
    return session


def clean_text(text: str) -> str:
    """Text that can be stored: lone surrogates (invalid Unicode, e.g. from bad bytes) become \\udc80 escapes."""
    if has_surrogates(text):
        return text.encode("utf-8", "backslashreplace").decode("utf-8")
    return text


def _label(text: Any, what: str, limit: int = MAX_NAME_LENGTH) -> str:
    """A name, group or unit: non-empty, short, valid Unicode text."""
    if type(text) is not str or not text.strip() or len(text) > limit:
        raise ChannelError(f"{what} must be non-empty text of at most {limit} characters, got {text!r}")
    if has_surrogates(text):
        raise ChannelError(f"{what} must be valid Unicode text, got {text!r}")
    return text


def _name(name: Any, call: str) -> str:
    return _label(name, f"{call}() name")


def _real(value: Any, what: str) -> float:
    if type(value) is float:
        return value
    if isinstance(value, np.ndarray) and value.size == 1:
        value = value.reshape(()).item()
    if isinstance(value, np.generic):
        value = value.item()
    if isinstance(value, (bool, int, float)):
        try:
            return float(value)
        except OverflowError:  # an int too large for a float
            raise ChannelError(f"{what} is too large a number") from None
    if isinstance(value, (str, bytes, list, tuple, dict, set, np.ndarray)):
        shape = f" of shape {np.shape(value)}" if isinstance(value, (list, tuple, np.ndarray)) else ""
        raise ChannelError(f"{what} must be a single number, got {type(value).__name__}{shape}")
    try:
        return float(value)  # Decimal, Fraction and other real numbers
    except (TypeError, ValueError, OverflowError):
        raise ChannelError(f"{what} must be a single number, got {type(value).__name__}") from None


def _finite(value: Any, what: str) -> float:
    """A single finite number: NaN and infinity have no meaning as a size, a color or a scale bound."""
    v = _real(value, what)
    if not math.isfinite(v):
        raise ChannelError(f"{what} must be a finite number, got {v}")
    return v


def _array(data: Any, what: str, dtype: Any) -> np.ndarray:
    """A copy of the data as a numpy array of dtype: the run keeps it, so later changes to data don't leak in."""
    try:
        return np.array(data, dtype=dtype)
    except (TypeError, ValueError, OverflowError):
        raise ChannelError(f"{what} must be numbers (a list or numpy array)") from None


def _bounds(bounds: Any, call: str) -> list[float] | None:
    if bounds is None:
        return None
    try:
        b = [float(x) for x in bounds]
    except (TypeError, ValueError):
        raise ChannelError(f"{call} bounds must be (xmin, ymin, xmax, ymax)") from None
    if len(b) != 4 or not all(math.isfinite(x) for x in b) or not (b[0] < b[2] and b[1] < b[3]):
        raise ChannelError(
            f"{call} bounds must be (xmin, ymin, xmax, ymax) with xmin < xmax and ymin < ymax, got {bounds!r}"
        )
    return b


def _texts(data: Any, n: int, what: str, limits: Limits) -> list[str]:
    if isinstance(data, str):
        raise ChannelError(f"{what} must be a list with one text per item, got the text {data[:40]!r}")
    try:
        items = [clean_text(str(x)) for x in (data.tolist() if isinstance(data, np.ndarray) else data)]
    except TypeError:
        raise ChannelError(f"{what} must be a list with one text per item, got {type(data).__name__}") from None
    if len(items) != n:
        raise ChannelError(f"{what} must have one entry per item ({n}), got {len(items)}")
    if sum(len(s) for s in items) > limits.max_text_chars:
        raise LimitError(
            f"{what} have more than {limits.max_text_chars} characters in one frame; "
            "for many items, pass numbers and let a palette color them"
        )
    return items


def _per_item(data: Any, n: int, what: str, limits: Limits, allow_text: bool) -> Any:
    """A per-item attribute: None, one value for all, or one value per item (numbers, or CSS colors as text)."""
    if data is None:
        return None
    if isinstance(data, str):
        if not allow_text:
            raise ChannelError(f"{what} must be numbers, got text {data!r}")
        if len(data) > 64:
            raise ChannelError(f"{what} must be a color name or code such as 'tomato' or '#4c78a8'")
        return clean_text(data)
    if isinstance(data, (int, float, np.number, np.bool_)):
        return _finite(data, what)
    arr = np.asarray(data)
    if arr.dtype.kind in "USO":
        if not allow_text:
            raise ChannelError(f"{what} must be numbers")
        if arr.ndim != 1:
            raise ChannelError(f"{what} must be one color per item, got shape {arr.shape}")
        return _texts(arr, n, what, limits)
    arr = _array(arr, what, np.float32)
    if arr.ndim != 1 or arr.shape[0] != n:
        raise ChannelError(f"{what} must be a number or one number per item ({n}), got shape {arr.shape}")
    return arr


def _scale(payload: dict[str, Any], palette: Any, vmin: Any, vmax: Any, call: str) -> None:
    """palette, vmin and vmax for numeric colors (left out for CSS colors, which they don't affect)."""
    if palette not in PALETTES:
        raise ChannelError(f"{call} palette must be one of {', '.join(PALETTES)}, got {palette!r}")
    lo = None if vmin is None else _finite(vmin, f"{call} vmin")
    hi = None if vmax is None else _finite(vmax, f"{call} vmax")
    if lo is not None and hi is not None and not lo < hi:
        raise ChannelError(f"{call} vmin must be less than vmax, got {lo} and {hi}")
    color = payload.get("color")
    if isinstance(color, (float, np.ndarray)):
        payload["palette"] = palette
        if lo is not None:
            payload["vmin"] = lo
        if hi is not None:
            payload["vmax"] = hi


def _layer(session: Session, name: str, layer_on: Any, bounds: list[float] | None, call: str) -> list[float] | None:
    """The bounds of a channel that may lie on another: given none, it takes those of the channel under it."""
    if name in session._items and layer_on != session._items[name].get("layer_on"):
        raise ChannelError(f"{call} layer_on must stay the same for a channel")
    if layer_on is None:
        return bounds
    _label(layer_on, f"{call} layer_on")
    if layer_on == name or session._kinds.get(layer_on) not in SPATIAL:
        raise ChannelError(f"{call} layer_on must name an earlier points, network, grid or shapes channel")
    if session._items[layer_on].get("layer_on") is not None:
        raise ChannelError(f"{call} layer_on must name a base layer: {layer_on!r} lies on another channel itself")
    base = session._worlds.get(layer_on)
    if base is None:
        raise ChannelError(f"{call} layer_on needs {layer_on!r} to have bounds=, and positions if it is a network")
    if bounds is not None and bounds != base:
        raise ChannelError(f"{call} has other bounds than {layer_on!r}, which it lies on; leave them out")
    return base


def _axis_labels(payload: dict[str, Any], call: str, **labels: Any) -> None:
    """What the axes measure: ``x_label`` and ``y_label``."""
    for key, label in labels.items():
        if label is not None:
            payload[key] = _label(label, f"{call} {key}")


def _states(payload: dict[str, Any], key: str, given: Any, states: Any, call: str, what: str) -> None:
    """Named states: ``payload[key]``, made from ``given``, holds whole numbers that index their names and colors."""
    if not isinstance(states, Mapping) or not 1 <= len(states) <= 32:
        raise ChannelError(f"{call} states must map 1 to 32 names to hex colors")
    names = [_label(k, f"{call} state name", 48) for k in states]
    colors = list(states.values())
    if not all(isinstance(c, str) and re.fullmatch("#[0-9a-fA-F]{6}", c) for c in colors):
        raise ChannelError(f"{call} states must use #RRGGBB colors")
    # As given: a fractional state can round to an integer (or -0) on conversion to the wire's float32.
    arr = np.asarray(given)
    if (
        payload.get(key) is None
        or arr.dtype.kind not in "biuf"
        or not ((arr >= 0) & (arr < len(states))).all()
        or (arr.dtype.kind == "f" and not (arr == np.floor(arr)).all())
    ):
        raise ChannelError(f"{call} states require {what} from 0 to {len(states) - 1}")
    payload["states"] = names
    payload["state_colors"] = colors


def metric(name: str, value: float | None, *, group: str | None = None, unit: str | None = None) -> None:
    """Record one number for this step, drawn as a line over time.

    Metrics with the same ``group`` share a chart: ``cx.metric("infected", i, group="SIR")``. A second call
    with the same name in one step replaces the first. NaN, infinity and None are recorded as missing.
    """
    session = _context._running
    if session is None:
        session = _session("cx.metric")
    if type(name) is not str or session._kinds.get(name) != "metric":
        name = _name(name, "cx.metric")
    v = None if value is None else _real(value, f"cx.metric({name!r}) value")
    if group is not None:
        _label(group, "cx.metric() group")
    if unit is not None:
        _label(unit, "cx.metric() unit", 32)
    session._metric(name, v if v is None or math.isfinite(v) else None, group, unit)


def points(
    name: str,
    xy: Any,
    *,
    color: Any = None,
    size: Any = None,
    label: Any = None,
    bounds: Sequence[float] | None = None,
    trail: int = 0,
    ids: Any = None,
    heading: Any = None,
    sight: float | None = None,
    wrap: bool = False,
    glyph: str | None = None,
    layer_on: str | None = None,
    x_label: str | None = None,
    y_label: str | None = None,
    palette: str = "viridis",
    vmin: float | None = None,
    vmax: float | None = None,
    states: Mapping[str, str] | None = None,
) -> None:
    """Show points in 2D: ``cx.points("flock", positions, color=speeds, bounds=(0, 0, 100, 100))``.

    ``xy`` is an (n, 2) array of x, y (or one (x, y) pair). ``color`` is one CSS color for all, one per point
    (CSS colors as text), or numbers mapped through ``palette`` (scaled by vmin/vmax, else by the data).
    When colors mean something, name them: ``states={"Healthy": "#4c78a8", "Sick": "#e45756"}`` draws a key, and
    ``color`` is then each point's state, counted from 0. ``size`` is a radius in pixels or one per point.
    ``trail`` draws each point's last few positions. ``ids`` are unique integer identities that persist across
    reordered frames. ``heading`` is the direction in radians from +x. ``sight`` is an inspection radius in world
    units, with periodic boundaries for ``wrap=True``. ``glyph`` can be "person" or "station" instead of a dot.
    ``layer_on`` draws them over an earlier channel, in its bounds. ``x_label`` and ``y_label`` make a scatter plot of
    two quantities: axes with numbers, each with a scale of its own.
    """
    session = _session("cx.points")
    name = _name(name, "cx.points")
    call = f"cx.points({name!r})"
    limits = session.limits
    arr = _array(xy, f"{call} xy", np.float32)
    if arr.shape == (2,):
        arr = arr.reshape(1, 2)
    elif arr.size == 0:
        arr = arr.reshape(0, 2)
    if arr.ndim != 2 or arr.shape[1] != 2:
        raise ChannelError(f"{call} xy must be an (n, 2) array of x, y, got shape {arr.shape}")
    n = arr.shape[0]
    if n > limits.max_points:
        raise LimitError(f"{call} has {n} points; the limit is {limits.max_points} per channel")
    if not isinstance(trail, (int, np.integer)) or isinstance(trail, bool) or not 0 <= trail <= 1000:
        raise ChannelError(f"{call} trail must be a whole number from 0 to 1000, got {trail!r}")
    payload: dict[str, Any] = {"kind": "points", "xy": arr}
    for key, data, text in (("color", color, True), ("size", size, False)):
        attr = _per_item(data, n, f"{call} {key}", limits, text)
        if attr is not None:
            payload[key] = attr
    if states is None:
        _scale(payload, palette, vmin, vmax, call)
    else:
        _states(payload, "color", color, states, call, "integer colors")
    if label is not None:
        if isinstance(label, str):
            payload["label"] = clean_text(label[:200])
        else:
            payload["label"] = _texts(label, n, f"{call} labels", limits)
    if trail:
        payload["trail"] = int(trail)
    b = _layer(session, name, layer_on, _bounds(bounds, call), call)
    if b is not None:
        payload["bounds"] = b
    _axis_labels(payload, call, x_label=x_label, y_label=y_label)
    if layer_on is not None and (x_label is not None or y_label is not None):
        raise ChannelError(f"{call} has the axes of {layer_on!r}, which it lies on; give the labels there")
    if ids is not None:
        raw = np.asarray(ids)
        if raw.shape != (n,) or (
            n and (raw.dtype.kind not in "iu" or int(raw.min()) < -(2**31) or int(raw.max()) >= 2**31)
        ):
            raise ChannelError(f"{call} ids must give one 32-bit integer per point")
        keys = raw.astype(np.int32)
        if np.unique(keys).size != n:
            raise ChannelError(f"{call} ids must be unique")
        payload["ids"] = keys
    if heading is not None:
        angles = _per_item(heading, n, f"{call} heading", limits, False)
        if not np.isfinite(angles).all():
            raise ChannelError(f"{call} heading must be finite radians")
        payload["heading"] = angles
    if glyph is not None:
        if glyph not in ("person", "station") or heading is not None:
            raise ChannelError(f"{call} glyph must be 'person' or 'station', without heading")
        payload["glyph"] = glyph
    if sight is not None:
        radius = _finite(sight, f"{call} sight")
        if radius <= 0:
            raise ChannelError(f"{call} sight must be positive")
        payload["sight"] = radius
    if not isinstance(wrap, bool) or (wrap and b is None):
        raise ChannelError(f"{call} wrap must be a boolean and wrap=True requires bounds")
    if wrap:
        payload["wrap"] = True
    session._emit(name, "points", payload)
    if layer_on is not None:
        session._items[name]["layer_on"] = layer_on


def network(
    name: str,
    graph: Any = None,
    *,
    edges: Any = None,
    nodes: int | None = None,
    pos: Any = None,
    color: Any = None,
    size: Any = None,
    labels: Any = None,
    bounds: Sequence[float] | None = None,
    palette: str = "viridis",
    vmin: float | None = None,
    vmax: float | None = None,
    states: Mapping[str, str] | None = None,
) -> None:
    """Show a graph: ``cx.network("contacts", G, color=node_colors)`` with a networkx graph, or
    ``cx.network("roads", edges=pairs, nodes=n)`` with an (m, 2) array of node indices.

    ``pos`` gives node positions, as an (n, 2) array or a {node: (x, y)} dict such as networkx layouts return;
    without it the player lays the graph out itself. ``color``, ``size`` and ``states`` work as in cx.points(), in
    the order of ``graph.nodes``.
    """
    session = _session("cx.network")
    name = _name(name, "cx.network")
    call = f"cx.network({name!r})"
    limits = session.limits
    directed = False
    node_ids: list[Any] | None = None
    if graph is not None:
        if edges is not None or nodes is not None:
            raise ChannelError(f"{call}: give a graph, or edges= and nodes=, not both")
        if not (hasattr(graph, "nodes") and hasattr(graph, "edges")):
            raise ChannelError(f"{call} graph must be a networkx graph (or pass edges= and nodes=)")
        node_ids = list(graph.nodes)
        n = len(node_ids)
        if n > limits.max_nodes:
            raise LimitError(f"{call} has {n} nodes; the limit is {limits.max_nodes}")
        index = {node: i for i, node in enumerate(node_ids)}
        edge_arr = np.array([(index[e[0]], index[e[1]]) for e in graph.edges], dtype=np.int32).reshape(-1, 2)
        directed = bool(getattr(graph, "is_directed", lambda: False)())
    else:
        if edges is None:
            raise ChannelError(f"{call} needs a graph, or edges= (an (m, 2) array of node indices)")
        edge_arr = _array(edges, f"{call} edges", np.int64)
        if edge_arr.size == 0:
            edge_arr = edge_arr.reshape(0, 2)
        if edge_arr.ndim != 2 or edge_arr.shape[1] != 2:
            raise ChannelError(f"{call} edges must be an (m, 2) array of node indices, got shape {edge_arr.shape}")
        if nodes is None:
            n = int(edge_arr.max()) + 1 if edge_arr.size else 0
            if pos is not None and not isinstance(pos, dict):
                n = max(n, len(pos))
        else:
            if not isinstance(nodes, (int, np.integer)) or isinstance(nodes, bool) or nodes < 0:
                raise ChannelError(f"{call} nodes must be the number of nodes, got {nodes!r}")
            n = int(nodes)
        if n > limits.max_nodes:
            raise LimitError(f"{call} has {n} nodes; the limit is {limits.max_nodes}")
        if edge_arr.size and (edge_arr.min() < 0 or edge_arr.max() >= n):
            raise ChannelError(f"{call} edges must refer to nodes 0..{n - 1}")
        edge_arr = edge_arr.astype(np.int32)
    if edge_arr.shape[0] > limits.max_edges:
        raise LimitError(f"{call} has {edge_arr.shape[0]} edges; the limit is {limits.max_edges}")
    payload: dict[str, Any] = {"kind": "network", "nodes": n, "edges": edge_arr}
    if directed:
        payload["directed"] = True
    if pos is not None:
        if isinstance(pos, dict):
            if node_ids is None:
                node_ids = list(range(n))
            try:
                pos_arr = _array([pos[node] for node in node_ids], f"{call} pos", np.float32)
            except KeyError as exc:
                raise ChannelError(f"{call} pos has no position for node {exc.args[0]!r}") from None
        else:
            pos_arr = _array(pos, f"{call} pos", np.float32)
        if pos_arr.size == 0 and n == 0:
            pos_arr = pos_arr.reshape(0, 2)
        if pos_arr.shape != (n, 2):
            raise ChannelError(f"{call} pos must give (x, y) for each of the {n} nodes, got shape {pos_arr.shape}")
        payload["pos"] = pos_arr
    for key, data, text in (("color", color, True), ("size", size, False)):
        attr = _per_item(data, n, f"{call} {key}", limits, text)
        if attr is not None:
            payload[key] = attr
    if states is None:
        _scale(payload, palette, vmin, vmax, call)
    else:
        _states(payload, "color", color, states, call, "integer colors")
    if labels is not None:
        payload["labels"] = _texts(labels, n, f"{call} labels", limits)
    elif node_ids is not None and n <= 500 and all(isinstance(node, (str, int)) for node in node_ids):
        payload["labels"] = [str(node) for node in node_ids]
    b = _bounds(bounds, call)
    if b is not None:
        payload["bounds"] = b
    session._emit(name, "network", payload)


def grid(
    name: str,
    values: Any,
    *,
    bounds: Sequence[float] | None = None,
    vmin: float | None = None,
    vmax: float | None = None,
    palette: str = "viridis",
    states: Mapping[str, str] | None = None,
) -> None:
    """Show a 2D array as a heatmap: ``cx.grid("temperature", T, vmin=0, vmax=100, palette="magma")``.

    ``values[row, col]``: row 0 is drawn at the bottom (y = ymin). Without vmin/vmax the colors scale to the
    data. For discrete states, pass an ordered mapping of state names to hex colors, indexed from 0.
    """
    session = _session("cx.grid")
    name = _name(name, "cx.grid")
    call = f"cx.grid({name!r})"
    arr = _array(values, f"{call} values", np.float32)
    if arr.ndim != 2 or 0 in arr.shape:
        raise ChannelError(f"{call} values must be a non-empty 2D array, got shape {arr.shape}")
    if arr.size > session.limits.max_grid_cells:
        raise LimitError(f"{call} has {arr.size} cells; the limit is {session.limits.max_grid_cells}")
    if palette not in PALETTES:
        raise ChannelError(f"{call} palette must be one of {', '.join(PALETTES)}, got {palette!r}")
    payload: dict[str, Any] = {"kind": "grid", "values": arr, "palette": palette}
    if vmin is not None:
        payload["vmin"] = _finite(vmin, f"{call} vmin")
    if vmax is not None:
        payload["vmax"] = _finite(vmax, f"{call} vmax")
    if vmin is not None and vmax is not None and not payload["vmin"] < payload["vmax"]:
        raise ChannelError(f"{call} vmin must be less than vmax")
    b = _bounds(bounds, call)
    if b is not None:
        payload["bounds"] = b
    if states is not None:
        _states(payload, "values", values, states, call, "integer cell values")
    session._emit(name, "grid", payload)


def log(message: Any, level: str = "info") -> None:
    """Write a line to the run's log. ``print()`` works too (as level info)."""
    session = _session("cx.log")
    if level not in LOG_LEVELS:
        raise ChannelError(f"cx.log() level must be one of {', '.join(LOG_LEVELS)}, got {level!r}")
    session._log(level, str(message))


def to_json_value(obj: Any, what: str, depth: int = 0) -> Any:
    """Plain JSON from numbers, text, lists, dicts and numpy values.

    NaN and infinity become None, integers beyond 64 bits become floats, and invalid Unicode in text is
    escaped, so the result can always be stored.
    """
    if depth > 20:
        raise ChannelError(f"{what} is nested too deeply")
    if obj is None or isinstance(obj, bool):
        return obj
    if isinstance(obj, str):
        return clean_text(obj)
    if isinstance(obj, np.generic):
        obj = obj.item()
        if isinstance(obj, (bool, str)):
            return obj if isinstance(obj, bool) else clean_text(obj)
    if isinstance(obj, int):
        if -(2**63) <= obj < 2**63:
            return obj
        try:
            obj = float(obj)
        except OverflowError:
            return None
    if isinstance(obj, float):
        return obj if math.isfinite(obj) else None
    if isinstance(obj, np.ndarray):
        if obj.size > 10_000:
            raise ChannelError(f"{what} has an array of {obj.size} items; use cx.points(), cx.grid() or a metric")
        return to_json_value(obj.tolist(), what, depth + 1)
    if isinstance(obj, Mapping):
        out = {}
        for key, item in obj.items():
            if isinstance(key, np.generic):
                key = key.item()
            if not isinstance(key, (str, int, float, bool)) and key is not None:
                raise ChannelError(f"{what} has a dict key {key!r}; keys must be text or numbers")
            try:
                text = clean_text(str(key))
            except ValueError:  # an int key too long to print
                raise ChannelError(f"{what} has a dict key that is too large a number") from None
            out[text] = to_json_value(item, what, depth + 1)
        return out
    if isinstance(obj, (list, tuple)):
        return [to_json_value(item, what, depth + 1) for item in obj]
    if isinstance(obj, (set, frozenset)):
        items = [to_json_value(item, what, depth + 1) for item in obj]
        try:
            return sorted(items)  # sets have no order; sorting keeps the output deterministic
        except TypeError:
            return items
    raise ChannelError(f"{what} contains a {type(obj).__name__}, which isn't JSON (use numbers, text, lists and dicts)")


def value(name: str, obj: Any) -> None:
    """Show any JSON-like value (numbers, text, lists, dicts), e.g. a card of current statistics."""
    session = _session("cx.value")
    name = _name(name, "cx.value")
    data = to_json_value(obj, f"cx.value({name!r})")
    size = len(json.dumps(data, ensure_ascii=False, separators=(",", ":")).encode())
    if size > session.limits.max_value_bytes:
        raise LimitError(f"cx.value({name!r}) is {size} bytes as JSON; the limit is {session.limits.max_value_bytes}")
    session._emit(name, "value", {"kind": "value", "value": data})
