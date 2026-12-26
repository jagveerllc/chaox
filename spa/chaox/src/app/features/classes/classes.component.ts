import { Component, inject, input, signal } from '@angular/core';
import { rxResource } from '@angular/core/rxjs-interop';
import { RouterLink } from '@angular/router';
import { LoadErrorComponent, ShareButton, ToastService } from '@jagveerllc/platform/ui';
import { finalize } from 'rxjs';
import { MAX_CLASS_NAME, type SimulationClass, type SimulationDetail } from '@/api/types';
import { ApiService } from '@/core/services/api.service';
import { SimulationStore } from '@/core/stores';

/** In the Share window: the classes that the simulation was handed out to, and a new one. */
@Component({
  selector: 'app-classes',
  imports: [LoadErrorComponent, RouterLink, ShareButton],
  host: { class: 'block' },
  template: `
    <section aria-labelledby="classes">
      <h3 id="classes" class="section-title text-sm">Classes</h3>
      <p class="mt-1 text-sm text-fg-2">
        Give a class one link. Everyone who opens it takes a copy of their own, and you can open the
        copies and comment on them.
      </p>
      @if (classes.error()) {
        <app-load-error
          class="mt-2"
          message="The classes couldn't be loaded."
          [compact]="true"
          [busy]="classes.isLoading()"
          (retry)="classes.reload()"
        />
      } @else if (classes.value(); as items) {
        @if (items.length > 0) {
          <ul class="card-flush mt-2" data-testid="classes">
            @for (item of items; track item.id) {
              <li class="list-row flex-wrap gap-2 px-3 py-2">
                <div class="min-w-40 flex-1">
                  <p class="truncate text-sm text-fg">{{ item.name }}</p>
                  <p class="text-xs text-fg-3">
                    {{ item.copies }} {{ item.copies === 1 ? 'copy' : 'copies' }} of v{{
                      item.versionNumber
                    }}{{ item.closed ? ', takes no new ones' : '' }}
                  </p>
                </div>
                @if (!item.closed) {
                  <app-share-button
                    label="Copy link"
                    buttonClass="btn btn-secondary btn-sm"
                    [title]="item.name"
                    [url]="item.url"
                  />
                }
                <a
                  class="btn btn-ghost btn-sm"
                  [routerLink]="[
                    '/w',
                    simulation().workspaceSlug,
                    'simulations',
                    simulation().id,
                    'classes',
                    item.id,
                  ]"
                  >Open<span class="sr-only"> {{ item.name }}</span></a
                >
              </li>
            }
          </ul>
        }
        <form class="mt-3" (submit)="$event.preventDefault(); make()">
          <label class="label" for="class-name">Name of the class</label>
          <div class="flex flex-wrap gap-2">
            <input
              id="class-name"
              type="text"
              class="input min-w-40 flex-1"
              autocomplete="off"
              placeholder="Physics 101"
              aria-describedby="class-hint"
              [attr.maxlength]="maxName"
              [value]="name()"
              (input)="name.set($any($event.target).value)"
            />
            <button
              type="submit"
              class="btn btn-secondary"
              [disabled]="busy() || !name().trim()"
              data-testid="make-class"
            >
              Make a class link
            </button>
          </div>
          <p id="class-hint" class="hint">
            It hands out the code and files as they are saved now. What you change later stays with
            you.
          </p>
        </form>
      }
    </section>
  `,
})
export class ClassesComponent {
  private readonly api = inject(ApiService);
  private readonly store = inject(SimulationStore);
  private readonly toast = inject(ToastService);

  /** The store's current simulation. */
  readonly simulation = input.required<SimulationDetail>();

  protected readonly maxName = MAX_CLASS_NAME;
  protected readonly classes = rxResource<SimulationClass[], string>({
    params: () => this.simulation().id,
    stream: ({ params: id }) => this.api.listClasses(id),
  });
  protected readonly name = signal('');
  protected readonly busy = signal(false);

  protected make(): void {
    const name = this.name().trim();
    if (!name || this.busy()) return;
    this.busy.set(true);
    this.store
      .createClass(this.simulation().id, name)
      .pipe(finalize(() => this.busy.set(false)))
      .subscribe({
        next: (made) => {
          this.name.set('');
          this.classes.update((items) => [made, ...(items ?? [])]);
          this.toast.success(`${made.name} is ready. Copy its link for the class.`);
        },
        error: () => undefined,
      });
  }
}
