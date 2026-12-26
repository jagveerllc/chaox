/** Optional point glyphs. Bearings come from the model, never from screen displacement. */
import type { PointsPayload } from '../types';
import type { MarkerInput } from './markers';
import type { CanvasTheme } from './theme';

export function angleOf(p: PointsPayload, i: number): number | undefined {
  return typeof p.heading === 'number' ? p.heading : p.heading?.data[i];
}

/**
 * Match only identities present in the current frame. Keep the common stable ordering allocation-free.
 * A NaN gap cuts a trail at a birth or missing sample. IDs never alias anonymous row indices.
 */
export function alignedPositions(current: PointsPayload, previous: PointsPayload): Float32Array | Int32Array {
  const ids = current.ids?.data;
  const before = previous.ids?.data;
  if (!ids && !before) return previous.xy.data;
  if (ids && before && ids.length === before.length && ids.every((id, i) => id === before[i])) return previous.xy.data;
  const out = new Float32Array(current.xy.data.length).fill(NaN);
  if (!ids || !before) return out;
  const byId = new Map<number, number>();
  for (let j = 0; j < before.length; j++) byId.set(before[j]!, j);
  for (let i = 0; i < ids.length; i++) {
    const j = byId.get(ids[i]!);
    if (j === undefined) continue;
    out[2 * i] = previous.xy.data[2 * j]!;
    out[2 * i + 1] = previous.xy.data[2 * j + 1]!;
  }
  return out;
}

function drawPerson(c: CanvasRenderingContext2D, r: number, color: string): void {
  // Silhouette with a bright rim and two feet. Radius is the half-height in CSS pixels.
  c.fillStyle = color;
  c.beginPath();
  c.arc(0, -r * 0.66, r * 0.34, 0, 2 * Math.PI);
  c.fill();
  c.beginPath();
  c.roundRect(-r * 0.5, -r * 0.26, r, r * 0.85, r * 0.23);
  c.roundRect(-r * 0.35, r * 0.42, r * 0.28, r * 0.58, r * 0.1);
  c.roundRect(r * 0.07, r * 0.42, r * 0.28, r * 0.58, r * 0.1);
  c.fill();
  c.fillStyle = 'rgba(255,255,255,.35)';
  c.beginPath();
  c.arc(-r * 0.06, -r * 0.78, r * 0.16, 0, 2 * Math.PI);
  c.fill();
  c.fillStyle = 'rgba(0,0,0,.18)';
  c.fillRect(-r * 0.47, r * 0.29, r * 0.94, r * 0.18);
}

function drawStation(c: CanvasRenderingContext2D, r: number, color: string, label: string, theme: CanvasTheme): void {
  c.fillStyle = theme.surface;
  c.strokeStyle = color;
  c.lineWidth = 1.2;
  c.beginPath();
  c.roundRect(-1.7 * r, -r, 3.4 * r, 2 * r, 0.24 * r);
  c.fill();
  c.stroke();
  c.globalAlpha = 0.16;
  c.fillStyle = color;
  c.fill();
  c.globalAlpha = 1;
  c.fillRect(-1.7 * r, r * 0.34, r * 3.4, 0.26 * r);
  if (r >= 9 && label) {
    c.font = `600 ${Math.min(12, 0.85 * r)}px ${theme.sans}`;
    c.textAlign = 'center';
    c.textBaseline = 'middle';
    c.fillText(label.slice(0, 16), 0, -0.3 * r, 3 * r);
  }
}

/** Small and medium scenes only. Very large sets fall back to the standard batched or pixel path. */
export function drawGlyphs(
  c: CanvasRenderingContext2D,
  markers: MarkerInput,
  p: PointsPayload,
  theme: CanvasTheme,
): boolean {
  const { n, t, surface, xy, size, colors } = markers;
  if (n > 3000 || (p.heading === undefined && !p.glyph)) return false;
  const scale = Math.min(1, Math.max(0.64, Math.min(surface.width, surface.height) / 480));
  c.save();
  try {
    for (let i = 0; i < n; i++) {
      const x = xy[i * 2]! * t.ax + t.bx;
      const y = xy[i * 2 + 1]! * t.ay + t.by;
      const color = colors.css[colors.index?.[i] ?? 0]!;
      const r = Math.min(40, typeof size === 'number' ? size : (size?.data[i] ?? (n <= 400 ? 8 : 5))) * scale;
      if (!(r > 0 && x > -2 * r && y > -r && x < surface.width + 2 * r && y < surface.height + r)) continue;
      c.setTransform(surface.dpr, 0, 0, surface.dpr, surface.dpr * x, surface.dpr * y);
      const angle = angleOf(p, i);
      if (angle !== undefined) {
        c.rotate(-angle);
        c.fillStyle = color;
        c.beginPath();
        c.moveTo(r, 0);
        c.lineTo(-0.85 * r, -0.57 * r);
        c.lineTo(-0.46 * r, 0);
        c.lineTo(-0.85 * r, 0.57 * r);
        c.closePath();
        if (n <= 350) {
          c.shadowBlur = 5 * surface.dpr;
          c.shadowColor = color;
        }
        c.fill();
      } else if (p.glyph === 'person') {
        drawPerson(c, r, color);
      } else {
        const label = typeof p.label === 'string' ? p.label : (p.label?.[i] ?? '');
        drawStation(c, r, color, label, theme);
      }
    }
  } finally {
    c.restore();
  }
  return true;
}
