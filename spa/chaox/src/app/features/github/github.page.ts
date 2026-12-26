import {
  Component,
  DOCUMENT,
  DestroyRef,
  computed,
  effect,
  inject,
  resource,
  signal,
  untracked,
  viewChild,
} from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';
import { Meta } from '@angular/platform-browser';
import { ActivatedRoute, Router, RouterLink } from '@angular/router';
import { AuthService } from '@jagveerllc/platform/auth';
import { PageTitle } from '@jagveerllc/platform/shell';
import { ToastService } from '@jagveerllc/platform/ui';
import { APP_CONFIG } from '@/core/settings';
import { WorkspaceService } from '@/core/workspace.service';
import { DataFilesStore } from '@/features/data-files/data-files.store';
import { LocalDataFiles } from '@/features/data-files/local-data-files';
import { CopyFallbackComponent } from '@/features/simulations/copy-fallback.component';
import { reportRequestError } from '@/features/simulations/runs';
import { SimulationCreator } from '@/features/simulations/simulation-creator';
import {
  type PreviewedSimulation,
  SimulationPreviewComponent,
} from '@/features/simulations/simulation-preview.component';
import {
  GITHUB_LINK_HINT,
  badgeMarkdown,
  fetchSimulation,
  fileName,
  gitHubUrl,
  parseGitHubLink,
} from './github';

/**
 * A Python file on GitHub, at GitHub's own address after `/github/`. Anyone can write such a link and nobody here has
 * checked the code, so it is only fetched for someone who is signed in, and runs only when they press Run.
 */
@Component({
  selector: 'app-github-page',
  host: { class: 'flex min-h-0 flex-1 flex-col' },
  providers: [LocalDataFiles, { provide: DataFilesStore, useExisting: LocalDataFiles }],
  imports: [CopyFallbackComponent, RouterLink, SimulationPreviewComponent],
  template: `
    @if (!file()) {
      <section class="empty-state my-auto">
        <h1 class="empty-title">This address isn't a Python file's on GitHub</h1>
        <p class="empty-text wrap-anywhere">{{ hint }}</p>
        <a routerLink="/simulations" class="btn btn-secondary mt-6">Explore simulations</a>
      </section>
    } @else if (!auth.isAuthenticated()) {
      <section class="empty-state my-auto" data-testid="github-signed-out">
        <h1 class="empty-title wrap-anywhere">{{ name() }}</h1>
        <p class="empty-text wrap-anywhere">
          A simulation from
          <a [href]="url()" class="link" rel="noopener noreferrer">{{ file()!.repository }}</a> on
          GitHub. {{ appName }} hasn't checked its code. Sign in to look at it and run it.
        </p>
        <button type="button" class="btn btn-primary mt-6" (click)="signIn()">Sign in</button>
      </section>
    } @else if (found.error(); as error) {
      <section class="empty-state my-auto" role="alert" data-testid="github-error">
        <h1 class="empty-title wrap-anywhere">{{ name() }} couldn't be opened</h1>
        <p class="empty-text wrap-anywhere">{{ error.message }}</p>
        <button type="button" class="btn btn-primary mt-6" (click)="found.reload()">
          Try again
        </button>
      </section>
    } @else if (simulation(); as it) {
      <app-simulation-preview [simulation]="it" [detail]="origin()" [waits]="true">
        <a [href]="url()" target="_blank" rel="noopener noreferrer" class="btn btn-ghost btn-sm"
          >View on GitHub<span class="sr-only"> (opens in a new tab)</span></a
        >
        <button
          type="button"
          class="btn btn-ghost btn-sm max-sm:hidden"
          title="Copy a badge for the repository's readme that opens this page"
          (click)="copyBadge()"
          data-testid="copy-badge"
        >
          Copy badge
        </button>
        <button
          type="button"
          class="btn btn-secondary btn-sm"
          [disabled]="saving()"
          (click)="save()"
          data-testid="save-copy"
        >
          {{ saving() ? 'Saving…' : 'Save a copy' }}
        </button>
        <app-copy-fallback [scope]="url()" />
      </app-simulation-preview>
    } @else {
      <div class="flex flex-1 items-center justify-center" role="status">
        <div class="spinner text-accent-fg" aria-hidden="true"></div>
        <span class="sr-only">Getting it from GitHub</span>
      </div>
    }
  `,
})
export class GitHubPage {
  protected readonly auth = inject(AuthService);
  private readonly router = inject(Router);
  private readonly toast = inject(ToastService);
  private readonly workspaces = inject(WorkspaceService);
  private readonly creator = inject(SimulationCreator);
  private readonly dataFiles = inject(LocalDataFiles);
  private readonly config = inject(APP_CONFIG);
  protected readonly appName = this.config.app.name;
  private readonly data = this.config.settings.data;
  private readonly document = inject(DOCUMENT);
  private readonly clipboard = viewChild(CopyFallbackComponent);

