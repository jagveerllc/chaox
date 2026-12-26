/** Inspect the displayed spatial sample. Keep explicit IDs across reordering; never mistake an anonymous row for an ID. */
import { isNDArray } from '../decode';
import { formatNumber } from '../format';
import { angleOf } from '../render/glyphs';
import { outlineShape, shapeAt } from '../render/shapes';
import type { CanvasTheme } from '../render/theme';
import type { Transform } from '../render/viewport';
import type { Bounds, GridPayload, NDArray, NetworkPayload, PointsPayload, ShapesPayload } from '../types';
import { h, setHidden, setText } from './dom';

interface Subjects {
  name: string;
  payload: PointsPayload | NetworkPayload | GridPayload | ShapesPayload;
  /** Where the items are, unless they fill cells or areas. */
  xy: ArrayLike<number> | null;
}
interface Scene {
  t: Transform;
  bounds: Bounds;
  targets: Subjects[];
}

type Selection = { name: string; index: number; id?: number; col?: number; row?: number };

/** How many cells, points, nodes or shapes there are. */
export function itemCount(p: Subjects['payload']): number {
  if (p.kind === 'grid') return p.values.data.length;
  if (p.kind === 'shapes') return p.shapes;
  return p.kind === 'points' ? p.xy.shape[0]! : p.nodes;
}

function selectedAt(target: Subjects, index: number): Selection {
  const p = target.payload;
  const key: Selection = { name: target.name, index };
  if (p.kind === 'points' && p.ids) key.id = p.ids.data[index]!;
  if (p.kind === 'grid') {
    key.row = Math.floor(index / p.values.shape[1]!);
    key.col = index % p.values.shape[1]!;
  }
  return key;
}

/** Hit test front to back, preferring the nearest marker to the areas around it. Coordinates are CSS pixels. */
export function pick(scene: Scene, x: number, y: number): Selection | null {
  const { t, bounds } = scene;
  let best = 16 * 16;
  let selection: Selection | null = null;
  for (let k = scene.targets.length - 1; k >= 0; k--) {
    const target = scene.targets[k]!;
    const { payload: p, xy } = target;
    if (p.kind === 'grid') {
      const [rows, cols] = p.values.shape as [number, number];
      const col = Math.floor((((x - t.bx) / t.ax - bounds[0]) / (bounds[2] - bounds[0])) * cols);
      const row = Math.floor((((y - t.by) / t.ay - bounds[1]) / (bounds[3] - bounds[1])) * rows);
      if (!selection && row >= 0 && col >= 0 && row < rows && col < cols)
        selection = selectedAt(target, row * cols + col);
    } else if (p.kind === 'shapes') {
      const hit = selection ? null : shapeAt(p, t, x, y);
      if (hit !== null) selection = selectedAt(target, hit);
    } else if (xy) {
      for (let i = 0; i < itemCount(p); i++) {
        const d = (xy[2 * i]! * t.ax + t.bx - x) ** 2 + (xy[2 * i + 1]! * t.ay + t.by - y) ** 2;
        if (d < best) {
          best = d;
          selection = selectedAt(target, i);
        }
      }
    }
  }
  return selection;
}

/** Boids use strict, non-zero minimum-image distance. Count all matches, even for a dense scene. */
export function neighborhood(p: PointsPayload, index: number, mark: (i: number, wrapped: boolean) => void): number {
  if (!p.sight) return 0;
  const a = p.xy.data;
  const b = p.wrap && p.bounds;
  let total = 0;
  for (let i = 0; i < p.xy.shape[0]!; i++) {
    let dx = a[2 * i]! - a[2 * index]!;
    let dy = a[2 * i + 1]! - a[2 * index + 1]!;
    let wrapped = false;
    if (b) {
      const w = b[2] - b[0],
        hgt = b[3] - b[1];
      wrapped = Math.abs(dx) > w / 2 || Math.abs(dy) > hgt / 2;
      dx -= Math.round(dx / w) * w;
      dy -= Math.round(dy / hgt) * hgt;
    }
    const d = dx * dx + dy * dy;
    if (d > 0 && d < p.sight * p.sight) {
      if (total < 300) mark(i, wrapped);
      total++;
    }
  }
  return total;
}

