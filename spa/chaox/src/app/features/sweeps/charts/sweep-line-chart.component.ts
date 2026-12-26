import { Component, computed, input, output } from '@angular/core';
import { formatMetric, type LineChartData } from '../sweep-results';
import { lineScene, markerPath } from './chart-geometry';
import { observeWidth } from '@/shared/utils/observe-width';

/**
 * A metric against one swept parameter: a line (with markers) per value of a second parameter, error bars of one
 * standard deviation over the seeds. Plain SVG at the element's width. It's an image with a text alternative (the
 * results table is the accessible view of the same numbers); a click on a marker picks its points.
 */
@Component({
  selector: 'app-sweep-line-chart',
  host: { class: 'block min-w-0' },
  template: `
    <figure class="m-0">
      @if (scene(); as s) {
        <svg
          class="block max-w-full select-none"
          [attr.width]="s.width"
          [attr.height]="s.height"
          [attr.viewBox]="'0 0 ' + s.width + ' ' + s.height"
          role="img"
          [attr.aria-label]="label()"
          data-testid="line-chart"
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
              @if (joined()) {
                <path
                  [attr.d]="series.path"
                  fill="none"
                  stroke-width="2"
                  stroke-linejoin="round"
                  stroke-linecap="round"
                  [style.stroke]="series.color"
                />
              }
              @for (marker of series.markers; track $index) {
                @if (marker.y2 - marker.y1 > 1) {
                  <path
                    [attr.d]="errorBar(marker.cx, marker.y1, marker.y2)"
                    fill="none"
                    stroke-width="1.5"
                    [style.stroke]="series.color"
                    opacity="0.7"
                  />
                }
              }
              @for (marker of series.markers; track $index) {
                <g
                  [class]="alone() ? '' : 'cursor-pointer [&:hover>path]:stroke-fg'"
                  data-testid="chart-marker"
                  (click)="pick.emit(marker.points)"
                >
                  <title>{{ marker.title }}</title>
                  <circle [attr.cx]="marker.cx" [attr.cy]="marker.cy" r="12" fill="transparent" />
                  <path
                    [attr.d]="marker.d"
                    [style.fill]="series.color"
                    class="stroke-surface"
                    stroke-width="2"
                  />
                </g>
              }
            </g>
          }
        </svg>
        @if (s.series.length > 1) {
          <ul class="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-xs text-fg-2" aria-label="Lines">
            @for (series of s.series; track series.label) {
              <li class="mono flex items-center gap-1.5">
                <svg width="14" height="14" viewBox="0 0 14 14" aria-hidden="true">
                  <path [attr.d]="swatch(series.shape)" [style.fill]="series.color" />
                </svg>
                {{ series.label }}
              </li>
            }
          </ul>
        }
      } @else {
        <p class="py-8 text-center text-sm text-fg-3" data-testid="chart-empty">
          No results for {{ data().metric }} yet.
        </p>
      }
      <figcaption class="hint">{{ caption() }}</figcaption>
    </figure>
  `,
})
export class SweepLineChartComponent {
  readonly data = input.required<LineChartData>();
  /** Draw x on a log scale (a log range was swept). */
  readonly logX = input(false);
  /** Join the markers with a line. */
  readonly joined = input(true);
  /** There is no results table next to it, so a marker has nothing to open. */
  readonly alone = input(false);
  /** The sweep points under a clicked marker. */
  readonly pick = output<number[]>();

  private readonly width = observeWidth();
  private readonly height = computed(() => (this.width() < 480 ? 240 : 300));

  readonly scene = computed(() => lineScene(this.data(), this.width(), this.height(), this.logX()));

  /** What the chart shows, for screen readers and the tooltip of the whole chart. */
  readonly label = computed(() => {
    const data = this.data();
    const markers = data.series.reduce((n, s) => n + s.points.length, 0);
    const means = data.series.flatMap((s) => s.points.map((p) => p.mean));
    const range =
      means.length > 0
        ? ` Means from ${formatMetric(Math.min(...means))} to ${formatMetric(Math.max(...means))}.`
        : '';
    const lines = data.lineParam
      ? `, one line per value of ${data.lineParam} (${data.series.length})`
      : '';
    return `Line chart of ${data.metric} against ${data.x}${lines}, ${markers} ${markers === 1 ? 'point' : 'points'}.${range}${this.alone() ? '' : ' The results table lists every value.'}`;
  });

  readonly caption = computed(() => {
    const pooled = this.data().pooled;
    return [
      'Error bars: one standard deviation over the seeds.',
      pooled.length > 0 ? `Each point pools the runs over ${pooled.join(', ')}.` : '',
      this.alone() ? '' : 'Click a point for its runs.',
    ]
      .filter(Boolean)
      .join(' ');
  });

  /** An error bar from y1 to y2 at x, with caps. */
  errorBar(x: number, y1: number, y2: number): string {
    return `M${x - 4},${y1}H${x + 4}M${x},${y1}V${y2}M${x - 4},${y2}H${x + 4}`;
  }

  swatch(shape: Parameters<typeof markerPath>[0]): string {
    return markerPath(shape, 7, 7, 5);
  }
}
