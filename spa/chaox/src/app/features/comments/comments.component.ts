import {
  Component,
  type ElementRef,
  Injector,
  afterNextRender,
  computed,
  effect,
  inject,
  input,
  linkedSignal,
  output,
  signal,
  untracked,
  viewChild,
} from '@angular/core';
import { ActivatedRoute, Router } from '@angular/router';
import { AuthService, DeviceDrafts } from '@jagveerllc/platform/auth';
import { CommentBox, CommentRow } from '@jagveerllc/platform/comments';
import { errorMessage } from '@jagveerllc/platform/http';
import { LoadMore, pagedList } from '@jagveerllc/platform/lists';
import { Announcer, LoadErrorComponent } from '@jagveerllc/platform/ui';
import { firstValueFrom } from 'rxjs';
import { RegionNumberPipe } from '@jagveerllc/platform/i18n';
import type { ItemComment, SecretLinkKind } from '@/api/types';
import { ApiService } from '@/core/services/api.service';

/** In the address of a notification: show the comments of what it opens. */
const ASKED = 'comments';

/** The address asks for the comments on the draft, not for those on a run or sweep of it. */
export function draftCommentsAsked(route: ActivatedRoute): boolean {
  const query = route.snapshot.queryParamMap;
  return query.has(ASKED) && !query.has('run') && !query.has('sweep');
}

/**
 * What its workspace and the people with its secret link say about one draft, run or sweep, below what it shows. A page
 * has it only for those. Someone without an account reads it, and signs in to write.
 */
@Component({
  selector: 'app-comments',
  imports: [CommentBox, CommentRow, LoadErrorComponent, LoadMore, RegionNumberPipe],
  host: { class: 'block', 'data-testid': 'comments' },
  template: `
    <section [attr.aria-labelledby]="'comments-on-' + kind()">
      <div
        #heading
        [id]="'comments-on-' + kind()"
        class="section-title scroll-mt-4 text-base focus:outline-none"
        role="heading"
        tabindex="-1"
        [attr.aria-level]="headingLevel()"
      >
        Comments
      </div>
      <app-comment-box
        class="mt-3"
        [(text)]="text"
        [audience]="audience()"
        [busy]="sending()"
        [error]="problem()"
        (send)="post($event)"
      >
        @let at = pointsTo() ?? step();
        @if (at !== null) {
          <label class="flex cursor-pointer items-center gap-2 text-sm text-fg-2">
            <input
              type="checkbox"
              class="checkbox"
              data-testid="comment-at-step"
              [checked]="pointsTo() !== null"
              (change)="pointsTo.set(pointsTo() === null ? at : null)"
            />
            At step {{ at | regionNumber }}
          </label>
        }
      </app-comment-box>
      <div class="mt-5">
        @if (list.error(); as error) {
          <app-load-error
            [compact]="true"
            message="The comments couldn't be loaded."
            [detail]="error"
            [busy]="list.loading()"
            (retry)="list.load()"
          />
        } @else if (list.items().length > 0) {
          <ol #items class="divide-y divide-line border-t border-line">
            @for (comment of list.items(); track comment.id) {
              <li class="py-4">
                <app-comment-row
                  [comment]="comment"
                  [busy]="deleting() === comment.id"
                  (remove)="delete(comment)"
                >
                  @if (comment.step !== null) {
                    <button
                      commentLead
                      type="button"
                      class="link mono mr-2 text-xs"
                      data-testid="comment-step"
                      (click)="seek.emit(comment.step)"
                    >
                      Step {{ comment.step | regionNumber }}
                    </button>
                  }
                </app-comment-row>
              </li>
            }
          </ol>
          <app-load-more [list]="list" [within]="items" [quiet]="true" />
        } @else if (list.loading()) {
          <p class="flex items-center gap-2 text-sm text-fg-3" role="status">
            <span class="spinner spinner-sm text-accent-fg" aria-hidden="true"></span>
            Loading the comments…
          </p>
        } @else {
          <p class="text-sm text-fg-3" data-testid="no-comments">No comments yet.</p>
        }
      </div>
    </section>
  `,
})
export class CommentsComponent {
  readonly kind = input.required<SecretLinkKind>();
  /** The run's or sweep's ID, or that of the draft's simulation. */
  readonly itemId = input.required<string>();
  /** The step on screen, which a comment can point to. */
  readonly step = input<number | null>(null);
  readonly headingLevel = input(2);
  /** The class whose copy the draft is: those who can edit what it hands out read the comments too. */
  readonly className = input<string | null>(null);
  /** Show this step: someone clicked the one that a comment points to. */
  readonly seek = output<number>();

