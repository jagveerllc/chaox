import { Component, computed, input, output } from '@angular/core';
import { formatMetric, type SensitivityData } from '../sweep-results';
import { percentText, tornadoScene } from './chart-geometry';
import { observeWidth } from '@/shared/utils/observe-width';

/**
 * Which swept parameters move a metric most: a bar per parameter from the metric's mean at its lowest-scoring value
 * to its highest, largest first, with a dashed line at the overall mean (a tornado chart). Plain SVG at the
 * element's width; an image with a text alternative that lists every bar. A click on a bar picks its parameter.
 */
@Component({
  selector: 'app-sweep-tornado',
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
          data-testid="tornado"
        >
          <title>{{ label() }}</title>
          <g class="font-mono text-[11px]">
            @for (tick of s.ticks; track $index) {
              <line
                [attr.x1]="tick.pos"
                [attr.x2]="tick.pos"
                [attr.y1]="s.plot.top"
                [attr.y2]="s.plot.bottom"
                class="stroke-line"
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
            <line
              [attr.x1]="s.plot.left"
              [attr.x2]="s.plot.right"
              [attr.y1]="s.plot.bottom + 0.5"
              [attr.y2]="s.plot.bottom + 0.5"
              class="stroke-line-strong"
              stroke-width="1"
            />
          </g>
          @for (row of s.rows; track row.name) {
            <g
              class="cursor-pointer [&:hover>rect.bar]:opacity-80"
              data-testid="tornado-bar"
              [attr.data-param]="row.name"
              (click)="pick.emit(row.name)"
            >
              <title>{{ row.title }}</title>
              <rect
                x="0"
                [attr.y]="row.y - 14"
                [attr.width]="s.width"
                height="28"
                fill="transparent"
              />
              <rect
                class="bar"
                [attr.x]="row.x"
                [attr.y]="row.y - s.barHeight / 2"
                [attr.width]="row.w"
                [attr.height]="s.barHeight"
                rx="2"
                style="fill: var(--color-data-1)"
              />
              <g class="font-mono text-[11px]">
                <text
                  [attr.x]="s.nameX"
                  [attr.y]="row.y"
                  text-anchor="end"
                  dominant-baseline="middle"
                  class="fill-fg-2"
                >
                  {{ row.name }}
                </text>
                <text
                  [attr.x]="row.low.pos"
                  [attr.y]="row.y"
                  text-anchor="end"
                  dominant-baseline="middle"
                  class="fill-fg-3"
                >
                  {{ row.low.label }}
                </text>
                <text
                  [attr.x]="row.high.pos"
                  [attr.y]="row.y"
                  dominant-baseline="middle"
                  class="fill-fg-3"
                >
                  {{ row.high.label }}
                </text>
              </g>
            </g>
          }
          <line
            [attr.x1]="s.overall.pos"
            [attr.x2]="s.overall.pos"
            [attr.y1]="s.plot.top - 4"
            [attr.y2]="s.plot.bottom"
            class="stroke-fg-2"
            stroke-width="1"
            stroke-dasharray="4 3"
            data-testid="tornado-mean"
          />
          <text
            [attr.x]="s.overall.labelPos"
            [attr.y]="s.plot.top - 9"
            text-anchor="middle"
            class="fill-fg-3 font-mono text-[11px]"
          >
            {{ s.overall.label }}
          </text>
        </svg>
      } @else {
        <p class="py-8 text-center text-sm text-fg-3" data-testid="chart-empty">
          No parameter has results for {{ data().metric }} at two of its values yet.
        </p>
      }
      <figcaption class="hint">{{ caption() }}</figcaption>
    </figure>
  `,
})
export class SweepTornadoComponent {
  readonly data = input.required<SensitivityData>();
  /** The parameter whose bar was clicked. */
  readonly pick = output<string>();

  private readonly width = observeWidth();
  readonly scene = computed(() => tornadoScene(this.data(), this.width()));

  readonly label = computed(() => {
    const data = this.data();
    const bars = data.effects
      .map(
        (e) =>
          `${e.name} from ${formatMetric(e.low.mean)} at ${e.low.label} to ${formatMetric(e.high.mean)} at ${e.high.label} (${percentText(e.share)} of the spread)`
      )
      .join('; ');
    return `Tornado chart of how far each swept parameter moves the mean ${data.metric}, largest first: ${bars}. The overall mean is ${formatMetric(data.overall)}.`;
  });

  readonly caption = computed(() => {
    const binned = this.data()
      .effects.filter((e) => e.binned)
      .map((e) => e.name);
    return [
      `Each bar spans the mean ${this.data().metric} at a parameter's lowest- and highest-scoring values, averaged over the other parameters; the dashed line is the overall mean.`,
      binned.length > 0 ? `${binned.join(' and ')} in equal bins.` : '',
      'Interactions between parameters show in the heatmap. Click a bar to chart against it.',
    ]
      .filter(Boolean)
      .join(' ');
  });
}
