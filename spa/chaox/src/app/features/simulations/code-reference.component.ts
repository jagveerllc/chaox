import { ChangeDetectionStrategy, Component, signal } from '@angular/core';
import {
  type ApiFunction,
  chaoxApi,
  runs,
  signature,
} from '@/shared/components/code-editor/chaox-help';

/** What the function does, in the docstring's first words: up to the example or the next sentence. */
function brief(fn: ApiFunction): string {
  return fn.doc[0].split(/: |\. |, e\.g\. /)[0].replace(/\.$/, '');
}

/** A bar below the code that opens the list of what a simulation can use: Chaox's functions, `sim` and the packages. */
@Component({
  selector: 'app-code-reference',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'block shrink-0 border-t border-line bg-surface' },
  template: `
    <button
      type="button"
      class="flex w-full items-center gap-2 px-3 py-2 text-left text-xs text-fg-2 transition-colors hover:text-fg"
      [attr.aria-expanded]="open()"
      data-testid="code-reference"
      (click)="open.set(!open())"
    >
      <svg
        class="size-3.5 transition-transform motion-reduce:transition-none"
        [class.rotate-180]="open()"
        fill="none"
        viewBox="0 0 24 24"
        stroke="currentColor"
        stroke-width="2"
        aria-hidden="true"
      >
        <path stroke-linecap="round" stroke-linejoin="round" d="M4.5 15.75l7.5-7.5 7.5 7.5" />
      </svg>
      Functions and packages
    </button>
    @if (open()) {
      <div
        class="max-h-[40vh] overflow-y-auto border-t border-line px-3 py-3 text-sm text-fg-2"
        role="region"
        aria-label="Functions and packages"
        tabindex="0"
      >
        @for (group of groups; track group.name) {
          <h2 class="mt-4 mb-1 text-xs font-medium text-fg-3 first:mt-0">{{ group.name }}</h2>
          @for (fn of group.functions; track fn.name) {
            <details>
              <summary class="cursor-pointer py-1">
                <code class="text-fg">cx.{{ fn.name }}</code
                >&ngsp;
                <span class="ml-2 text-fg-3">{{ fn.brief }}</span>
              </summary>
              <div class="mb-2 ml-4 space-y-2 text-[13px]">
                <code class="block break-words text-fg">{{ fn.signature }}</code>
                @for (paragraph of fn.doc; track $index) {
                  <p class="break-words">
                    @for (run of paragraph; track $index) {
                      @if (run.code) {
                        <code class="text-fg">{{ run.text }}</code>
                      } @else {
                        <span>{{ run.text }}</span>
                      }
                    }
                  </p>
                }
              </div>
            </details>
          }
        }
        <h2 class="mt-4 mb-1 text-xs font-medium text-fg-3">The sim object</h2>
        <dl class="space-y-1">
          @for (attribute of sim; track attribute.name) {
            <div>
              <dt class="inline">
                <code class="text-fg">sim.{{ attribute.name }}</code
                >&ngsp;
              </dt>
              <dd class="ml-2 inline text-fg-3">
                @for (run of attribute.doc; track $index) {
                  @if (run.code) {
                    <code>{{ run.text }}</code>
                  } @else {
                    <span>{{ run.text }}</span>
                  }
                }
              </dd>
            </div>
          }
        </dl>
        <h2 class="mt-4 mb-1 text-xs font-medium text-fg-3">Packages</h2>
        <p>
          Python’s standard library and
          @for (pkg of packages; track pkg.module; let last = $last) {
            {{ last ? 'and ' : '' }}<code class="text-fg">{{ pkg.module }}</code> {{ pkg.version
            }}{{ last ? '.' : ',' }}
          }
          Others can’t be installed.
        </p>
      </div>
    }
  `,
})
export class CodeReferenceComponent {
  readonly open = signal(false);

  protected readonly groups = [...new Set(chaoxApi.functions.map((fn) => fn.group))].map(
    (name) => ({
      name,
      functions: chaoxApi.functions
        .filter((fn) => fn.group === name)
        .map((fn) => ({
          name: fn.name,
          brief: brief(fn),
          signature: signature(fn),
          doc: fn.doc.map(runs),
        })),
    })
  );
  protected readonly sim = chaoxApi.sim.map(({ name, doc }) => ({ name, doc: runs(doc) }));
  protected readonly packages = chaoxApi.packages;
}
