import { Component, computed, input, output } from '@angular/core';
import type { HeatmapData } from '../sweep-results';
import { heatScene } from './chart-geometry';
import { observeWidth } from '@/shared/utils/observe-width';

let nextId = 0;

/**
 * A metric's mean over two swept parameters: one cell per pair of values (numeric parameters with many values,
 * as random sweeps have, are binned), coloured on viridis, with a colour scale. Plain SVG at the element's width;
 * an image with a text alternative (the results table is the accessible view). A click on a cell picks its points.
 */
@Component({
  selector: 'app-sweep-heatmap',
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
          data-testid="heatmap"
        >
          <title>{{ label() }}</title>
          <defs>
            <linearGradient [attr.id]="gradientId" x1="0" x2="1" y1="0" y2="0">
              @for (stop of s.legend.stops; track stop.offset) {
                <stop [attr.offset]="stop.offset" [style.stop-color]="stop.color" />
              }
            </linearGradient>
          </defs>
          @for (cell of s.cells; track $index) {
            <g
              class="cursor-pointer [&:hover>rect]:stroke-fg"
              data-testid="heatmap-cell"
              (click)="pick.emit(cell.points)"
            >
              <title>{{ cell.title }}</title>
              <rect
                [attr.x]="cell.x"
                [attr.y]="cell.y"
                [attr.width]="cell.w"
                [attr.height]="cell.h"
                rx="3"
                [style.fill]="cell.fill"
                stroke="transparent"
                stroke-width="1.5"
              />
              @if (cell.text) {
                <text
                  [attr.x]="cell.x + cell.w / 2"
                  [attr.y]="cell.y + cell.h / 2"
                  text-anchor="middle"
                  dominant-baseline="central"
                  class="pointer-events-none font-mono text-[11px]"
                  [style.fill]="cell.textFill"
                >
                  {{ cell.text }}
                </text>
              }
            </g>
          }
          <g class="font-mono text-[11px]">
            @for (tick of s.yLabels; track $index) {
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
            @for (tick of s.xLabels; track $index) {
              <text
                [attr.x]="tick.pos"
                [attr.y]="s.plot.bottom + 16"
                text-anchor="middle"
                class="fill-fg-3"
              >
                {{ tick.label }}
              </text>
            }
            <rect
              [attr.x]="s.plot.left"
              [attr.y]="s.legend.top"
              [attr.width]="legendWidth(s.plot.left, s.plot.right)"
              height="8"
              rx="2"
              [attr.fill]="'url(#' + gradientId + ')'"
            />
            <text [attr.x]="s.plot.left" [attr.y]="s.legend.top + 22" class="fill-fg-3">
              {{ s.legend.min }}
            </text>
            <text
              [attr.x]="s.plot.left + legendWidth(s.plot.left, s.plot.right)"
              [attr.y]="s.legend.top + 22"
              text-anchor="end"
              class="fill-fg-3"
            >
              {{ s.legend.max }}
            </text>
          </g>
        </svg>
      } @else {
        <p class="py-8 text-center text-sm text-fg-3" data-testid="chart-empty">
          No results for {{ data().metric }} yet.
        </p>
      }
      <figcaption class="hint">{{ caption() }}</figcaption>
    </figure>
  `,
})
export class SweepHeatmapComponent {
  readonly data = input.required<HeatmapData>();
  /** The sweep points in a clicked cell. */
  readonly pick = output<number[]>();

  readonly gradientId = `sweep-heat-scale-${++nextId}`;
  private readonly width = observeWidth();
  readonly scene = computed(() => heatScene(this.data(), this.width()));

  readonly label = computed(() => {
    const data = this.data();
    return `Heatmap of the mean ${data.metric} over ${data.x.name} (${data.x.labels.length} columns) and ${data.y.name} (${data.y.labels.length} rows), from ${this.scene()?.legend.min ?? '–'} (dark) to ${this.scene()?.legend.max ?? '–'} (light). The results table lists every value.`;
  });

  readonly caption = computed(() => {
    const data = this.data();
    const binned = [data.x, data.y].filter((axis) => axis.binned).map((axis) => axis.name);
    return [
      `Columns: ${data.x.name}; rows: ${data.y.name}, lowest at the bottom.`,
      binned.length > 0 ? `${binned.join(' and ')} in equal bins.` : '',
      data.pooled.length > 0 ? `Each cell pools the runs over ${data.pooled.join(', ')}.` : '',
      'Click a cell for its runs.',
    ]
      .filter(Boolean)
      .join(' ');
  });

  legendWidth(left: number, right: number): number {
    return Math.max(40, Math.min(240, right - left));
  }
}