  private readonly api = inject(ApiService);
  private readonly auth = inject(AuthService);
  private readonly drafts = inject(DeviceDrafts);
  private readonly announcer = inject(Announcer);
  private readonly router = inject(Router);
  private readonly route = inject(ActivatedRoute);
  private readonly injector = inject(Injector);
  private readonly heading = viewChild.required<ElementRef<HTMLElement>>('heading');

  protected readonly list = pagedList<ItemComment>({
    fetch: (cursor) =>
      firstValueFrom(this.api.listComments(this.kind(), this.itemId(), { cursor })),
    noun: ['comment', 'comments'],
  });
  protected readonly audience = computed(() => {
    const behind = this.className();
    return `Everyone in its workspace can read your comment, and so can ${
      behind ? `the people behind the class ${behind} and ` : ''
    }anyone with a secret link to this ${this.kind()}, even without an account.`;
  });

  /** Another thing, or another person who looks at it, starts over. */
  private readonly about = computed(() => ({
    person: this.auth.userId(),
    draft: `comment.${this.kind()}.${this.itemId()}`,
  }));
  protected readonly text = linkedSignal(() => {
    const kept = this.drafts.read<unknown>(this.about().draft)?.value;
    return typeof kept === 'string' ? kept : '';
  });
  /** The step that the comment being written points to. */
  protected readonly pointsTo = linkedSignal<unknown, number | null>({
    source: this.about,
    computation: () => null,
  });
  protected readonly sending = signal(false);
  protected readonly problem = signal('');
  protected readonly deleting = signal<string | null>(null);

  constructor() {
    effect(() => {
      this.about();
      if (!this.auth.loading()) untracked(() => void this.load());
    });
    effect(() => {
      const text = this.text();
      const { draft } = untracked(this.about);
      if (text.trim()) this.drafts.write(draft, text);
      else this.drafts.remove(draft);
    });
  }

  protected async post(text: string): Promise<void> {
    const about = this.about();
    this.sending.set(true);
    this.problem.set('');
    try {
      const comment = await firstValueFrom(
        this.api.postComment(this.kind(), this.itemId(), { text, step: this.pointsTo() })
      );
      if (about !== this.about()) return this.drafts.remove(about.draft);
      this.list.items.update((items) => [comment, ...items]);
      this.text.set('');
      this.pointsTo.set(null);
      this.announcer.announce('Comment posted.');
    } catch (error) {
      this.problem.set(errorMessage(error));
    } finally {
      this.sending.set(false);
    }
  }

  protected async delete(comment: ItemComment): Promise<void> {
    this.deleting.set(comment.id);
    try {
      await firstValueFrom(this.api.deleteComment(comment.id));
      this.list.replace(comment.id, null);
      this.announcer.announce('Comment deleted.');
      this.heading().nativeElement.focus();
    } catch {
      // The error is in a message already.
    } finally {
      this.deleting.set(null);
    }
  }

  private async load(): Promise<void> {
    this.problem.set('');
    if (!(await this.list.load()) || !this.route.snapshot.queryParamMap.has(ASKED)) return;
    // Once the comments are there, and with them the room to scroll.
    afterNextRender(
      () => {
        const heading = this.heading().nativeElement;
        heading.scrollIntoView();
        heading.focus({ preventScroll: true });
      },
      { injector: this.injector }
    );
    void this.router.navigate([], {
      relativeTo: this.route,
      queryParams: { [ASKED]: null },
      queryParamsHandling: 'merge',
      preserveFragment: true,
      replaceUrl: true,
    });
  }
}
