import { Component, computed, effect, inject, signal, untracked } from '@angular/core';
import { rxResource, toSignal } from '@angular/core/rxjs-interop';
import { ActivatedRoute, Router, RouterLink } from '@angular/router';
import { AuthService } from '@jagveerllc/platform/auth';
import { errorMessage, isNotFound } from '@jagveerllc/platform/http';
import { PageTitle } from '@jagveerllc/platform/shell';
import { firstValueFrom } from 'rxjs';
import type { ClassInvitation } from '@/api/types';
import { ApiService } from '@/core/services/api.service';
import { WorkspaceService } from '@/core/workspace.service';
import { OpenedLink } from '@/features/links/secret-link';

/**
 * Where a class takes its copies (`/class#<key>`): what is handed out, who will see the copy, and the button that takes
 * it. Whoever has one gets back to it here.
 */
@Component({
  selector: 'app-invitation-page',
  imports: [RouterLink],
  template: `
    <div class="page page-narrow">
      @if (invitation.error(); as error) {
        <section class="empty-state" role="alert" data-testid="class-missing">
          @if (missing()) {
            <h1 class="empty-title">This link doesn't work</h1>
            <p class="empty-text">The class may be over. Ask the person who sent it.</p>
            <a routerLink="/simulations" class="btn btn-secondary mt-6">Explore simulations</a>
          } @else {
            <h1 class="empty-title">The page couldn't load</h1>
            <p class="empty-text">{{ message(error) }}</p>
            <button type="button" class="btn btn-primary mt-6" (click)="invitation.reload()">
              Try again
            </button>
          }
        </section>
      } @else if (invitation.value(); as it) {
        <div class="page-header">
          <div class="min-w-0">
            <p class="eyebrow wrap-anywhere" data-testid="class-name">{{ it.name }}</p>
            <h1 class="page-title wrap-anywhere">{{ it.simulation }}</h1>
            <p class="page-subtitle wrap-anywhere">A simulation from {{ it.by }}</p>
          </div>
        </div>
        @if (it.description) {
          <p class="mb-6 text-sm whitespace-pre-line text-fg-2 wrap-anywhere">
            {{ it.description }}
          </p>
        }
        <section class="card" aria-labelledby="your-copy">
          <h2 id="your-copy" class="section-title text-base">Your copy</h2>
          @if (it.closed && !it.copyId) {
            <p class="mt-2 text-sm text-fg-2" data-testid="class-closed">
              This class takes no new copies.
              @if (!signedIn()) {
                If you have one, sign in to open it.
              }
            </p>
          } @else {
            <p class="mt-2 text-sm text-fg-2">
              {{
                it.copyId
                  ? 'You have a copy, in your Personal workspace.'
                  : 'You get a copy of your own, private in your Personal workspace, to run and change.'
              }}
              The people who can edit the original can see your copy, when you took and last saved
              it, and the comments on it, with your name, picture and handle, until you leave the
              class or delete the copy.
            </p>
          }
          @if (it.copyId; as copyId) {
            <button
              type="button"
              class="btn btn-primary mt-4"
              [disabled]="busy()"
              (click)="open(copyId)"
              data-testid="open-your-copy"
            >
              Open your copy
            </button>
          } @else if (!signedIn()) {
            <button type="button" class="btn btn-primary mt-4" (click)="signIn()">
              {{ it.closed ? 'Sign in' : 'Sign in to take your copy' }}
            </button>
          } @else if (!it.closed) {
            @if (it.room === false) {
              <p class="notice mt-4" data-testid="no-room">
                Your Personal workspace has no room for another simulation.
                <a class="link" [routerLink]="['/w', personal()?.slug, 'simulations']"
                  >Make room there</a
                >, then open this link again.
              </p>
            } @else {
              <button
                type="button"
                class="btn btn-primary mt-4"
                [disabled]="busy()"
                (click)="take()"
                data-testid="take-copy"
              >
                {{ busy() ? 'Making your copy…' : 'Take your copy' }}
              </button>
            }
          }
        </section>
      } @else {
        <div class="flex justify-center py-12" role="status">
          <div class="spinner text-accent-fg" aria-hidden="true"></div>
          <span class="sr-only">Loading</span>
        </div>
      }
    </div>
  `,
})
export class InvitationPage {
  private readonly api = inject(ApiService);
  private readonly auth = inject(AuthService);
  private readonly link = inject(OpenedLink);
  private readonly router = inject(Router);
  private readonly workspaces = inject(WorkspaceService);
  private readonly key = toSignal(inject(ActivatedRoute).fragment, { requireSync: true });

  protected readonly signedIn = this.auth.isAuthenticated;
  protected readonly invitation = rxResource<ClassInvitation, string | undefined>({
    params: () => (this.auth.loading() ? undefined : (this.key() ?? '')),
    stream: ({ params: key }) => {
      this.link.key.set(key);
      return this.api.getClassInvitation();
    },
  });
  protected readonly missing = computed(() => isNotFound(this.invitation.error()));
  protected readonly message = errorMessage;
  protected readonly busy = signal(false);
  protected readonly personal = computed(
    () => this.workspaces.workspaces().find((w) => w.kind === 'Personal') ?? null
  );

  constructor() {
    const title = inject(PageTitle);
    effect(() => {
      const name = this.invitation.hasValue() ? this.invitation.value().simulation : null;
      const failed = this.missing() ? "This link doesn't work" : null;
      untracked(() => title.set(name ?? failed ?? 'Class'));
    });
  }

  protected signIn(): void {
    void this.auth.login(this.router.url);
  }

  protected async take(): Promise<void> {
    if (this.busy()) return;
    this.busy.set(true);
    try {
      const { copyId } = await firstValueFrom(this.api.takeClassCopy());
      await this.open(copyId);
    } catch {
      // The error interceptor explained it, with the way to choose a handle or a plan. The class may have closed meanwhile.
      this.invitation.reload();
    } finally {
      this.busy.set(false);
    }
  }

  protected async open(copyId: string): Promise<void> {
    await this.workspaces.ensureLoaded();
    await this.router.navigate(['/w', this.personal()?.slug, 'simulations', copyId]);
  }
}
