import { Component, computed, effect, inject, signal, untracked } from '@angular/core';
import { rxResource, toSignal } from '@angular/core/rxjs-interop';
import { ActivatedRoute, Router, RouterLink } from '@angular/router';
import { formatRelativeTime, RegionDatePipe } from '@jagveerllc/platform/i18n';
import { errorMessage } from '@jagveerllc/platform/http';
import { LoadMore, pagedList } from '@jagveerllc/platform/lists';
import { ProfileName, profileName } from '@jagveerllc/platform/profiles';
import { PageTitle } from '@jagveerllc/platform/shell';
import {
  ConfirmService,
  LoadErrorComponent,
  ShareButton,
  ToastService,
} from '@jagveerllc/platform/ui';
import { type Observable, firstValueFrom, forkJoin, map } from 'rxjs';
import type { ClassCopy, SimulationClass } from '@/api/types';
import { ApiService } from '@/core/services/api.service';

interface OpenedClass {
  /** Null when it was deleted. */
  item: SimulationClass | null;
  simulation: string;
}

/**
 * One class, for those who can edit the simulation that it hands out (`/w/:slug/simulations/:id/classes/:classId`): who
 * took a copy, and the way to each copy.
 */
@Component({
  selector: 'app-class-page',
  imports: [LoadErrorComponent, LoadMore, ProfileName, RouterLink, ShareButton, RegionDatePipe],
  template: `
    <div class="page">
      @if (opened.error()) {
        <h1 class="sr-only">Class</h1>
        <app-load-error
          message="The class couldn't be loaded."
          [detail]="failure()"
          [busy]="opened.isLoading()"
          (retry)="opened.reload()"
        />
      } @else if (opened.value(); as found) {
        @if (found.item; as item) {
          <div class="page-header">
            <div class="min-w-0">
              <h1 class="page-title wrap-anywhere">{{ item.name }}</h1>
              <p class="page-subtitle wrap-anywhere">
                Copies of v{{ item.versionNumber }} of
                <a class="link" [routerLink]="simulationLink()">{{ found.simulation }}</a>. You can
                open each one and comment on it, until its owner leaves the class.
              </p>
            </div>
            <div class="page-actions flex-wrap">
              @if (!item.closed) {
                <app-share-button
                  label="Copy link"
                  buttonClass="btn btn-primary"
                  [title]="item.name"
                  [url]="item.url"
                />
              }
              <button
                type="button"
                class="btn btn-secondary"
                [disabled]="busy()"
                (click)="close(item, !item.closed)"
                data-testid="close-class"
              >
                {{ item.closed ? 'Take new copies again' : 'Stop new copies' }}
              </button>
              <button
                type="button"
                class="btn btn-danger-subtle"
                [disabled]="busy()"
                (click)="delete(item)"
                data-testid="delete-class"
              >
                Delete class
              </button>
            </div>
          </div>
          @if (item.closed) {
            <p class="notice mb-4" data-testid="class-closed">
              Nobody can take a copy now. Whoever has one still finds it with the link.
            </p>
          }

          @if (list.error(); as message) {
            <app-load-error
              message="The copies couldn't be loaded."
              [detail]="message"
              [busy]="list.loading()"
              (retry)="list.load()"
            />
          } @else if (list.items().length > 0) {
            <ul #items class="card-flush" aria-label="Copies" data-testid="copies">
              @for (copy of list.items(); track copy.id) {
                <li class="list-row flex-wrap gap-2 py-3">
                  <div class="min-w-0 flex-1 basis-56">
                    <app-profile-name [profile]="copy.student" />
                    <p class="mt-1 text-xs text-fg-3">
                      Taken on {{ copy.joinedAtUtc | regionDate }},
                      {{ saved(copy) }}
                    </p>
                  </div>
                  <a
                    class="btn btn-secondary btn-sm"
                    routerLink="/shared"
                    [fragment]="key(copy)"
                    data-testid="open-copy"
                    >Open<span class="sr-only"> the copy of {{ name(copy) }}</span></a
                  >
                  <button
                    type="button"
                    class="btn btn-ghost btn-sm"
                    [disabled]="busy()"
                    (click)="remove(copy)"
                    data-testid="remove-copy"
                  >
                    Remove<span class="sr-only"> the copy of {{ name(copy) }}</span>
                  </button>
                </li>
              }
            </ul>
            <app-load-more [list]="list" [within]="items" />
          } @else if (list.loading()) {
            <div class="card-flush" aria-busy="true">
              @for (i of [1, 2]; track i) {
                <div class="list-row py-3"><div class="skeleton h-4 w-48"></div></div>
              }
            </div>
          } @else {
            <div class="panel empty-state" data-testid="no-copies">
              <h2 class="empty-title">No copies yet</h2>
              <p class="empty-text">
                {{
                  item.closed
                    ? 'Let people take copies again, and send them the link.'
                    : 'Send the link to the class. Everyone who takes a copy is listed here.'
                }}
              </p>
            </div>
          }
        } @else {
          <section class="empty-state" role="alert">
            <h1 class="empty-title">This class was deleted</h1>
            <p class="empty-text">Everyone who took a copy has kept it.</p>
            <a class="btn btn-secondary mt-6" [routerLink]="simulationLink()">
              Open the simulation
            </a>
          </section>
        }
      } @else {
        <div class="flex justify-center py-12" role="status">
          <div class="spinner text-accent-fg" aria-hidden="true"></div>
          <span class="sr-only">Loading the class</span>
        </div>
      }
    </div>
  `,
})
export class ClassPage {
  private readonly api = inject(ApiService);
  private readonly confirm = inject(ConfirmService);
  private readonly router = inject(Router);
  private readonly toast = inject(ToastService);
  private readonly route = inject(ActivatedRoute);
  private readonly params = toSignal(this.route.paramMap, { requireSync: true });

