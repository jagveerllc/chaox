"""cx.bars() and cx.histogram(): how many, or how much, of each kind."""

from __future__ import annotations

import math
from collections.abc import Mapping, Sequence
from typing import TYPE_CHECKING, Any

import numpy as np

from ._channels import ChannelError, LimitError, _array, _axis_labels, _finite, _name, _per_item, _session, _texts

if TYPE_CHECKING:
    from ._session import Session

__all__ = ["Bins", "bars", "histogram"]

# Numbers a recording can't keep (it has 32-bit floats) are left out of a histogram, like NaN and infinity.
MAX_VALUE = 1e38


class Bins:
    """The bins of a histogram without ``range=``. They fit every value shown so far, so they change only when one
    doesn't fit, and then make room for more: the picture seldom moves while the simulation runs."""

    def __init__(self) -> None:
        self._low = math.inf
        self._high = -math.inf
        self._whole = True
        self._asked = 0
        self._edges: np.ndarray | None = None

    def fit(self, data: np.ndarray, bins: int, whole: bool) -> np.ndarray:
        """Edges at round numbers for about ``bins`` bins. ``whole`` numbers are in the middle of theirs."""
        whole = self._whole and (whole or not data.size)
        low, high = (float(data.min()), float(data.max())) if data.size else (self._low, self._high)
        if self._edges is None:
            self._low, self._high = low, high
        elif low < self._edges[0] or high > self._edges[-1]:
            room = (max(high, self._high) - min(low, self._low)) / 4
            if high > self._edges[-1]:
                self._high = high + room
            if low < self._edges[0]:
                self._low = low - room if low < 0 else max(0.0, low - room)
        elif (bins, whole) == (self._asked, self._whole):
            return self._edges
        if self._low > self._high:  # nothing to count yet
            return np.arange(bins + 1) / bins
        self._whole, self._asked = whole, bins
        self._edges = _round_edges(self._low, self._high, bins, whole)
        return self._edges


def _round_edges(low: float, high: float, bins: int, whole: bool) -> np.ndarray:
    if low == high:
        around = abs(low) / 2 or 1.0
        low, high = low - around, high + around
    # At least a few steps of the 32-bit floats that a recording keeps.
    least = 1.0 if whole else 4 * float(np.spacing(np.float32(max(abs(low), abs(high)))))
    width = max((high - low) / bins, least)
    exponent = math.floor(math.log10(width))
    digit = next(d for d in (1, 2, 5, 10) if d * 10.0**exponent >= width * (1 - 1e-9))
    offset = 0.5 if whole else 0.0
    # Whole numbers times or divided by a power of ten, so an edge at 0.7 is exactly the 0.7 of the data.
    scale = 10 ** abs(exponent)
    size = digit * scale if exponent >= 0 else digit / scale
    first = math.floor((low + offset) / size + 1e-9)
    last = max(
        first + 1, math.ceil((high + offset) / size - 1e-9) if not whole else math.floor((high + offset) / size) + 1
    )
    steps = np.arange(first, last + 1, dtype=np.float64) * digit
    return (steps * scale if exponent >= 0 else steps / scale) - offset


def _edges(edges: Any, what: str) -> np.ndarray:
    arr = _array(edges, what, np.float64)
    if arr.ndim != 1 or arr.size < 2 or not (np.diff(arr.astype(np.float32)) > 0).all() or not np.isfinite(arr).all():
        raise ChannelError(f"{what} must be at least two numbers, each larger than the one before")
    return arr


def _too_many(call: str, n: int, session: Session) -> None:
    if n > session.limits.max_bars:
        raise LimitError(f"{call} has {n} bars; the limit is {session.limits.max_bars} per channel")


def _emit(session: Session, call: str, name: str, payload: dict[str, Any], **options: Any) -> None:
    """Adds what bars and histograms have in common, and emits the channel."""
    for key in ("vmin", "vmax"):
        if options.get(key) is not None:
            payload[key] = _finite(options[key], f"{call} {key}")
    if "vmin" in payload and "vmax" in payload and not payload["vmin"] < payload["vmax"]:
        raise ChannelError(f"{call} vmin must be less than vmax, got {payload['vmin']} and {payload['vmax']}")
    _axis_labels(payload, call, x_label=options["x_label"], y_label=options["y_label"])
    session._emit(name, "bars", payload, call)


