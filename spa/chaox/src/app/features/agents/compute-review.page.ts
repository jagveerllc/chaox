import { JsonPipe } from '@angular/common';
import {
  Component,
  DestroyRef,
  DOCUMENT,
  computed,
  effect,
  inject,
  signal,
  untracked,
} from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';
import { ActivatedRoute, RouterLink } from '@angular/router';
import type { Subscription } from 'rxjs';
import { errorMessage } from '@jagveerllc/platform/http';
import { RegionDatePipe, RegionNumberPipe } from '@jagveerllc/platform/i18n';
import type { ComputeReview, RunChange } from '@/api/types';
import { changesText } from '@/features/simulations/run-changes';
import { AuthService } from '@jagveerllc/platform/auth';
import { APP_CONFIG } from '@/core/settings';
import { ApiService } from '@/core/services/api.service';
import { WorkspaceService } from '@/core/workspace.service';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Opening a link only reads the proposal. A decision sends its identifier and never any editable inputs. */
@Component({
  selector: 'app-compute-review',
  imports: [JsonPipe, RegionDatePipe, RegionNumberPipe, RouterLink],
  template: `
    <div class="page">
      <div class="mx-auto max-w-2xl space-y-5">
        <div>
          @if (enabled) {
            <a class="link text-sm" routerLink="/connect">Connect an assistant</a>
          }
          <h1 class="page-title mt-2">Review a run request</h1>
        </div>
        @if (!enabled) {
          <p class="notice notice-info" role="status">
            Assistant connections aren’t enabled on this server.
          </p>
        } @else if (error()) {
          <div class="card space-y-3">
            <p class="wrap-anywhere" role="alert">{{ error() }}</p>
            @if (validLink()) {
              <button type="button" class="btn btn-secondary" (click)="load()">
                Check request status
              </button>
            }
          </div>
        } @else if (review(); as item) {
          <section class="card space-y-4 text-sm text-fg-2" aria-labelledby="review-title">
            <div>
              <p class="eyebrow">
                {{ item.kind === 'sweep' ? 'Parameter sweep' : 'Single run' }} ·
                {{ item.clientName }}
              </p>
              <h2 class="mt-1 text-xl font-semibold wrap-anywhere text-fg" id="review-title">
                <bdi>{{ item.simulation }}</bdi> · v{{ item.version }}
              </h2>
            </div>
            <div class="grid gap-4 rounded-lg bg-surface-2 p-4 sm:grid-cols-2">
              <div class="min-w-0">
                <p class="eyebrow">Workspace</p>
                <p class="mt-1 font-semibold wrap-anywhere text-fg" data-testid="review-workspace">
                  <bdi>{{ item.workspace }}</bdi>
                </p>
                <p class="text-xs wrap-anywhere">{{ item.workspaceSlug }}</p>
              </div>
              <div>
                <p class="eyebrow">Server compute</p>
                <p class="mt-1 text-lg font-semibold text-fg" data-testid="review-size">
                  {{ item.runCount | regionNumber }} {{ item.runCount === 1 ? 'run' : 'runs' }}
                </p>
                <p class="text-xs">
                  Up to {{ item.parameters.limitsPerRun.timeLimitSeconds | regionNumber }} seconds
                  per run
                </p>
              </div>
            </div>
            @if (changes(); as text) {
              <p data-testid="review-changes">
                Changes while it runs · <span class="mono wrap-anywhere text-fg">{{ text }}</span>
              </p>
            }
            <details>
              <summary class="cursor-pointer py-1 font-medium text-fg">
                Parameters and limits
              </summary>
              <p class="mt-2">
                Per run ·
                {{ item.parameters.limitsPerRun.cpuMillicores / 1000 | regionNumber }} vCPU ·
                {{ item.parameters.limitsPerRun.memoryMb | regionNumber }} MB memory
              </p>
              @if (item.parameters.attachedFiles > 0) {
                <p>Attached data files · {{ item.parameters.attachedFiles | regionNumber }}</p>
              }
              <pre
                class="mt-2 max-h-72 overflow-auto rounded-lg bg-surface-2 p-3 text-xs wrap-anywhere whitespace-pre-wrap"
                tabindex="0"
                role="region"
                aria-label="Requested parameters and limits"
                >{{ item.parameters.settings | json }}</pre>
            </details>
            @switch (status()) {
              @case ('pending') {
                <p>
                  Server runs count toward usage limits for <bdi>{{ item.workspace }}</bdi>. Your
                  assistant can read results, including any private information the code puts in
                  metrics.
                </p>
                <p>
                  <a
                    class="link"
                    [routerLink]="['/w', item.workspaceSlug, 'simulations', item.simulationId]"
                    target="_blank"
                    rel="noopener noreferrer"
                    >Inspect the simulation</a
                  >
                  before approving. Only run code you trust.
                </p>
                <p>Expires {{ item.expiresAt | regionDate: 'dateTime' }}.</p>
                <div class="flex flex-wrap gap-3 border-t border-line pt-4">
                  <button
                    type="button"
                    class="btn btn-primary"
                    data-testid="approve"
                    (click)="decide('approve')"
                    [disabled]="busy()"
                  >
                    Approve {{ item.runCount | regionNumber }}
                    {{ item.runCount === 1 ? 'run' : 'runs' }}
                  </button>
                  <button
                    type="button"
                    class="btn btn-secondary"
                    data-testid="reject"
                    (click)="decide('reject')"
                    [disabled]="busy()"
                  >
                    Reject
                  </button>
                  @if (busy()) {
                    <span role="status">Saving your decision…</span>
                  }
                </div>
              }
              @case ('dispatching') {
                <p role="status" class="notice">
                  Submitting your request. This page will update automatically.
                </p>
              }
              @case ('unknown') {
                <p role="status" class="notice notice-warning">
                  This approval has no receipt. Check your workspace before requesting another run.
                </p>
              }
              @case ('approved') {
                <p class="notice notice-success" role="status">
                  Approved. This request can’t run again.
                </p>
                @if (resultUrl(); as url) {
                  <a [href]="url" class="btn btn-primary"
                    >Open {{ item.kind === 'sweep' ? 'sweep' : 'run' }}</a
                  >
                }
              }
              @case ('rejected') {
                <p class="notice" role="status">Rejected. No runs started.</p>
              }
              @case ('expired') {
                <p class="notice" role="status">
                  This request expired. Ask your assistant for a new one.
                </p>
              }
              @default {
                <p class="notice notice-warning" role="status">
                  This request couldn’t be completed. Check your workspace before requesting another
                  run.
                </p>
              }
            }
          </section>
        } @else if (status()) {
          <p class="notice" role="status">
            Request status: {{ status() }}. This connection no longer has access to the details.
          </p>
        } @else {
          <p role="status">Loading the request…</p>
        }
      </div>
    </div>
  `,
})
export class ComputeReviewPage {
  private readonly auth = inject(AuthService);
  private readonly api = inject(ApiService);
  private readonly origin = inject(DOCUMENT).location.origin;
  private readonly params = toSignal(inject(ActivatedRoute).paramMap);
  private readonly id = computed(() => this.params()?.get('id') ?? '');
  private request?: Subscription;
  private timer?: ReturnType<typeof setTimeout>;
  private owner?: string;

