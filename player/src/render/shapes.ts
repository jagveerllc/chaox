/**
 * Drawing cx.shapes on a 2D canvas: lines, arrows and areas in the picture's coordinates. Every shape is one or more
 * parts (the outlines and holes of an area, or the lines of a multi-line), and later shapes lie on earlier ones.
 */

import type { ResolvedColors } from '../color';
import type { ShapesPayload } from '../types';
import type { CanvasTheme } from './theme';
import type { Transform } from './viewport';

/** How a part is drawn: the third number of each row in `parts`. */
export const LINE = 0;
export const ARROW = 1;
export const AREA = 2;

/** The width of lines, in pixels, when none is given. */
const LINE_WIDTH = 2;
/** How near a line a tap selects it, in pixels. */
const REACH = 8;
/** Points nearer to the last one than this many pixels are left out: detailed maps draw many times faster. */
const DETAIL = 0.4;
/** The width of a character of a label (10 px, monospaced). */
const CHARACTER = 6;

/** The first and last part of each shape, one after the other; shapes without parts are left out. */
function* shapesOf(payload: ShapesPayload): Generator<[shape: number, from: number, to: number]> {
  const parts = payload.parts.data;
  const count = parts.length / 3;
  for (let from = 0, to = 0; from < count; from = to) {
    const shape = parts[from * 3]!;
    while (to < count && parts[to * 3] === shape) to++;
    yield [shape, from, to];
  }
}

/** The points of a part: the first one, and the one after its last. */
function pointsOf(payload: ShapesPayload, part: number): [number, number] {
  const parts = payload.parts.data;
  const next = part * 3 + 4;
  return [parts[part * 3 + 1]!, next < parts.length ? parts[next]! : payload.xy.shape[0]!];
}

/** Adds a part's outline or line to the current path; `end` replaces its last point. */
function trace(
  c: CanvasRenderingContext2D,
  payload: ShapesPayload,
  part: number,
  t: Transform,
  end?: [number, number],
): void {
  const xy = payload.xy.data;
  const [from, to] = pointsOf(payload, part);
  let x = xy[from * 2]! * t.ax + t.bx;
  let y = xy[from * 2 + 1]! * t.ay + t.by;
  c.moveTo(x, y);
  for (let i = from + 1; i < to; i++) {
    const last = i === to - 1;
    const px = last && end ? end[0] : xy[i * 2]! * t.ax + t.bx;
    const py = last && end ? end[1] : xy[i * 2 + 1]! * t.ay + t.by;
    if (!last && Math.abs(px - x) + Math.abs(py - y) < DETAIL) continue;
    c.lineTo(px, py);
    x = px;
    y = py;
  }
  if (payload.parts.data[part * 3 + 2] === AREA) c.closePath();
}

/** The corners of an arrow's head and where its line ends, or null when all its points are in one place. */
function arrowHead(payload: ShapesPayload, part: number, t: Transform, width: number): [number, number][] | null {
  const xy = payload.xy.data;
  const [from, to] = pointsOf(payload, part);
  const x = xy[(to - 1) * 2]! * t.ax + t.bx;
  const y = xy[(to - 1) * 2 + 1]! * t.ay + t.by;
  for (let i = to - 2; i >= from; i--) {
    const dx = x - (xy[i * 2]! * t.ax + t.bx);
    const dy = y - (xy[i * 2 + 1]! * t.ay + t.by);
    const length = Math.hypot(dx, dy);
    if (!(length > 1)) continue;
    // A short arrow has a small head.
    const size = Math.min(4 + width * 3, i === from ? length : Infinity);
    const ux = (dx / length) * size;
    const uy = (dy / length) * size;
    return [
      [x, y],
      [x - ux - uy * 0.45, y - uy + ux * 0.45],
      [x - ux * 0.8, y - uy * 0.8],
      [x - ux + uy * 0.45, y - uy - ux * 0.45],
    ];
  }
  return null;
}