  private readonly segments = toSignal(inject(ActivatedRoute).url, { requireSync: true });
  protected readonly file = computed(() =>
    parseGitHubLink(
      `https://github.com/${this.segments()
        .map(({ path }) => encodeURIComponent(path))
        .join('/')}`
    )
  );
  protected readonly name = computed(() => {
    const file = this.file();
    return file ? fileName(file) : 'GitHub';
  });
  protected readonly url = computed(() => {
    const file = this.file();
    return file ? gitHubUrl(file) : '';
  });
  protected readonly hint = GITHUB_LINK_HINT;
  protected readonly origin = computed(
    () => `From ${this.file()?.repository} on GitHub. ${this.appName} hasn't checked its code.`
  );

  protected readonly found = resource({
    params: () => (this.auth.isAuthenticated() && this.file()) || undefined,
    loader: async ({ params: file }) => {
      const found = await fetchSimulation(file, this.data.enabled ? this.data : null);
      await this.dataFiles.show(found.files);
      return found;
    },
  });
  protected readonly simulation = computed<PreviewedSimulation | null>(() => {
    if (!this.found.hasValue()) return null;
    const { name, description, sourceCode } = this.found.value();
    return {
      id: '',
      name,
      description,
      currentSourceCode: sourceCode,
      readme: null,
      thumbnail: null,
    };
  });
  protected readonly saving = signal(false);

  constructor() {
    // Search engines leave it out: the file's own page on GitHub is the one to find.
    const meta = inject(Meta);
    meta.addTag({ name: 'robots', content: 'noindex' });
    inject(DestroyRef).onDestroy(() => meta.removeTag('name="robots"'));

    const title = inject(PageTitle);
    effect(() => {
      const name = this.simulation()?.name ?? this.name();
      untracked(() => title.set(name));
    });
  }

  protected signIn(): void {
    void this.auth.login(this.router.url);
  }

  protected async copyBadge(): Promise<void> {
    const file = this.file();
    if (!file) return;
    await this.clipboard()?.copy(
      badgeMarkdown(this.document.location.origin, file),
      "Badge copied. Paste it into the repository's readme.",
      'badge'
    );
  }

  /** Creates a private simulation from what the page shows and opens it in the editor. */
  protected async save(): Promise<void> {
    if (this.saving() || !this.found.hasValue()) return;
    const simulation = this.found.value();
    this.saving.set(true);
    try {
      await this.workspaces.ensureLoaded();
      const workspace = this.workspaces.forCopies();
      if (!workspace) throw new Error('No workspace to save it in');
      const id = await this.creator.create(workspace.slug, simulation);
      this.toast.success(`Saved in ${workspace.name}. Opening your copy…`);
      await this.router.navigate(['/w', workspace.slug, 'simulations', id]);
    } catch (error) {
      reportRequestError(error, this.toast, this.workspaces, "The copy couldn't be saved.");
    } finally {
      this.saving.set(false);
    }
  }
}
