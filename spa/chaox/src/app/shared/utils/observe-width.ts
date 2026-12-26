import {
  DestroyRef,
  ElementRef,
  afterNextRender,
  inject,
  signal,
  type Signal,
} from '@angular/core';

/** The width before (or without) a measurement. */
export const DEFAULT_WIDTH = 640;

/**
 * The host element's content width in CSS pixels, kept current with a ResizeObserver: a chart draws at its real size
 * (text stays legible on a phone instead of being scaled down with a viewBox). An element that isn't shown keeps the
 * width it had. Call in a constructor.
 */
export function observeWidth(): Signal<number> {
  const host = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;
  const width = signal(DEFAULT_WIDTH);
  const destroyRef = inject(DestroyRef);
  afterNextRender(() => {
    const measure = (value: number) => {
      if (value > 0) width.set(Math.floor(value));
    };
    measure(host.clientWidth);
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver((entries) => measure(entries[0]?.contentRect.width ?? 0));
    observer.observe(host);
    destroyRef.onDestroy(() => observer.disconnect());
  });
  return width.asReadonly();
}
