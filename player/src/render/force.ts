/**
 * A small force-directed layout for networks emitted without `pos` (in the style of d3-force: many-body
 * repulsion, link springs, centering, velocity decay and a cooling alpha). Up to EXACT_LIMIT nodes repel every
 * other node; larger graphs only repel within neighboring grid cells, which keeps a tick linear in nodes + edges.
 * It runs in short time slices between animation frames, so a large graph settles without blocking the page.
 */

const EXACT_LIMIT = 1500;
const CHARGE = -30;
const LINK_DISTANCE = 30;
const VELOCITY_DECAY = 0.4;
const ALPHA_MIN = 0.002;
const ALPHA_DECAY = 1 - Math.pow(0.001, 1 / 300);
const CELL = 90;
/** Cell offsets (dx, dy) that, with the cell itself, visit each pair of neighboring cells once. */
const NEIGHBORS = [1, 0, -1, 1, 0, 1, 1, 1];

export class ForceLayout {
  n = 0;
  pos: Float32Array = new Float32Array(0);
  private vel: Float32Array = new Float32Array(0);
  private edges: Int32Array = new Int32Array(0);
  private bias = new Float32Array(0);
  private strength = new Float32Array(0);
  alpha = 0;
  /** Ticks run so far (tests and the first draw use it). */
  ticks = 0;

  get active(): boolean {
    return this.alpha >= ALPHA_MIN && this.n > 0;
  }

  /** Takes a frame's graph. Positions carry over; new nodes are placed, and a changed graph reheats the layout. */
  update(n: number, edges: Int32Array): void {
    let changed = false;
    if (n !== this.n) {
      const pos = new Float32Array(n * 2);
      pos.set(this.pos.subarray(0, Math.min(this.pos.length, n * 2)));
      for (let i = this.n; i < n; i++) {
        // Phyllotaxis: a deterministic, evenly spread start.
        const r = 10 * Math.sqrt(0.5 + i);
        const a = i * Math.PI * (3 - Math.sqrt(5));
        pos[i * 2] = r * Math.cos(a);
        pos[i * 2 + 1] = r * Math.sin(a);
      }
      this.pos = pos;
      this.vel = new Float32Array(n * 2);
      this.n = n;
      changed = true;
    }
    if (!changed && edges.length === this.edges.length) {
      for (let i = 0; i < edges.length; i++) {
        if (edges[i] !== this.edges[i]) {
          changed = true;
          break;
        }
      }
    } else {
      changed = true;
    }
    if (!changed) return;
    this.edges = edges;
    const degree = new Uint32Array(n);
    const m = edges.length / 2;
    for (let e = 0; e < m; e++) {
      degree[edges[e * 2]!]!++;
      degree[edges[e * 2 + 1]!]!++;
    }
    this.bias = new Float32Array(m);
    this.strength = new Float32Array(m);
    for (let e = 0; e < m; e++) {
      const s = degree[edges[e * 2]!]!;
      const t = degree[edges[e * 2 + 1]!]!;
      this.bias[e] = s / (s + t);
      this.strength[e] = 1 / Math.max(1, Math.min(s, t));
    }
    this.alpha = Math.max(this.alpha, this.ticks === 0 ? 1 : 0.3);
  }

  /** Runs ticks for up to `budgetMs`; returns whether the layout is still moving. */
  run(budgetMs: number): boolean {
    const start = performance.now();
    do {
      if (!this.active) return false;
      this.tick();
    } while (performance.now() - start < budgetMs);
    return this.active;
  }

  /** Runs up to `count` ticks (fewer once settled): the same layout every time, for exports. */
  runTicks(count: number): boolean {
    for (let i = 0; i < count && this.active; i++) this.tick();
    return this.active;
  }

  /** About how many ticks fit in `budget` units of work (a tick costs ~n²/2 below EXACT_LIMIT, else ~10n + m). */
  ticksFor(budget: number): number {
    const m = this.edges.length / 2;
    const cost = (this.n <= EXACT_LIMIT ? (this.n * this.n) / 2 : this.n * 10) + m + 1;
    return Math.max(1, Math.min(300, Math.round(budget / cost)));
  }