/** Draws every shape. Without `colors` they are gray: the background of what else the picture shows. */
export function drawShapes(
  c: CanvasRenderingContext2D,
  payload: ShapesPayload,
  t: Transform,
  colors: ResolvedColors | null,
  theme: CanvasTheme,
): void {
  const { width } = payload;
  const kinds = payload.parts.data;
  // A hair of the background keeps neighbors of the same color apart; among many small areas it would hide them.
  const gap = payload.shapes > 500 ? 0.35 : 0.75;
  c.lineJoin = 'round';
  c.lineCap = 'round';
  for (const [shape, from, to] of shapesOf(payload)) {
    const color = colors ? colors.css[colors.index ? colors.index[shape]! : 0]! : null;
    const given = typeof width === 'number' ? width : width?.data[shape];
    let areas = false;
    let lines = false;
    c.beginPath();
    for (let part = from; part < to; part++) {
      if (kinds[part * 3 + 2] !== AREA) lines = true;
      else {
        areas = true;
        trace(c, payload, part, t);
      }
    }
    if (areas) {
      const filled = payload.fill !== false;
      if (filled) {
        c.fillStyle = color ?? theme.grid;
        c.fill('evenodd');
      }
      c.strokeStyle = !color ? theme.edge : filled ? theme.plot : color;
      c.lineWidth = given ?? (!color ? 1 : filled ? gap : LINE_WIDTH);
      c.stroke();
    }
    if (!lines) continue;
    const thick = given ?? LINE_WIDTH;
    const heads: [number, number][][] = [];
    c.beginPath();
    for (let part = from; part < to; part++) {
      const how = kinds[part * 3 + 2];
      if (how === AREA) continue;
      const head = how === ARROW ? arrowHead(payload, part, t, thick) : null;
      if (head) heads.push(head);
      trace(c, payload, part, t, head?.[2]);
    }
    c.strokeStyle = color ?? theme.label;
    c.lineWidth = thick;
    c.stroke();
    if (!heads.length) continue;
    c.beginPath();
    for (const head of heads) {
      head.forEach(([x, y], i) => (i ? c.lineTo(x, y) : c.moveTo(x, y)));
      c.closePath();
    }
    c.fillStyle = color ?? theme.label;
    c.fill();
  }
}

/** Writes the label of each shape: in the middle of an area, where it fits, or above the middle of a line. */
export function drawShapeLabels(
  c: CanvasRenderingContext2D,
  payload: ShapesPayload,
  t: Transform,
  theme: CanvasTheme,
): void {
  const { label } = payload;
  if (!label) return;
  c.font = `10px ${theme.mono}`;
  c.textAlign = 'center';
  c.textBaseline = 'middle';
  c.lineWidth = 3;
  c.strokeStyle = theme.plot;
  c.fillStyle = theme.fg;
  for (const [shape, from, to] of shapesOf(payload)) {
    const full = label[shape];
    if (!full) continue;
    const text = full.length > 24 ? `${full.slice(0, 23)}…` : full;
    const place = middle(payload, from, to);
    if (place.area && (place.width * t.ax < text.length * CHARACTER || place.height * -t.ay < 10)) continue;
    const x = place.x * t.ax + t.bx;
    const y = place.y * t.ay + t.by - (place.area ? 0 : 9);
    // The outline keeps the text readable on any color.
    c.strokeText(text, x, y);
    c.fillText(text, x, y);
  }
}

interface Middle {
  x: number;
  y: number;
  area: boolean;
  /** The extent of the part that the label belongs to. */
  width: number;
  height: number;
}

