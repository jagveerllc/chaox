import { Component, computed, input, output } from '@angular/core';
import { axisFraction } from '@/features/sweeps/charts/chart-geometry';
import { observeWidth } from '@/shared/utils/observe-width';
import { compareScene, statText, type CompareSeriesInput } from './compare-runs';

/**
 * One metric of the compared runs over simulation time: a line per run in its colour, with its marker shape on its
 * last value. Plain SVG at the element's width, like the Sweeps tab's charts. It's an image with a text alternative;
 * the final values table is the accessible view of the same numbers.
 */
@Component({
  selector: 'app-compare-chart',
  host: { class: 'block min-w-0' },
  template: `
    <figure class="m-0" data-testid="compare-chart" [attr.data-metric]="metric()">
      <figcaption class="mono mb-1 truncate text-xs text-fg-2" [title]="metric()">
        {{ metric() }}
      </figcaption>
      @if (scene(); as s) {
        <svg
          class="block max-w-full select-none"
          [attr.width]="s.width"
          [attr.height]="s.height"
          [attr.viewBox]="'0 0 ' + s.width + ' ' + s.height"
          #chart
          [class.cursor-crosshair]="time() !== null"
          (pointerdown)="choose(chart, $event)"
          role="img"
          [attr.aria-label]="label()"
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
              <line
                [attr.x1]="tick.pos"
                [attr.x2]="tick.pos"
                [attr.y1]="s.plot.bottom"
                [attr.y2]="s.plot.bottom + 4"
                class="stroke-line-strong"
                stroke-width="1"
              />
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
          @for (series of s.series; track series.label) {
            <g [attr.data-series]="series.label">
              <path
                [attr.d]="series.path"
                fill="none"
                stroke-width="2"
                stroke-linejoin="round"
                stroke-linecap="round"
                [style.stroke]="series.color"
              />
              @if (series.end; as end) {
                <path
                  [attr.d]="end.d"
                  [style.fill]="series.color"
                  class="stroke-surface"
                  stroke-width="2"
                >
                  <title>{{ end.title }}</title>
                </path>
              }
            </g>
          }
          @if (cursor(); as x) {
            <line
              [attr.x1]="x"
              [attr.x2]="x"
              [attr.y1]="s.plot.top"
              [attr.y2]="s.plot.bottom"
              class="stroke-fg-2"
              stroke-dasharray="3 3"
            />
          }
        </svg>
      } @else {
        <p class="py-6 text-center text-sm text-fg-3" data-testid="compare-chart-empty">
          No values to draw.
        </p>
      }
    </figure>
  `,
})
export class CompareChartComponent {
  readonly metric = input.required<string>();
  readonly time = input<number | null>(null);
  readonly seekTime = output<number>();
  readonly cursor = computed(() => {
    const s = this.scene(),
      t = this.time();
    return !s || t === null || t < s.x0 || t > s.x1
      ? null
      : s.plot.left + axisFraction(t, s.x0, s.x1) * (s.plot.right - s.plot.left);
  });
  choose(chart: Element, event: PointerEvent) {
    const s = this.scene();
    if (!s || this.time() === null || event.button !== 0) return;
    const rect = chart.getBoundingClientRect();
    const x = ((event.clientX - rect.left) * s.width) / rect.width;
    if (x >= s.plot.left && x <= s.plot.right) {
      const fraction = axisFraction(x, s.plot.left, s.plot.right);
      this.seekTime.emit((1 - fraction) * s.x0 + fraction * s.x1);
    }
  }
  /** One per run, in run order (null: the run didn't record this metric). */
  readonly series = input.required<(CompareSeriesInput | null)[]>();
  /** Each run's last value, for the text alternative. */
  readonly lasts = input<(number | null)[]>([]);

  private readonly width = observeWidth();
  private readonly height = computed(() => (this.width() < 480 ? 200 : 240));

  readonly scene = computed(() =>
    compareScene(this.metric(), this.series(), this.width(), this.height())
  );

  readonly label = computed(() => {
    const parts = this.series()
      .map((s, i) => (s ? `${s.label} ends at ${statText(this.lasts()[i] ?? null)}` : null))
      .filter((part): part is string => part !== null);
    return `Line chart of ${this.metric()} over simulation time t, one line per run: ${parts.join('; ')}.`;
  });
}