  tick(): void {
    const { n, pos, vel, edges } = this;
    const alpha = this.alpha;
    if (n <= EXACT_LIMIT) {
      for (let i = 0; i < n; i++) {
        const xi = pos[i * 2]!;
        const yi = pos[i * 2 + 1]!;
        for (let j = i + 1; j < n; j++) this.repel(i, j, xi, yi, alpha);
      }
    } else {
      this.repelGrid(alpha);
    }
    const m = edges.length / 2;
    for (let e = 0; e < m; e++) {
      const s = edges[e * 2]!;
      const t = edges[e * 2 + 1]!;
      if (s === t) continue;
      let dx = pos[t * 2]! + vel[t * 2]! - pos[s * 2]! - vel[s * 2]!;
      let dy = pos[t * 2 + 1]! + vel[t * 2 + 1]! - pos[s * 2 + 1]! - vel[s * 2 + 1]!;
      if (dx === 0 && dy === 0) dx = 1e-3 * (e % 2 ? 1 : -1);
      const l = Math.sqrt(dx * dx + dy * dy);
      const f = ((l - LINK_DISTANCE) / l) * alpha * this.strength[e]!;
      dx *= f;
      dy *= f;
      const b = this.bias[e]!;
      vel[t * 2] = vel[t * 2]! - dx * b;
      vel[t * 2 + 1] = vel[t * 2 + 1]! - dy * b;
      vel[s * 2] = vel[s * 2]! + dx * (1 - b);
      vel[s * 2 + 1] = vel[s * 2 + 1]! + dy * (1 - b);
    }
    let cx = 0;
    let cy = 0;
    for (let i = 0; i < n; i++) {
      vel[i * 2] = vel[i * 2]! * (1 - VELOCITY_DECAY);
      vel[i * 2 + 1] = vel[i * 2 + 1]! * (1 - VELOCITY_DECAY);
      pos[i * 2] = pos[i * 2]! + vel[i * 2]!;
      pos[i * 2 + 1] = pos[i * 2 + 1]! + vel[i * 2 + 1]!;
      cx += pos[i * 2]!;
      cy += pos[i * 2 + 1]!;
    }
    if (n > 0) {
      cx /= n;
      cy /= n;
      for (let i = 0; i < n; i++) {
        pos[i * 2] = pos[i * 2]! - cx;
        pos[i * 2 + 1] = pos[i * 2 + 1]! - cy;
      }
    }
    this.alpha += (0 - alpha) * ALPHA_DECAY;
    this.ticks++;
  }

  private repel(i: number, j: number, xi: number, yi: number, alpha: number): void {
    const { pos, vel } = this;
    let dx = pos[j * 2]! - xi;
    let dy = pos[j * 2 + 1]! - yi;
    let l2 = dx * dx + dy * dy;
    if (l2 === 0) {
      dx = ((i * 31 + j * 17) % 7) / 7 - 0.5;
      dy = ((i * 13 + j * 29) % 5) / 5 - 0.5;
      l2 = dx * dx + dy * dy;
    }
    if (l2 < 1) l2 = Math.sqrt(l2);
    const f = (CHARGE * alpha) / l2;
    vel[i * 2] = vel[i * 2]! + dx * f;
    vel[i * 2 + 1] = vel[i * 2 + 1]! + dy * f;
    vel[j * 2] = vel[j * 2]! - dx * f;
    vel[j * 2 + 1] = vel[j * 2 + 1]! - dy * f;
  }

  private cellStart = new Int32Array(0);
  private cellNodes = new Int32Array(0);
  private cellOf = new Int32Array(0);

  private repelGrid(alpha: number): void {
    const { n, pos } = this;
    let x0 = Infinity;
    let y0 = Infinity;
    let x1 = -Infinity;
    let y1 = -Infinity;
    for (let i = 0; i < n; i++) {
      const x = pos[i * 2]!;
      const y = pos[i * 2 + 1]!;
      if (x < x0) x0 = x;
      if (x > x1) x1 = x;
      if (y < y0) y0 = y;
      if (y > y1) y1 = y;
    }
    const cols = Math.min(2048, Math.max(1, Math.ceil((x1 - x0) / CELL) + 1));
    const rows = Math.min(2048, Math.max(1, Math.ceil((y1 - y0) / CELL) + 1));
    const cells = cols * rows;
    if (this.cellStart.length < cells + 1) this.cellStart = new Int32Array(cells + 1);
    if (this.cellNodes.length < n) {
      this.cellNodes = new Int32Array(n);
      this.cellOf = new Int32Array(n);
    }
    const start = this.cellStart;
    start.fill(0, 0, cells + 1);
    for (let i = 0; i < n; i++) {
      const cx = Math.min(cols - 1, Math.floor((pos[i * 2]! - x0) / CELL));
      const cy = Math.min(rows - 1, Math.floor((pos[i * 2 + 1]! - y0) / CELL));
      const c = cy * cols + cx;
      this.cellOf[i] = c;
      start[c + 1]!++;
    }
    for (let c = 0; c < cells; c++) start[c + 1]! += start[c]!;
    const fill = start.slice(0, cells);
    for (let i = 0; i < n; i++) this.cellNodes[fill[this.cellOf[i]!]!++] = i;
    // Each pair once: a cell with itself (j > i), and with the half of its neighbors that come after it.
    for (let cy = 0; cy < rows; cy++) {
      for (let cx = 0; cx < cols; cx++) {
        const c = cy * cols + cx;
        for (let a = start[c]!; a < start[c + 1]!; a++) {
          const i = this.cellNodes[a]!;
          const xi = pos[i * 2]!;
          const yi = pos[i * 2 + 1]!;
          for (let b = a + 1; b < start[c + 1]!; b++) this.repel(i, this.cellNodes[b]!, xi, yi, alpha);
          for (let k = 0; k < 8; k += 2) {
            const nx = cx + NEIGHBORS[k]!;
            const ny = cy + NEIGHBORS[k + 1]!;
            if (nx < 0 || nx >= cols || ny >= rows) continue;
            const d = ny * cols + nx;
            for (let b = start[d]!; b < start[d + 1]!; b++) this.repel(i, this.cellNodes[b]!, xi, yi, alpha);
          }
        }
      }
    }
  }
}
