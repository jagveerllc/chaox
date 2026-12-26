import { Component, input } from '@angular/core';

/** The line above what a secret link opens: its simulation's name, what this is, and its actions. */
@Component({
  selector: 'app-shared-header',
  host: {
    class:
      'flex shrink-0 flex-wrap items-center gap-x-3 gap-y-2 border-b border-line px-4 py-2.5 max-sm:px-2.5',
  },
  template: `
    <div class="min-w-0 flex-1 basis-56">
      <h1 class="truncate text-sm font-medium text-fg" data-testid="shared-title">{{ name() }}</h1>
      <p class="text-xs text-fg-3" data-testid="shared-kind">{{ detail() }}</p>
    </div>
    <div class="flex flex-wrap items-center gap-1.5"><ng-content /></div>
  `,
})
export class SharedHeaderComponent {
  readonly name = input.required<string>();
  readonly detail = input.required<string>();
}