/** The middle of a shape: the center of mass of its largest area, or halfway along its longest line. */
export function middle(payload: ShapesPayload, from: number, to: number): Middle {
  const xy = payload.xy.data;
  let best: Middle = { x: NaN, y: NaN, area: false, width: 0, height: 0 };
  let most = -1;
  for (let part = from; part < to; part++) {
    const [first, end] = pointsOf(payload, part);
    const area = payload.parts.data[part * 3 + 2] === AREA;
    const x0 = xy[first * 2]!;
    const y0 = xy[first * 2 + 1]!;
    // Twice the area and its moments, around the first point so that far-away coordinates lose no digits.
    let size = 0;
    let mx = 0;
    let my = 0;
    let left = 0;
    let right = 0;
    let low = 0;
    let high = 0;
    for (let i = first; i < end - 1; i++) {
      const ax = xy[i * 2]! - x0;
      const ay = xy[i * 2 + 1]! - y0;
      const bx = xy[i * 2 + 2]! - x0;
      const by = xy[i * 2 + 3]! - y0;
      left = Math.min(left, bx);
      right = Math.max(right, bx);
      low = Math.min(low, by);
      high = Math.max(high, by);
      const piece = area ? ax * by - bx * ay : Math.hypot(bx - ax, by - ay);
      size += piece;
      mx += piece * (ax + bx);
      my += piece * (ay + by);
    }
    if (!(Math.abs(size) > most)) continue;
    most = Math.abs(size);
    const at = area ? { x: x0 + mx / (3 * size), y: y0 + my / (3 * size) } : halfway(xy, first, end, size / 2);
    // An outline without an area (all its points on a line).
    if (area && !size) Object.assign(at, { x: x0 + (left + right) / 2, y: y0 + (low + high) / 2 });
    best = { ...at, area, width: right - left, height: high - low };
  }
  return best;
}

function halfway(xy: ArrayLike<number>, first: number, end: number, half: number): { x: number; y: number } {
  let gone = 0;
  for (let i = first; i < end - 1; i++) {
    const dx = xy[i * 2 + 2]! - xy[i * 2]!;
    const dy = xy[i * 2 + 3]! - xy[i * 2 + 1]!;
    const length = Math.hypot(dx, dy);
    if (gone + length >= half) {
      const share = length ? (half - gone) / length : 0;
      return { x: xy[i * 2]! + dx * share, y: xy[i * 2 + 1]! + dy * share };
    }
    gone += length;
  }
  return { x: xy[end * 2 - 2]!, y: xy[end * 2 - 1]! };
}

/** The topmost shape at a point of the canvas: a line that is near it, or an area around it. */
export function shapeAt(payload: ShapesPayload, t: Transform, x: number, y: number): number | null {
  const xy = payload.xy.data;
  let found: number | null = null;
  for (const [shape, from, to] of shapesOf(payload)) {
    let inside = false;
    let near = false;
    for (let part = from; part < to; part++) {
      const area = payload.parts.data[part * 3 + 2] === AREA;
      const [first, end] = pointsOf(payload, part);
      // An area's last side goes back to its first point.
      let a = area ? end - 1 : first;
      for (let b = area ? first : first + 1; b < end; a = b++) {
        const ax = xy[a * 2]! * t.ax + t.bx - x;
        const ay = xy[a * 2 + 1]! * t.ay + t.by - y;
        const bx = xy[b * 2]! * t.ax + t.bx - x;
        const by = xy[b * 2 + 1]! * t.ay + t.by - y;
        if (area) {
          if (ay > 0 !== by > 0 && ax + ((bx - ax) * -ay) / (by - ay) > 0) inside = !inside;
        } else {
          const length = (bx - ax) ** 2 + (by - ay) ** 2;
          const share = length ? Math.max(0, Math.min(1, (-ax * (bx - ax) - ay * (by - ay)) / length)) : 0;
          if (Math.hypot(ax + (bx - ax) * share, ay + (by - ay) * share) <= REACH) near = true;
        }
      }
    }
    if (inside || near) found = shape;
  }
  return found;
}

/** Strokes one shape's outline with the canvas's current style, and says whether it is an area (null without parts). */
export function outlineShape(
  c: CanvasRenderingContext2D,
  payload: ShapesPayload,
  index: number,
  t: Transform,
): 'area' | 'line' | null {
  for (const [shape, from, to] of shapesOf(payload)) {
    if (shape !== index) continue;
    c.beginPath();
    for (let part = from; part < to; part++) trace(c, payload, part, t);
    c.stroke();
    return payload.parts.data[from * 3 + 2] === AREA ? 'area' : 'line';
  }
  return null;
}