function describe(c: CanvasRenderingContext2D, scene: Scene, selected: Selection, theme: CanvasTheme): string {
  const target = scene.targets.find((s) => s.name === selected.name);
  if (!target) return 'Layer hidden or unavailable';
  const { payload: p, xy } = target;
  const { t, bounds: b } = scene;
  c.strokeStyle = theme.series[3]!;
  c.lineWidth = 2;
  if (p.kind === 'grid') {
    const { row, col } = selected;
    const [rows, cols] = p.values.shape as [number, number];
    if (row === undefined || col === undefined || row >= rows || col >= cols) return 'Cell absent in this frame';
    const dx = (t.ax * (b[2] - b[0])) / cols,
      dy = (t.ay * (b[3] - b[1])) / rows;
    const x = b[0] * t.ax + t.bx + col * dx,
      y = b[1] * t.ay + t.by + row * dy;
    const v = p.values.data[row * cols + col]!;
    c.strokeRect(x, y, dx, dy);
    if (Math.min(dx, -dy) < 8) {
      c.beginPath();
      c.arc(x + dx / 2, y + dy / 2, 9, 0, Math.PI * 2);
      c.stroke();
    }
    return `Row ${row} · column ${col} · ${p.states?.[v] ?? 'value'} ${formatNumber(v, 6)}`;
  }
  if (p.kind === 'shapes') {
    const i = selected.index;
    if (i >= p.shapes) return `Index ${i} absent in this frame`;
    const what = outlineShape(c, p, i, t);
    const parts = [target.name, `${what ?? 'shape'} ${i}`];
    if (p.label?.[i]) parts.push(p.label[i].slice(0, 80));
    const v = typeof p.color === 'number' ? p.color : isNDArray(p.color) ? p.color.data[i]! : null;
    if (v !== null) parts.push(p.states?.[v] ?? `value ${formatNumber(v, 6)}`);
    return parts.join(' · ');
  }
  const id = selected.id;
  const i = id === undefined ? selected.index : p.kind === 'points' ? (p.ids?.data.indexOf(id) ?? -1) : -1;
  if (!xy || i < 0 || i >= itemCount(p))
    return `${id === undefined ? 'Index ' + selected.index : 'ID ' + id} absent in this frame`;
  selected.index = i;
  const px = xy[i * 2]!,
    py = xy[i * 2 + 1]!;
  const x = px * t.ax + t.bx,
    y = py * t.ay + t.by;
  const labels = p.kind === 'network' ? p.labels : p.label;
  const label = typeof labels === 'string' ? labels : labels?.[i];
  const parts = [target.name, id !== undefined ? 'ID ' + id : 'index ' + i];
  if (label) parts.push(label.slice(0, 80));
  const state = p.states?.[typeof p.color === 'number' ? p.color : (p.color as NDArray).data[i]!];
  if (state) parts.push(state);
  if (p.kind === 'points')
    parts.push(`${p.x_label || 'x'} ${formatNumber(px, 5)} · ${p.y_label || 'y'} ${formatNumber(py, 5)}`);
  else if (p.pos) parts.push(`x ${formatNumber(px, 5)} · y ${formatNumber(py, 5)}`);
  if (!Number.isFinite(x) || !Number.isFinite(y)) return parts.concat('No position').join(' · ');
  c.lineWidth = 1;
  c.globalAlpha = 0.6;
  c.beginPath();
  const link = (j: number, wrapped = false): void => {
    const nx = xy[j * 2]! * t.ax + t.bx,
      ny = xy[j * 2 + 1]! * t.ay + t.by;
    if (!wrapped) {
      c.moveTo(x, y);
      c.lineTo(nx, ny);
    }
    c.moveTo(nx + 5, ny);
    c.arc(nx, ny, 5, 0, 2 * Math.PI);
  };
  if (p.kind === 'network') {
    const edges = p.edges.data;
    let incoming = 0,
      outgoing = 0;
    for (let j = 0; j < edges.length; j += 2) {
      const a = edges[j]!,
        b = edges[j + 1]!;
      if (a !== i && b !== i) continue;
      if (incoming + outgoing < 300) link(a === i ? b : a);
      if (a === i) outgoing++;
      if (b === i) incoming++;
    }
    parts.push(p.directed ? `${incoming} in · ${outgoing} out` : `degree ${incoming + outgoing}`);
  } else {
    const angle = angleOf(p, i);
    if (angle !== undefined) parts.push(`heading ${formatNumber((angle * 180) / Math.PI, 5)}°`);
    if (p.sight) {
      const n = neighborhood(p, i, link);
      parts.push(`${n} neighbors · radius ${formatNumber(p.sight)}${p.wrap ? ' · wrapped' : ''}`);
      c.stroke();
      c.beginPath();
      c.setLineDash([4, 4]);
      if (Number.isFinite(t.ax * p.sight)) c.ellipse(x, y, t.ax * p.sight, -t.ay * p.sight, 0, 0, Math.PI * 2);
    }
  }
  c.stroke();
  c.setLineDash([]);
  c.globalAlpha = 1;
  c.lineWidth = 2;
  c.beginPath();
  c.arc(x, y, 10, 0, Math.PI * 2);
  c.stroke();
  return parts.join(' · ');
}

