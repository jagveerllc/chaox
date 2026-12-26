import { Component, computed, input, linkedSignal, model, output, signal } from '@angular/core';
import type { Sweep } from '@/api/types';
import {
  MAX_LINES,
  type SweepPoint,
  axisScales,
  distinctValues,
  lineChartData,
} from '../sweep-results';
import { SweepLineChartComponent } from './sweep-line-chart.component';

let count = 0;

/**
 * A sweep's results as a chart that people can turn: which metric, against which swept parameter, and a line for each
 * value of which other one.
 */
@Component({
  selector: 'app-sweep-chart',
  imports: [SweepLineChartComponent],
  host: { class: 'block min-w-0 space-y-3' },
  template: `
    <div class="grid grid-cols-1 gap-3 sm:grid-cols-3">
      <div>
        <label class="label" [for]="key + '-metric'">Metric</label>
        <select
          #metricSelect
          class="select mono h-8 text-[13px]"
          data-testid="chart-metric"
          [id]="key + '-metric'"
          (change)="metric.set(metricSelect.value)"
        >
          @for (name of metrics(); track name) {
            <option [value]="name" [selected]="name === shownMetric()">{{ name }}</option>
          }
        </select>
      </div>
      <div>
        <label class="label" [for]="key + '-x'">Against</label>
        <select
          #xSelect
          class="select mono h-8 text-[13px]"
          data-testid="chart-x"
          [id]="key + '-x'"
          (change)="against(xSelect.value)"
        >
          @for (scale of scales(); track scale.name) {
            <option [value]="scale.name" [selected]="scale.name === x()">{{ scale.name }}</option>
          }
        </select>
      </div>
      <div>
        <label class="label" [for]="key + '-lines'">A line per</label>
        <select
          #lineSelect
          class="select mono h-8 text-[13px]"
          data-testid="chart-lines"
          [id]="key + '-lines'"
          (change)="line.set(lineSelect.value || null)"
        >
          <option value="" [selected]="line() === null">(one line)</option>
          @for (name of lineOptions(); track name) {
            <option [value]="name" [selected]="name === line()">{{ name }}</option>
          }
        </select>
      </div>
    </div>
    @if (numeric()) {
      <label class="flex items-center gap-2 text-[13px] text-fg-2">
        <input
          #log
          type="checkbox"
          class="checkbox"
          [checked]="logX()"
          (change)="logX.set(log.checked)"
        />
        Log scale for {{ x() }}
      </label>
    }
    @if (data(); as data) {
      <app-sweep-line-chart
        [data]="data"
        [logX]="logX()"
        [joined]="joined()"
        [alone]="alone()"
        (pick)="pick.emit($event)"
      />
    }
  `,
})
export class SweepChartComponent {
  readonly sweep = input.required<Sweep>();
  readonly points = input.required<SweepPoint[]>();
  /** The names of its metrics, the first of them shown unless another one is chosen. */
  readonly metrics = input.required<string[]>();
  readonly metric = model<string | null>(null);
  /** There is no results table next to it, so a marker has nothing to open. */
  readonly alone = input(false);
  /** The sweep points under a clicked marker. */
  readonly pick = output<number[]>();

  protected readonly key = `sweep-chart-${++count}`;
  private readonly choice = signal<string | null>(null);

  protected readonly shownMetric = computed(() => {
    const metric = this.metric();
    return metric && this.metrics().includes(metric) ? metric : (this.metrics()[0] ?? null);
  });
  protected readonly scales = computed(() => axisScales(this.sweep().spec, this.points()));
  /** The first swept number, unless the person chose. */
  protected readonly x = computed(() => {
    const names = this.scales().map((scale) => scale.name);
    const choice = this.choice();
    if (choice && names.includes(choice)) return choice;
    const params = this.points()[0]?.params;
    return names.find((name) => typeof params?.[name] === 'number') ?? names[0] ?? null;
  });
  /** The other swept parameters with few enough values to draw a line for each. */
  protected readonly lineOptions = computed(() =>
    this.scales()
      .map((scale) => scale.name)
      .filter(
        (name) => name !== this.x() && distinctValues(this.points(), name).length <= MAX_LINES
      )
  );
  protected readonly line = linkedSignal<string[], string | null>({
    source: this.lineOptions,
    computation: (options, previous) =>
      previous?.value === null && previous.source.length > 0
        ? null
        : previous?.value && options.includes(previous.value)
          ? previous.value
          : (options[0] ?? null),
  });
  /** Points from anywhere in the ranges differ in the other parameters too: a line would only zigzag between them. */
  protected readonly joined = computed(
    () => this.sweep().spec.mode === 'grid' || !this.data()?.pooled.length
  );
  protected readonly numeric = computed(() => {
    const x = this.x();
    return x !== null && this.points().every((point) => typeof point.params[x] === 'number');
  });
  private readonly logRange = computed(
    () => this.numeric() && !!this.scales().find((scale) => scale.name === this.x())?.log
  );
  /** On for a range that was swept on a log scale, or whose values are spaced like one, until the person chooses. */
  protected readonly logX = linkedSignal(this.logRange);
  protected readonly data = computed(() => {
    const metric = this.shownMetric();
    const x = this.x();
    const names = this.scales().map((scale) => scale.name);
    return metric && x ? lineChartData(this.points(), metric, x, this.line(), names) : null;
  });

  /** Draws the metric against this parameter. */
  against(name: string): void {
    this.choice.set(name);
  }
}
