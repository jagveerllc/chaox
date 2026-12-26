import { Component, computed, inject, input, signal } from '@angular/core';
import { rxResource } from '@angular/core/rxjs-interop';
import {
  ConfirmService,
  LoadErrorComponent,
  ShareButton,
  ToastService,
} from '@jagveerllc/platform/ui';
import { finalize } from 'rxjs';
import { formatDate } from '@jagveerllc/platform/i18n';
import type { SecretLink } from '@/api/types';
import { ApiService } from '@/core/services/api.service';
import { SimulationStore } from '@/core/stores';
import { runTitle } from '@/features/simulations/runs';

const DETAILS: Record<SecretLink['kind'], string> = {
  draft: 'Its code, files and readme, also what you save later.',
  run: 'Its recording and the code it ran.',
  sweep: 'Its results and the recordings of its runs.',
  class: 'Whoever can edit the original sees this draft and the comments on it.',
};

/** In the Share window: the simulation's secret links, to copy or switch off, and a new one for the draft. */
@Component({
  selector: 'app-secret-links',
  imports: [LoadErrorComponent, ShareButton],
  host: { class: 'block' },
  template: `
    <section aria-labelledby="secret-links">
      <h3 id="secret-links" class="section-title text-sm">Secret links</h3>
      <p class="mt-1 text-sm text-fg-2">
        Anyone who has one can see the one thing it opens, without an account, until you switch it
        off. For a run or a sweep, choose Secret link there.
      </p>
      @if (links.error()) {
        <app-load-error
          class="mt-2"
          message="The links couldn't be loaded."
          [compact]="true"
          [busy]="links.isLoading()"
          (retry)="links.reload()"
        />
      } @else if (links.value(); as items) {
        @if (items.length > 0) {
          <ul class="card-flush mt-2" data-testid="secret-links">
            @for (link of items; track link.id) {
              <li class="list-row flex-wrap gap-2 px-3 py-2">
                <div class="min-w-40 flex-1">
                  <p class="truncate text-sm text-fg">{{ name(link) }}</p>
                  <p class="text-xs text-fg-3">{{ details[link.kind] }}</p>
                </div>
                @if (link.url; as url) {
                  <app-share-button
                    label="Copy link"
                    buttonClass="btn btn-secondary btn-sm"
                    [title]="name(link)"
                    [url]="url"
                  />
                }
                <button
                  type="button"
                  class="btn btn-ghost btn-sm"
                  [attr.aria-label]="
                    (link.kind === 'class' ? 'Leave: ' : 'Switch off: ') + name(link)
                  "
                  [disabled]="busy()"
                  (click)="switchOff(link)"
                >
                  {{ link.kind === 'class' ? 'Leave' : 'Switch off' }}
                </button>
              </li>
            }
          </ul>
        }
        @if (!hasDraft()) {
          <button
            type="button"
            class="btn btn-secondary btn-sm mt-2"
            [disabled]="busy()"
            (click)="linkDraft()"
            data-testid="link-draft"
          >
            Make a link to the draft
          </button>
        }
      }
    </section>
  `,
})
export class SecretLinksComponent {
  private readonly api = inject(ApiService);
  private readonly confirm = inject(ConfirmService);
  private readonly store = inject(SimulationStore);
  private readonly toast = inject(ToastService);

  readonly simulationId = input.required<string>();

  protected readonly links = rxResource({
    params: () => this.simulationId(),
    stream: ({ params: id }) => this.api.listSecretLinks(id),
  });
  protected readonly hasDraft = computed(
    () => this.links.hasValue() && this.links.value().some((link) => link.kind === 'draft')
  );
  protected readonly busy = signal(false);
  protected readonly details = DETAILS;

  protected name({ kind, name, itemCreatedAtUtc, runs }: SecretLink): string {
    if (kind === 'draft') return 'The draft';
    if (kind === 'class') return `The class ${name}`;
    const createdAtUtc = itemCreatedAtUtc ?? '';
    return kind === 'run'
      ? runTitle({ name, createdAtUtc })
      : `Sweep of ${runs} runs, ${formatDate(createdAtUtc, 'monthDayTime')}`;
  }

  protected linkDraft(): void {
    this.busy.set(true);
    this.api
      .createSecretLink(this.simulationId())
      .pipe(finalize(() => this.busy.set(false)))
      .subscribe({ next: () => this.links.reload(), error: () => undefined });
  }

  protected async switchOff(link: SecretLink): Promise<void> {
    const leaves = link.kind === 'class';
    const sure = await this.confirm.ask(
      leaves
        ? {
            title: `Leave ${link.name}?`,
            message:
              "You keep this copy. Those who can edit the original can't open it or its comments any more.",
            confirmLabel: 'Leave the class',
          }
        : {
            title: 'Switch this link off?',
            message: 'It stops working for everyone who has it, for good. You can make a new one.',
            confirmLabel: 'Switch off',
          }
    );
    if (!sure) return;
    this.busy.set(true);
    this.api
      .deleteSecretLink(this.simulationId(), link.id)
      .pipe(finalize(() => this.busy.set(false)))
      .subscribe({
        next: () => {
          this.toast.success(leaves ? `You left ${link.name}.` : 'The link is switched off.');
          if (leaves) this.store.patchCurrent(this.simulationId(), { class: null });
          this.links.reload();
        },
        error: () => undefined,
      });
  }
}