  readonly enabled = inject(APP_CONFIG).customization.features['connectors'] !== false;
  readonly validLink = computed(() => UUID.test(this.id()));
  readonly error = signal('');
  readonly review = signal<ComputeReview | null>(null);
  readonly busy = signal(false);
  readonly status = signal<ComputeReview['status'] | null>(null);
  /** The first changes in words; the settings below have them all. */
  readonly changes = computed(() => {
    const changes = this.review()?.parameters.settings['changes'];
    return Array.isArray(changes) ? changesText(changes as RunChange[], 10) : '';
  });
  readonly resultUrl = computed(() => {
    const item = this.review();
    if (!item?.url || item.status !== 'approved') return null;
    const prefix = this.origin + '/simulations/' + item.simulationId + '?' + item.kind + '=';
    return item.url.startsWith(prefix) && UUID.test(item.url.slice(prefix.length))
      ? item.url
      : null;
  });

  constructor() {
    const workspaces = inject(WorkspaceService);
    void workspaces.ensureLoaded().then(() => workspaces.selectHome());
    effect(() => {
      // Navigation can reuse this component. Cancel stale reads and never transfer a decision across accounts.
      this.id();
      this.auth.userId();
      untracked(() => this.load());
    });
    inject(DestroyRef).onDestroy(() => this.clear());
  }

  load(): void {
    this.clear();
    this.error.set('');
    if (!this.enabled) return;
    const user = this.auth.userId();
    if (!user || !this.validLink()) {
      this.error.set(
        'This review link is invalid. Open the link from your assistant while signed in.'
      );
      return;
    }
    this.owner = user;
    const id = this.id();
    this.request = this.api.getComputeReview(id).subscribe({
      next: (item) => this.display(item, id),
      error: (error: unknown) => this.error.set(errorMessage(error)),
    });
  }

  decide(decision: 'approve' | 'reject'): void {
    const item = this.review();
    if (
      !item ||
      item.id !== this.id() ||
      this.owner !== this.auth.userId() ||
      this.busy() ||
      this.status() !== 'pending'
    )
      return;
    if (Date.parse(item.expiresAt) <= Date.now()) {
      this.status.set('expired');
      return;
    }
    clearTimeout(this.timer);
    this.busy.set(true);
    this.request = this.api.decideComputeReview(item.id, decision).subscribe({
      next: (updated) => this.display(updated, item.id),
      error: (error: unknown) => {
        // A lost response may follow a successful submission. Offer a fresh GET, never replay a POST.
        this.clear();
        this.error.set('Check the request status before trying again. ' + errorMessage(error));
      },
    });
  }

  private display(item: ComputeReview, id: string): void {
    this.busy.set(false);
    if (
      item?.id === id &&
      item.receiptOnly &&
      ['approved', 'rejected', 'failed', 'expired', 'unknown'].includes(item.status)
    ) {
      this.clear();
      this.status.set(item.status);
      return;
    }
    const limits = item?.parameters?.limitsPerRun;
    if (
      item?.id !== id ||
      !limits ||
      ![
        limits.cpuMillicores,
        limits.memoryMb,
        limits.timeLimitSeconds,
        item.version,
        item.runCount,
      ].every((n) => Number.isSafeInteger(n) && n > 0) ||
      !item.workspaceSlug ||
      !item.workspace ||
      !item.simulation ||
      !item.parameters.settings ||
      (item.kind !== 'sweep' && (item.kind !== 'run' || item.runCount !== 1)) ||
      !UUID.test(item.simulationId) ||
      !Number.isFinite(Date.parse(item.expiresAt))
    ) {
      this.clear();
      this.error.set('Couldn’t verify this run request.');
      return;
    }
    this.review.set(item);
    this.status.set(item.status);
    if (item.status === 'dispatching') {
      this.timer = setTimeout(() => this.load(), 3000);
    }
    if (item.status === 'pending') {
      const remaining = Date.parse(item.expiresAt) - Date.now();
      if (remaining <= 0) this.status.set('expired');
      else this.timer = setTimeout(() => this.status.set('expired'), remaining);
    }
  }

  private clear(): void {
    this.request?.unsubscribe();
    clearTimeout(this.timer);
    this.review.set(null);
    this.status.set(null);
    this.busy.set(false);
  }
}