export class Inspector {
  readonly el: HTMLElement;
  private readonly detail = h('span', { class: 'cxp-inspect-value' });
  private readonly clear: HTMLButtonElement;
  private scene: Scene | null = null;
  private selected: Selection | null = null;

  constructor(
    canvas: HTMLCanvasElement,
    private readonly invalidate: () => void,
  ) {
    const button = (label: string, text: string, click: () => void) =>
      h('button', {
        class: 'cxp-btn cxp-btn-ghost cxp-btn-sm',
        text,
        attrs: { type: 'button', title: label, 'aria-label': label },
        on: { click },
      });
    this.clear = button('Clear inspection', '×', () => this.change(null));
    this.el = h('div', { class: 'cxp-inspect' }, [
      this.detail,
      button('Inspect previous item', '‹', () => this.move(-1)),
      button('Inspect next item', '›', () => this.move(1)),
      this.clear,
    ]);
    canvas.title = 'Tap to inspect · enable Pan to drag on touchscreens · [ and ] to browse · Esc to clear';
    let down: { x: number; y: number; id: number } | null = null;
    canvas.addEventListener('pointerdown', (e) => {
      down = e.isPrimary && e.button === 0 ? { x: e.clientX, y: e.clientY, id: e.pointerId } : null;
    });
    canvas.addEventListener('pointermove', (e) => {
      if (down && Math.hypot(e.clientX - down.x, e.clientY - down.y) > 5) down = null;
    });
    canvas.addEventListener('pointercancel', () => {
      down = null;
    });
    canvas.addEventListener('pointerup', (e) => {
      if (!this.scene || !down || e.pointerId !== down.id) return;
      down = null;
      const rect = canvas.getBoundingClientRect();
      this.change(pick(this.scene, e.clientX - rect.left, e.clientY - rect.top));
    });
    canvas.addEventListener('keydown', (e) => {
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      if (e.key === 'Escape') this.change(null);
      else if (e.key === ']' || e.key === 'Enter') this.move(1);
      else if (e.key === '[') this.move(-1);
      else return;
      e.preventDefault();
    });
  }

  private change(selection: Selection | null): void {
    this.selected = selection;
    this.invalidate();
  }

  private move(by: number): void {
    const targets = this.scene?.targets ?? [];
    const total = targets.reduce((n, t) => n + itemCount(t.payload), 0);
    if (!total) return;
    let offset = 0;
    for (const target of targets) {
      if (target.name === this.selected?.name) break;
      offset += itemCount(target.payload);
    }
    let index = this.selected ? (offset + this.selected.index + by + total) % total : by > 0 ? 0 : total - 1;
    for (const target of targets) {
      if (index < itemCount(target.payload)) return this.change(selectedAt(target, index));
      index -= itemCount(target.payload);
    }
  }

  update(c: CanvasRenderingContext2D, scene: Scene, theme: CanvasTheme): void {
    this.scene = scene;
    c.save();
    try {
      const trails = scene.targets.some(({ payload }) => payload.kind === 'points' && payload.trail);
      setText(
        this.detail,
        this.selected
          ? describe(c, scene, this.selected, theme)
          : trails
            ? 'Select an item to inspect · trails use its current color'
            : 'Select an item to inspect · drag to pan',
      );
      setHidden(this.clear, !this.selected);
      this.el.classList.toggle('cxp-inspecting', !!this.selected);
    } finally {
      c.restore();
    }
  }
}
