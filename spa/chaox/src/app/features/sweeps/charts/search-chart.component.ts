import { Component, computed, input, output } from '@angular/core';
import type { SweepGoal } from '@/api/types';
import { observeWidth } from '@/shared/utils/observe-width';
import { formatMetric } from '../sweep-results';
import { searchScene } from './chart-geometry';

/**
 * How a search went: a dot per try at the goal's number, in the order they were chosen, and the best so far as a line.
 * Plain SVG at the element's width, an image with a text alternative (the results table lists the numbers); a click on a
 * dot picks its try.
 */
@Component({
  selector: 'app-search-chart',
  host: { class: 'block min-w-0' },
  template: `
    @if (scene(); as s) {
      <figure class="m-0">
        <svg
          class="block max-w-full select-none"
          [attr.width]="s.width"
          [attr.height]="s.height"
          [attr.viewBox]="'0 0 ' + s.width + ' ' + s.height"
          role="img"
          [attr.aria-label]="label()"
          data-testid="search-chart"
        >
          <title>{{ label() }}</title>
          <g class="font-mono text-[11px]">
            @for (tick of s.yTicks; track $index) {
              <line
                [attr.x1]="s.plot.left"
                [attr.x2]="s.plot.right"
                [attr.y1]="tick.pos"
                [attr.y2]="tick.pos"
                class="stroke-line"
                stroke-width="1"
              />
              <text
                [attr.x]="s.plot.left - 8"
                [attr.y]="tick.pos"
                text-anchor="end"
                dominant-baseline="middle"
                class="fill-fg-3"
              >
                {{ tick.label }}
              </text>
            }
            <line
              [attr.x1]="s.plot.left"
              [attr.x2]="s.plot.right"
              [attr.y1]="s.plot.bottom + 0.5"
              [attr.y2]="s.plot.bottom + 0.5"
              class="stroke-line-strong"
              stroke-width="1"
            />
            @for (tick of s.xTicks; track $index) {
              <text
                [attr.x]="tick.pos"
                [attr.y]="s.plot.bottom + 16"
                text-anchor="middle"
                class="fill-fg-3"
              >
                {{ tick.label }}
              </text>
            }
          </g>
          @if (s.target !== null) {
            <line
              [attr.x1]="s.plot.left"
              [attr.x2]="s.plot.right"
              [attr.y1]="s.target"
              [attr.y2]="s.target"
              class="stroke-fg-2"
              stroke-width="1"
              stroke-dasharray="4 3"
              data-testid="search-target"
            />
          }
          @for (item of s.tries; track item.point) {
            <g
              class="cursor-pointer [&:hover>.dot]:stroke-fg"
              data-testid="search-try"
              [attr.data-point]="item.point"
              (click)="pick.emit([item.point])"
            >
              <title>{{ item.title }}</title>
              <circle [attr.cx]="item.cx" [attr.cy]="item.cy" r="10" fill="transparent" />
              <circle
                class="dot stroke-surface"
                [attr.cx]="item.cx"
                [attr.cy]="item.cy"
                r="4"
                stroke-width="1.5"
                [style.fill]="'var(--color-data-1)'"
              />
            </g>
          }
          <path
            class="pointer-events-none"
            [attr.d]="s.best"
            fill="none"
            stroke-width="2"
            stroke-linejoin="round"
            [style.stroke]="'var(--color-data-2)'"
          />
        </svg>
        <ul class="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-xs text-fg-2" aria-label="Marks">
          <li class="flex items-center gap-1.5">
            <svg width="14" height="14" viewBox="0 0 14 14" aria-hidden="true">
              <circle cx="7" cy="7" r="4" [style.fill]="'var(--color-data-1)'" />
            </svg>
            one try
          </li>
          <li class="flex items-center gap-1.5">
            <svg width="14" height="14" viewBox="0 0 14 14" aria-hidden="true">
              <path d="M0,7H14" stroke-width="2" [style.stroke]="'var(--color-data-2)'" />
            </svg>
            the best so far
          </li>
          @if (s.target !== null) {
            <li class="flex items-center gap-1.5">
              <svg width="14" height="14" viewBox="0 0 14 14" aria-hidden="true">
                <path d="M0,7H14" class="stroke-fg-2" stroke-dasharray="4 3" />
              </svg>
              the goal
            </li>
          }
        </ul>
        <figcaption class="hint">
          <span class="mono">{{ goal().metric }}</span> of each try, in the order they were chosen{{
            s.log ? ', on a log scale' : ''
          }}. Click a dot for its runs.
        </figcaption>
      </figure>
    }
  `,
})
export class SearchChartComponent {
  /** The goal's number of each try, by point. */
  readonly goals = input.required<readonly (number | null)[]>();
  readonly goal = input.required<SweepGoal>();
  /** The point under a clicked dot. */
  readonly pick = output<number[]>();

  private readonly width = observeWidth();
  protected readonly scene = computed(() =>
    searchScene(this.goals(), this.goal(), this.width(), this.width() < 480 ? 200 : 240)
  );
  protected readonly label = computed(() => {
    const values = this.goals().filter((value) => value !== null);
    const range = `from ${formatMetric(Math.min(...values))} to ${formatMetric(Math.max(...values))}`;
    return `Chart of ${this.goal().metric} for ${values.length} ${values.length === 1 ? 'try' : 'tries'}, ${range}. The results table lists every value.`;
  });
}
