/**
 * A canvas that tracks its CSS size (ResizeObserver) and device pixel ratio. Sizes are read only in the observer
 * callback, never during a draw, so drawing doesn't force layout.
 */

export class Surface {
  readonly canvas: HTMLCanvasElement;
  readonly ctx: CanvasRenderingContext2D | null;
  width = 0;
  height = 0;
  dpr = 1;
  private observer: ResizeObserver | null = null;

  constructor(
    parent: HTMLElement,
    private readonly onResize: () => void,
    className = 'cxp-canvas',
    private readonly maxPixelRatio = 3,
  ) {
    this.canvas = document.createElement('canvas');
    this.canvas.className = className;
    parent.appendChild(this.canvas);
    let ctx: CanvasRenderingContext2D | null;
    try {
      ctx = this.canvas.getContext('2d');
    } catch {
      ctx = null; // no canvas support (e.g. jsdom): panels keep their DOM, nothing is drawn
    }
    this.ctx = ctx;
    if (typeof ResizeObserver !== 'undefined') {
      this.observer = new ResizeObserver((entries) => {
        const entry = entries[entries.length - 1];
        if (!entry) return;
        const box = entry.contentBoxSize?.[0];
        this.resize(box ? box.inlineSize : entry.contentRect.width, box ? box.blockSize : entry.contentRect.height);
      });
      this.observer.observe(this.canvas);
    } else {
      this.resize(this.canvas.clientWidth || 400, this.canvas.clientHeight || 300);
    }
  }

  /**
   * Fixes the size (CSS pixels) and pixel ratio, and stops following the element's size: an export draws panels
   * off screen at the size of their place in the video.
   */
  fix(width: number, height: number, dpr = 1): void {
    this.observer?.disconnect();
    this.observer = null;
    this.width = width;
    this.height = height;
    this.dpr = dpr;
    this.canvas.width = Math.max(1, Math.round(width * dpr));
    this.canvas.height = Math.max(1, Math.round(height * dpr));
    this.onResize();
  }

  private resize(width: number, height: number): void {
    const dpr = Math.min(this.maxPixelRatio, (typeof window !== 'undefined' && window.devicePixelRatio) || 1);
    if (width === this.width && height === this.height && dpr === this.dpr) return;
    this.width = width;
    this.height = height;
    this.dpr = dpr;
    this.canvas.width = Math.max(1, Math.round(width * dpr));
    this.canvas.height = Math.max(1, Math.round(height * dpr));
    this.onResize();
  }

  /** Starts a draw in CSS pixels: resets the transform and fills the background. False when there's nothing to draw on. */
  begin(background: string): boolean {
    const ctx = this.ctx;
    if (!ctx || this.width === 0 || this.height === 0) return false;
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    ctx.globalAlpha = 1;
    ctx.fillStyle = background;
    ctx.fillRect(0, 0, this.width, this.height);
    return true;
  }

  destroy(): void {
    this.observer?.disconnect();
    this.canvas.remove();
  }
}
