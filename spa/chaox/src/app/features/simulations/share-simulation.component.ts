import { Component, DOCUMENT, computed, inject, input, output } from '@angular/core';
import { ShareDialog, type ShareSource } from '@jagveerllc/platform/sharing';
import { ConfirmService, CopyField } from '@jagveerllc/platform/ui';
import { map, tap } from 'rxjs';
import type { SimulationDetail } from '@/api/types';
import { ApiService } from '@/core/services/api.service';
import { SimulationStore } from '@/core/stores';
import { embedSnippet } from '@/features/embed/embed-snippet';
import { ClassesComponent } from '@/features/classes/classes.component';
import { SecretLinksComponent } from '@/features/links/secret-links.component';
import { AUDIENCES, latestPublished, openToEveryone } from '@/features/versions/versions';
import { pinnedQuery } from './param-link';
import { SimulationThumbnailComponent } from './simulation-thumbnail.component';

const DETAILS = {
  workspace: 'Members of this workspace can run it and see its code, files and runs.',
  everyone:
    'Anyone can run and copy the published versions, and read their code, notes and files. The draft stays in the workspace.',
};

/** The editor's Share dialog: who can open the simulation, its links, its embed code and its picture. */
@Component({
  selector: 'app-share-simulation',
  imports: [
    ClassesComponent,
    CopyField,
    SecretLinksComponent,
    ShareDialog,
    SimulationThumbnailComponent,
  ],
  template: `
    <app-share-dialog #dialog [source]="source()" (closed)="closed.emit()">
      <section aria-labelledby="share-links">
        <h3 id="share-links" class="section-title text-sm">Link</h3>
        <app-copy-field
          class="mt-2 block"
          label="Address"
          [text]="link()"
          [hint]="linkHint()"
          testId="share-address"
        />
        @if (open()) {
          <app-copy-field
            class="mt-4 block"
            label="Embed code"
            [text]="embed()"
            [hint]="
              'Paste it into the HTML of another site. It keeps showing v' +
              version() +
              ' after you publish a newer version.'
            "
            testId="share-embed"
          />
        }
      </section>
      <app-secret-links [simulationId]="simulation().id" />
      <app-classes [simulation]="simulation()" />
      <section aria-labelledby="share-picture">
        <h3 id="share-picture" class="section-title text-sm">Picture</h3>
        <div class="mt-2 flex flex-wrap items-start gap-3">
          <app-simulation-thumbnail
            class="aspect-[16/10] w-48 shrink-0 rounded-md border border-line"
            [simulation]="simulation()"
          />
          <div class="min-w-48 flex-1 text-sm text-fg-2">
            @if (simulation().thumbnail) {
              <p>
                {{
                  open()
                    ? 'Everyone sees it on the card in Explore and in link previews.'
                    : 'Members of this workspace see it on the card.'
                }}
                To change it, replay a saved run and use one of its frames.
              </p>
              <button
                type="button"
                class="btn btn-ghost btn-sm mt-2 -ml-2"
                (click)="removePicture(dialog)"
                data-testid="remove-picture"
              >
                Remove picture
              </button>
            } @else {
              <p data-testid="no-picture">
                None yet. Replay a saved run and use one of its frames as the picture.
              </p>
            }
          </div>
        </div>
      </section>
    </app-share-dialog>
  `,
})
export class ShareSimulationComponent {
  private readonly api = inject(ApiService);
  private readonly store = inject(SimulationStore);
  private readonly confirm = inject(ConfirmService);
  private readonly origin = inject(DOCUMENT).location.origin;

  /** The store's current simulation. */
  readonly simulation = input.required<SimulationDetail>();
  readonly closed = output<void>();

  protected readonly open = computed(() => openToEveryone(this.simulation()));
  protected readonly link = computed(
    () => `${this.origin}/simulations/${encodeURIComponent(this.simulation().id)}`
  );
  protected readonly linkHint = computed(() => {
    if (this.open()) return undefined;
    return this.simulation().isPublic
      ? 'Nothing is published yet, so only members of this workspace can open it.'
      : 'Only members of this workspace can open it.';
  });
  protected readonly version = computed(
    () => latestPublished(this.simulation().versions)?.versionNumber ?? null
  );
  protected readonly embed = computed(() => {
    const { id, name } = this.simulation();
    return embedSnippet(this.origin, id, name, pinnedQuery('', this.version()));
  });

  private readonly id = computed(() => this.simulation().id);
  private readonly name = computed(() => this.simulation().name);
  protected readonly source = computed<ShareSource>(() => {
    const id = this.id();
    return {
      title: this.name(),
      audiences: AUDIENCES.map((audience) => ({ ...audience, detail: DETAILS[audience.id] })),
      load: () =>
        this.api.getSimulation(id).pipe(
          tap(({ isPublic, thumbnail }) => this.store.patchCurrent(id, { isPublic, thumbnail })),
          map((simulation) => ({
            canManage: simulation.canEdit,
            entries: [],
            audience: simulation.isPublic ? 'everyone' : 'workspace',
          }))
        ),
      setAudience: (audience) =>
        this.api.updateSimulationVisibility(id, {
          isPublic: audience === 'everyone',
          // The picture is in the dialog, so the author has seen it.
          thumbnail: this.simulation().thumbnail?.sha256,
        }),
    };
  });

  protected async removePicture(dialog: ShareDialog): Promise<void> {
    const sure = await this.confirm.ask({
      title: 'Remove the picture?',
      message: 'Its card shows a placeholder until you choose another frame of a saved run.',
      confirmLabel: 'Remove picture',
    });
    if (sure) {
      dialog.change(this.api.removeThumbnail(this.id()), () => 'The picture is removed.');
    }
  }
}