def bars(
    name: str,
    values: Any,
    *,
    labels: Any = None,
    edges: Any = None,
    color: str | Sequence[str] | None = None,
    vmin: float | None = None,
    vmax: float | None = None,
    x_label: str | None = None,
    y_label: str | None = None,
) -> None:
    """Show one bar per number: ``cx.bars("votes", [12, 7, 3], labels=["Red", "Blue", "Green"])``.

    ``values`` can also be a dict of labels and numbers. Without ``labels`` the bars are numbered from 0. Bars that
    each cover a range of numbers, such as an age group, take ``edges`` instead: one more than there are bars. ``color``
    is one CSS color, or one per bar. The bars start at 0, and the axis fits the frame's bars unless ``vmin`` and
    ``vmax`` fix it. To count how often values occur, use cx.histogram().
    """
    session = _session("cx.bars")
    name = _name(name, "cx.bars")
    call = f"cx.bars({name!r})"
    if isinstance(values, Mapping):
        if labels is not None or edges is not None:
            raise ChannelError(f"{call}: a dict has its own labels; leave out labels= and edges=")
        labels, values = list(values.keys()), list(values.values())
    arr = _array(values, f"{call} values", np.float32)
    if arr.ndim != 1:
        raise ChannelError(f"{call} values must be a list with one number per bar, got shape {arr.shape}")
    n = arr.shape[0]
    _too_many(call, n, session)
    arr[~np.isfinite(arr)] = np.nan
    payload: dict[str, Any] = {"kind": "bars", "values": arr}
    if labels is not None and edges is not None:
        raise ChannelError(f"{call}: give labels= or edges=, not both")
    if labels is not None:
        payload["labels"] = _texts(labels, n, f"{call} labels", session.limits)
    if edges is not None:
        payload["edges"] = _edges(edges, f"{call} edges").astype(np.float32)
        if len(payload["edges"]) != n + 1:
            raise ChannelError(f"{call} edges must have {n + 1} numbers for {n} bars, got {len(payload['edges'])}")
    if color is not None:
        attr = _per_item(color, n, f"{call} color", session.limits, True)
        if not isinstance(attr, (str, list)):
            raise ChannelError(f"{call} color must be a CSS color such as 'tomato', or a list with one per bar")
        payload["color"] = attr
    _emit(session, call, name, payload, vmin=vmin, vmax=vmax, x_label=x_label, y_label=y_label)


def histogram(
    name: str,
    values: Any,
    *,
    bins: int | Sequence[float] = 20,
    range: tuple[float, float] | None = None,
    color: str | None = None,
    vmax: float | None = None,
    x_label: str | None = None,
    y_label: str | None = None,
) -> None:
    """Count how often values occur, as bars: ``cx.histogram("wealth", sim.wealth, x_label="coins")``.

    ``bins`` is about how many bars there are. Their edges are round numbers that fit every value shown so far, so the
    range changes only when a value doesn't fit. ``range=(low, high)`` fixes it, with exactly ``bins`` bars, and the
    panel says how many values are outside. ``bins`` can also be the edges themselves. NaN and infinity aren't counted.
    ``color`` is one CSS color, and ``vmax`` fixes the top of the axis.
    """
    session = _session("cx.histogram")
    name = _name(name, "cx.histogram")
    call = f"cx.histogram({name!r})"
    whole = np.asarray(values).dtype.kind in "biu"
    data = _array(values, f"{call} values", np.float64).ravel()
    data = data[np.abs(data) <= MAX_VALUE]
    if isinstance(bins, (int, np.integer)) and not isinstance(bins, bool):
        if bins < 1:
            raise ChannelError(f"{call} bins must be at least 1, got {bins}")
        _too_many(call, int(bins), session)
        if range is None:
            edges = session._bins.setdefault(name, Bins()).fit(data, int(bins), whole)
        else:
            what = f"{call} range must be (low, high) with low < high, got {range!r}"
            try:
                low, high = (float(x) for x in range)
            except (TypeError, ValueError):
                raise ChannelError(what) from None
            if not (math.isfinite(low) and math.isfinite(high) and low < high):
                raise ChannelError(what)
            edges = low + (high - low) * np.arange(bins + 1) / bins
            edges[-1] = high
            edges = _edges(edges, f"{call} range's bins")
    else:
        if range is not None:
            raise ChannelError(f"{call}: bins= gives the edges already; leave out range=")
        edges = _edges(bins, f"{call} bins")
        _too_many(call, len(edges) - 1, session)
    if color is not None and not isinstance(color, str):
        raise ChannelError(f"{call} color must be one CSS color such as 'tomato'")
    counts = np.histogram(data, edges)[0]
    payload: dict[str, Any] = {
        "kind": "bars",
        "values": counts.astype(np.float32),
        "edges": edges.astype(np.float32),
        "outside": int(data.size - counts.sum()),
    }
    if color is not None:
        payload["color"] = _per_item(color, len(counts), f"{call} color", session.limits, True)
    _emit(session, call, name, payload, vmax=vmax, x_label=x_label, y_label=y_label)
