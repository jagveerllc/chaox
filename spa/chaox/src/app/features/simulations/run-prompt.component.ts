import { Component, input, output } from '@angular/core';
import type { SimulationDetail } from '@/api/types';
import { SimulationThumbnailComponent } from './simulation-thumbnail.component';

export type RunPromptSimulation = Pick<SimulationDetail, 'id' | 'description' | 'thumbnail'>;

/** In place of the player where Python waits to be asked for ({@link prefersLowData}): what it is, and Run. */
@Component({
  selector: 'app-run-prompt',
  imports: [SimulationThumbnailComponent],
  host: {
    class:
      'relative flex min-h-0 flex-1 flex-col items-center overflow-y-auto px-4 py-4 text-center sm:px-6 sm:py-10',
    'data-testid': 'run-prompt',
  },
  template: `
    @if (simulation().thumbnail) {
      <span class="absolute inset-0 opacity-50" aria-hidden="true">
        <app-simulation-thumbnail class="size-full" [simulation]="simulation()" />
      </span>
    }
    <div
      class="relative my-auto w-full max-w-md shrink-0 rounded-lg bg-surface/90 px-5 py-4 wrap-anywhere"
    >
      <p class="text-base font-medium text-fg">Run this simulation</p>
      @if (simulation().description; as description) {
        <p class="mt-1.5 text-sm text-fg-2" data-testid="run-prompt-description">
          {{ description }}
        </p>
      }
      <p class="mt-1.5 text-xs text-fg-3">
        Runs in your browser. Python downloads about 10 MB the first time.
      </p>
      <button
        type="button"
        class="btn btn-primary mt-4"
        data-testid="run-simulation"
        (click)="run.emit()"
      >
        Run simulation
      </button>
    </div>
  `,
})
export class RunPromptComponent {
  readonly simulation = input.required<RunPromptSimulation>();
  readonly run = output<void>();
}

/** A phone-sized screen, or the browser asks to save data: load Python only when asked. */
export function prefersLowData(view: (Window & typeof globalThis) | null): boolean {
  if (!view) return false;
  const connection = (view.navigator as Navigator & { connection?: { saveData?: boolean } })
    .connection;
  if (connection?.saveData) return true;
  return typeof view.matchMedia === 'function' && view.matchMedia('(max-width: 640px)').matches;
}
