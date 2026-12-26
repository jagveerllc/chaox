import { Component, computed, input, signal } from '@angular/core';
import type { RunListFilter } from '@/api/types';
import {
  isEmptyRunFilter,
  RUN_SOURCE_FILTERS,
  RUN_STATUS_FILTERS,
  runListFilter,
  type RunSourceFilter,
  type RunStatusFilter,
} from './runs';

/** How long the search waits for typing to stop. */
export const SEARCH_DEBOUNCE_MS = 300;
/** The API's longest search (C11 "Run list filters"). */
export const MAX_RUN_SEARCH = 100;

function sameRunFilter(a: RunListFilter, b: RunListFilter): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/**
 * What a run list is filtered by: status, where runs come from and a search of names and notes. The search applies
 * once typing stops. Owned by the list (it outlives the bar, which shows only when there is something to filter);
 * call `dispose` when the list goes.
 */
export class RunFilterState {
  readonly status = signal<RunStatusFilter>('');
  readonly source = signal<RunSourceFilter>('');
  /** The search box as typed. */
  readonly search = signal('');
  private readonly appliedSearch = signal('');
  private timer: ReturnType<typeof setTimeout> | undefined;

  /** What the list asks the server for (a new value only when the request would change). */
  readonly filter = computed(
    () => runListFilter(this.status(), this.source(), this.appliedSearch()),
    { equal: sameRunFilter }
  );
  /** Some filter keeps runs out. */
  readonly active = computed(() => !isEmptyRunFilter(this.filter()));
  /** Something is set, or being typed. */
  readonly touched = computed(() => this.active() || this.search().trim() !== '');

  setSearch(value: string): void {
    this.search.set(value);
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.appliedSearch.set(value), SEARCH_DEBOUNCE_MS);
  }

  clear(): void {
    clearTimeout(this.timer);
    this.search.set('');
    this.appliedSearch.set('');
    this.status.set('');
    this.source.set('');
  }

  dispose(): void {
    clearTimeout(this.timer);
  }
}

/** The filter bar of a run list: a search box, status and "from" choices, and Clear filters. */
@Component({
  selector: 'app-run-filters',
  host: { class: 'block' },
  template: `
    <div
      class="flex flex-wrap items-center gap-2"
      role="search"
      aria-label="Filter runs"
      data-testid="run-filters"
    >
      <input
        type="search"
        class="input h-8 min-w-40 flex-1 text-[13px] max-sm:basis-full"
        placeholder="Search names and notes"
        aria-label="Search runs by name or note"
        autocomplete="off"
        [attr.maxlength]="maxSearch"
        [value]="state().search()"
        (input)="state().setSearch($any($event.target).value)"
        data-testid="run-search"
      />
      <select
        class="select h-8 w-auto text-[13px]"
        aria-label="Status"
        (change)="state().status.set($any($event.target).value)"
        data-testid="run-status-filter"
      >
        @for (option of statusOptions; track option.value) {
          <option [value]="option.value" [selected]="option.value === state().status()">
            {{ option.label }}
          </option>
        }
      </select>
      @if (sourceOptions().length > 2) {
        <select
          class="select h-8 w-auto text-[13px]"
          aria-label="Started from"
          (change)="state().source.set($any($event.target).value)"
          data-testid="run-source-filter"
        >
          @for (option of sourceOptions(); track option.value) {
            <option [value]="option.value" [selected]="option.value === state().source()">
              {{ option.label }}
            </option>
          }
        </select>
      }
      @if (loading()) {
        <span
          class="spinner spinner-sm text-accent-fg"
          role="status"
          aria-label="Loading runs"
        ></span>
      }
      @if (state().touched()) {
        <button
          type="button"
          class="btn btn-ghost btn-sm"
          data-testid="clear-run-filters"
          (click)="state().clear()"
        >
          Clear filters
        </button>
      }
    </div>
  `,
})
export class RunFiltersComponent {
  readonly state = input.required<RunFilterState>();
  /** The "from" choices this list offers (all of them by default); with one besides "anywhere", none is shown. */
  readonly sources = input<readonly RunSourceFilter[]>(RUN_SOURCE_FILTERS.map((o) => o.value));
  /** A list request is on its way. */
  readonly loading = input(false);

  readonly maxSearch = MAX_RUN_SEARCH;
  readonly statusOptions = RUN_STATUS_FILTERS;
  readonly sourceOptions = computed(() =>
    RUN_SOURCE_FILTERS.filter((o) => o.value === '' || this.sources().includes(o.value))
  );
}
