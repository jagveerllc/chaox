import { Component, computed, input, output } from '@angular/core';
import type { CheckProblem, CheckResult } from '@/api/types';

/**
 * A server check's result (C5): whether the code loads, sets up and steps, its problems with their lines, and
 * what the server's runtime found (parameters, channels, step time).
 */
@Component({
  selector: 'app-check-results',
  template: `
    <section
      class="border-b px-4 py-2.5 text-sm"
      [class]="tone()"
      role="status"
      aria-live="polite"
      data-testid="check-results"
    >
      <div class="flex items-start gap-2">
        @if (checking()) {
          <span class="spinner spinner-sm mt-0.5 text-accent-fg"></span>
          <p class="min-w-0 flex-1 text-fg-2">
            Checking on the server: import, setup and one step…
          </p>
        } @else if (error(); as message) {
          <p class="min-w-0 flex-1 text-danger-fg">The check couldn't run: {{ message }}</p>
        } @else if (result(); as check) {
          <div class="min-w-0 flex-1">
            <p class="font-medium" [class]="check.ok ? 'text-success-fg' : 'text-danger-fg'">
              {{
                check.ok
                  ? warnings().length
                    ? 'Check passed, with warnings'
                    : 'Check passed'
                  : 'Check failed'
              }}
            </p>
            @if (facts(); as text) {
              <p class="mono mt-0.5 text-xs text-fg-3">{{ text }}</p>
            }
          </div>
        }
        <button
          type="button"
          (click)="dismissed.emit()"
          class="btn btn-ghost btn-icon btn-sm -my-1 -mr-2"
          aria-label="Dismiss the check"
        >
          <svg
            fill="none"
            viewBox="0 0 24 24"
            stroke="currentColor"
            stroke-width="1.6"
            aria-hidden="true"
          >
            <path stroke-linecap="round" stroke-linejoin="round" d="M6 18L18 6M6 6l12 12" />
          </svg>
        </button>
      </div>
      @if (!checking() && result(); as check) {
        @if (check.problems.length > 0) {
          <ul class="mt-2 max-h-48 space-y-1.5 overflow-y-auto" aria-label="Problems">
            @for (problem of check.problems; track $index) {
              <li class="flex items-start gap-2 text-xs" data-testid="check-problem">
                <span
                  class="badge shrink-0"
                  [class]="problem.severity === 'error' ? 'badge-danger' : 'badge-warning'"
                  >{{ problem.severity }}</span
                >
                <span class="mono min-w-0 flex-1 break-words text-fg">{{ problem.message }}</span>
                @if (problem.data_file && filesTab()) {
                  <button
                    type="button"
                    class="link shrink-0"
                    data-testid="check-missing-file"
                    (click)="openFiles.emit(problem.data_file)"
                  >
                    Upload {{ problem.data_file }}
                  </button>
                }
                @if (problem.line) {
                  <button type="button" class="link shrink-0" (click)="goToLine.emit(problem.line)">
                    Line {{ problem.line }}
                  </button>
                }
              </li>
            }
          </ul>
        }
      }
    </section>
  `,
})
export class CheckResultsComponent {
  readonly result = input<CheckResult | null>(null);
  readonly checking = input(false);
  readonly error = input<string | null>(null);
  /** The page has a Files tab where a data file the code reads can be uploaded. */
  readonly filesTab = input(false);

  readonly goToLine = output<number>();
  /** Upload the data file a problem names, in the page's Files tab. */
  readonly openFiles = output<string>();
  readonly dismissed = output<void>();

  readonly warnings = computed(() =>
    (this.result()?.problems ?? []).filter((p: CheckProblem) => p.severity === 'warning')
  );

  readonly tone = computed(() => {
    if (this.checking()) return 'border-line';
    if (this.error() || (this.result() && !this.result()!.ok))
      return 'border-danger-fg/25 bg-danger/8';
    if (this.warnings().length) return 'border-warning-fg/25 bg-warning/8';
    return 'border-success-fg/25 bg-success/8';
  });

  /** What the server found, for a check that got through (a failed one's are empty or partial). */
  readonly facts = computed(() => {
    const check = this.result();
    if (!check?.ok) return '';
    const params = check.params?.length ?? 0;
    const channels = check.channels?.order.length ?? 0;
    return [
      check.setup_seconds !== null && check.setup_seconds !== undefined
        ? `setup ${seconds(check.setup_seconds)}`
        : '',
      check.step_seconds !== null && check.step_seconds !== undefined
        ? `one step ${seconds(check.step_seconds)}`
        : '',
      check.params ? `${params} ${params === 1 ? 'parameter' : 'parameters'}` : '',
      check.channels ? `${channels} ${channels === 1 ? 'channel' : 'channels'}` : '',
      check.chaox ? `chaox ${check.chaox}` : '',
    ]
      .filter(Boolean)
      .join(' · ');
  });
}

function seconds(value: number): string {
  if (value < 0.001) return '< 1 ms';
  return value < 1 ? `${Math.round(value * 1000)} ms` : `${value.toFixed(2)} s`;
}
