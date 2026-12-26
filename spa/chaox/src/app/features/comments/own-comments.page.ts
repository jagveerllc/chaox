import { Component, type ElementRef, inject, signal, viewChild } from '@angular/core';
import { Router, RouterLink } from '@angular/router';
import { CommentRow, type CommentView } from '@jagveerllc/platform/comments';
import { LoadMore, pagedList } from '@jagveerllc/platform/lists';
import { Announcer, LoadErrorComponent } from '@jagveerllc/platform/ui';
import { firstValueFrom, map } from 'rxjs';
import type { OwnComment } from '@/api/types';
import { ApiService } from '@/core/services/api.service';

/** One of the person's comments, with where it is. */
interface Row extends CommentView {
  own: OwnComment;
}

/**
 * Everything the signed-in person commented (`/settings/comments`). A comment stays theirs to delete when its secret link
 * was switched off, and this is where they do it then.
 */
@Component({
  selector: 'app-own-comments-page',
  imports: [CommentRow, LoadErrorComponent, LoadMore, RouterLink],
  template: `
    <div class="page page-narrow">
      <div class="page-header">
        <div>
          <h1 #heading class="page-title focus:outline-none" tabindex="-1">Your comments</h1>
          <p class="page-subtitle">
            You can delete a comment here, also when you can no longer open what it is about.
          </p>
        </div>
      </div>
      @if (list.error(); as error) {
        <app-load-error
          message="Your comments couldn't be loaded."
          [detail]="error"
          [busy]="list.loading()"
          (retry)="list.load()"
        />
      } @else if (list.items().length > 0) {
        <ol #items class="space-y-3" data-testid="own-comments">
          @for (row of list.items(); track row.id) {
            <li class="card">
              <p class="mb-2 text-sm text-fg-3">
                @if (row.own.url; as url) {
                  A {{ row.own.on }} of
                  <a class="link wrap-anywhere" [routerLink]="router.parseUrl(url)">{{
                    row.own.simulation
                  }}</a>
                } @else {
                  A {{ row.own.on }} that you can't open any more
                }
              </p>
              <app-comment-row
                [comment]="row"
                [busy]="deleting() === row.id"
                (remove)="delete(row)"
              />
            </li>
          }
        </ol>
        <app-load-more [list]="list" [within]="items" />
      } @else if (list.loading()) {
        <div class="flex justify-center py-12" role="status">
          <div class="spinner text-accent-fg" aria-hidden="true"></div>
          <span class="sr-only">Loading your comments</span>
        </div>
      } @else {
        <section class="empty-state">
          <h2 class="empty-title">No comments yet</h2>
          <p class="empty-text">What you write about a draft, a run or a sweep is listed here.</p>
        </section>
      }
    </div>
  `,
})
export class OwnCommentsPage {
  protected readonly router = inject(Router);
  private readonly api = inject(ApiService);
  private readonly announcer = inject(Announcer);
  private readonly heading = viewChild.required<ElementRef<HTMLElement>>('heading');

  protected readonly list = pagedList<Row>({
    fetch: (cursor) =>
      firstValueFrom(
        this.api
          .listOwnComments({ cursor })
          .pipe(map((page) => ({ ...page, items: page.items.map(asRow) })))
      ),
    noun: ['comment', 'comments'],
  });
  protected readonly deleting = signal<string | null>(null);

  constructor() {
    void this.list.load();
  }

  protected async delete(row: Row): Promise<void> {
    this.deleting.set(row.id);
    try {
      await firstValueFrom(this.api.deleteComment(row.id));
      this.list.replace(row.id, null);
      this.announcer.announce('Comment deleted.');
      this.heading().nativeElement.focus();
    } catch {
      // The error is in a message already.
    } finally {
      this.deleting.set(null);
    }
  }
}

function asRow(own: OwnComment): Row {
  const { id, text, createdAt, hidden } = own;
  return { id, text, createdAt, hidden, author: null, mine: true, canDelete: true, own };
}