  private readonly simulationId = computed(() => this.params().get('id')!);
  private readonly classId = computed(() => this.params().get('classId')!);
  protected readonly simulationLink = computed(() => [
    '/w',
    this.route.parent!.snapshot.paramMap.get('slug'),
    'simulations',
    this.simulationId(),
  ]);

  protected readonly opened = rxResource<OpenedClass, { id: string; classId: string }>({
    params: () => ({ id: this.simulationId(), classId: this.classId() }),
    stream: ({ params: { id, classId } }) =>
      forkJoin([this.api.listClasses(id), this.api.getSimulation(id)]).pipe(
        map(([classes, { name }]) => ({
          item: classes.find((item) => item.id === classId) ?? null,
          simulation: name,
        }))
      ),
  });
  protected readonly failure = computed(() => errorMessage(this.opened.error()));
  protected readonly list = pagedList<ClassCopy>({
    fetch: (cursor) =>
      firstValueFrom(this.api.listClassCopies(this.simulationId(), this.classId(), { cursor })),
    noun: ['copy', 'copies'],
  });
  protected readonly busy = signal(false);

  constructor() {
    const title = inject(PageTitle);
    const found = computed(() => (this.opened.hasValue() ? this.opened.value().item : null));
    const id = computed(() => found()?.id);
    effect(() => {
      const name = found()?.name;
      untracked(() => title.set(name ?? 'Class'));
    });
    effect(() => {
      if (id()) untracked(() => void this.list.load());
    });
  }

  protected saved({ joinedAtUtc, savedAtUtc }: ClassCopy): string {
    return savedAtUtc > joinedAtUtc
      ? `last saved ${formatRelativeTime(savedAtUtc)}`
      : 'nothing saved yet';
  }

  protected name({ student }: ClassCopy): string {
    return profileName(student);
  }

  /** The part of a secret link's address that opens it. */
  protected key({ url }: ClassCopy): string {
    return url.slice(url.indexOf('#') + 1);
  }

  protected async close(item: SimulationClass, closed: boolean): Promise<void> {
    await this.change(
      this.api.changeClass(this.simulationId(), item.id, closed),
      closed ? 'Nobody can take a copy now.' : 'People can take copies again.',
      () => this.opened.update((it) => it && { ...it, item: { ...item, closed } })
    );
  }

  protected async remove(copy: ClassCopy): Promise<void> {
    const name = this.name(copy);
    const sure = await this.confirm.ask({
      title: `Remove the copy of ${name} from the class?`,
      message:
        "It stays theirs, and you can't open it any more. They can take a new one while the class is open.",
      confirmLabel: 'Remove',
    });
    if (!sure) return;
    await this.change(
      this.api.removeClassCopy(this.simulationId(), this.classId(), copy.id),
      `The copy of ${name} is out of the class.`,
      () => this.list.replace(copy.id, null)
    );
  }

  protected async delete(item: SimulationClass): Promise<void> {
    const sure = await this.confirm.ask({
      title: `Delete ${item.name}?`,
      message:
        "Its link stops working. Everyone keeps their copy, and you can't open the copies any more. This can't be undone.",
      confirmLabel: 'Delete class',
    });
    if (!sure) return;
    await this.change(
      this.api.deleteClass(this.simulationId(), item.id),
      `${item.name} is deleted.`,
      () => void this.router.navigate(this.simulationLink())
    );
  }

  private async change(request: Observable<void>, done: string, then: () => void): Promise<void> {
    this.busy.set(true);
    try {
      await firstValueFrom(request);
      then();
      this.toast.success(done);
    } catch {
      // The error interceptor explained it.
    } finally {
      this.busy.set(false);
    }
  }
}
