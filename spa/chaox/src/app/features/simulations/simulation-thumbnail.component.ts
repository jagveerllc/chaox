import {
  Component,
  DestroyRef,
  computed,
  effect,
  inject,
  input,
  signal,
  untracked,
} from '@angular/core';
import { Subscription } from 'rxjs';
import { ApiService } from '@/core/services/api.service';
import type { SimulationSummary } from '@/api/types';

/**
 * A simulation's picture, or a decorative placeholder that shows nothing of the simulation. The image comes through
 * the authenticated API, because a private simulation's is only for its workspace.
 */
@Component({
  selector: 'app-simulation-thumbnail',
  host: { class: 'relative block overflow-hidden bg-surface-2' },
  template: `
    @if (src(); as url) {
      <img
        class="size-full object-cover"
        [src]="url"
        alt=""
        loading="lazy"
        decoding="async"
        data-testid="thumbnail"
        (error)="failed.set(true)"
      />
    } @else {
      <div class="placeholder size-full" data-testid="thumbnail-placeholder" aria-hidden="true">
        <svg viewBox="0 0 160 100" class="size-full" preserveAspectRatio="xMidYMid slice">
          @for (point of points(); track $index) {
            <circle [attr.cx]="point[0]" [attr.cy]="point[1]" [attr.r]="point[2]" />
          }
          <polyline [attr.points]="trace()" />
        </svg>
      </div>
    }
  `,
  styles: `
    .placeholder {
      background:
        radial-gradient(circle at 30% 20%, var(--color-accent-soft), transparent 60%),
        radial-gradient(circle, var(--color-line) 1px, transparent 1px) 0 0 / 14px 14px;
    }
    circle {
      fill: var(--color-accent-fg);
      opacity: 0.18;
    }
    polyline {
      fill: none;
      stroke: var(--color-accent-fg);
      stroke-width: 1.2;
      stroke-linecap: round;
      stroke-linejoin: round;
      opacity: 0.3;
    }
  `,
})
export class SimulationThumbnailComponent {
  readonly simulation = input.required<Pick<SimulationSummary, 'id' | 'thumbnail'>>();

  private readonly api = inject(ApiService);
  /** The image couldn't be loaded: the placeholder shows instead. */
  readonly failed = signal(false);
  /** The image's object URL, once fetched. */
  private readonly objectUrl = signal<string | null>(null);
  private request: Subscription | null = null;

  readonly src = computed(() => (this.failed() ? null : this.objectUrl()));

  /** A few dots and a line, the same for the same simulation: a hint of a run without pretending to be one. */
  readonly points = computed(() => {
    const random = seeded(this.simulation().id);
    return Array.from({ length: 9 }, () => [
      10 + random() * 140,
      12 + random() * 76,
      1.5 + random() * 2.5,
    ]);
  });
  readonly trace = computed(() => {
    const random = seeded(this.simulation().id + ':trace');
    let y = 60 + random() * 20;
    return Array.from({ length: 9 }, (_, i) => {
      y = Math.min(90, Math.max(20, y + (random() - 0.55) * 22));
      return `${10 + i * 17.5},${y.toFixed(1)}`;
    }).join(' ');
  });

  private readonly thumbnail = computed(() => this.simulation().thumbnail ?? null, {
    equal: (a, b) => a?.url === b?.url,
  });

  constructor() {
    effect(() => {
      const thumbnail = this.thumbnail();
      untracked(() => {
        this.failed.set(false);
        this.release();
        if (!thumbnail) return;
        this.request = this.api.getThumbnail(thumbnail).subscribe({
          next: (blob) => this.objectUrl.set(URL.createObjectURL(blob)),
          error: () => this.failed.set(true),
        });
      });
    });
    inject(DestroyRef).onDestroy(() => this.release());
  }

  private release(): void {
    this.request?.unsubscribe();
    this.request = null;
    const url = this.objectUrl();
    if (url) URL.revokeObjectURL(url);
    this.objectUrl.set(null);
  }
}

/** A small deterministic generator (mulberry32) seeded from a string. */
function seeded(text: string): () => number {
  let seed = 0;
  for (let i = 0; i < text.length; i++) seed = (Math.imul(seed, 31) + text.charCodeAt(i)) | 0;
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
