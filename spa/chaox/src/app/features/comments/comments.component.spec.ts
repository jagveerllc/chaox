import { TestBed } from '@angular/core/testing';
import { HttpTestingController } from '@angular/common/http/testing';
import { StubAuthProvider } from '@jagveerllc/platform/testing';
import { ConfirmService } from '@jagveerllc/platform/ui';
import type { ItemComment } from '@/api/types';
import { answered, provideTestChaox } from '@/core/testing';
import { CommentsComponent } from './comments.component';
import { comment } from './comments.testing';

const BOX = 'textarea';

async function render(auth = new StubAuthProvider().signIn()) {
  TestBed.configureTestingModule({ providers: [provideTestChaox({ auth })] });
  const fixture = TestBed.createComponent(CommentsComponent);
  // A form that isn't in the document doesn't submit.
  document.body.append(fixture.nativeElement);
  fixture.componentRef.setInput('kind', 'run');
  fixture.componentRef.setInput('itemId', 'run-1');
  const element = fixture.nativeElement as HTMLElement;
  const http = TestBed.inject(HttpTestingController);
  const settle = async () => {
    fixture.detectChanges();
    await answered();
    fixture.detectChanges();
  };
  const list = async (items: ItemComment[], url = '/api/runs/run-1/comments') => {
    http.expectOne({ method: 'GET', url }).flush({ items, nextCursor: null });
    await settle();
  };
  await settle();
  return {
    fixture,
    element,
    http,
    settle,
    list,
    set: async (name: string, value: unknown) => {
      fixture.componentRef.setInput(name, value);
      await settle();
    },
    box: () => element.querySelector<HTMLTextAreaElement>(BOX)!,
    atStep: () => element.querySelector<HTMLInputElement>('[data-testid="comment-at-step"]'),
    write: async (text: string) => {
      const box = element.querySelector<HTMLTextAreaElement>(BOX)!;
      box.value = text;
      box.dispatchEvent(new Event('input'));
      await settle();
    },
    press: async (name: string) => {
      [...element.querySelectorAll('button')].find((b) => b.textContent.trim() === name)!.click();
      await settle();
    },
    texts: () =>
      [...element.querySelectorAll('app-comment-row article > p')].map((p) => p.textContent.trim()),
  };
}

describe('CommentsComponent', () => {
  beforeEach(() => localStorage.clear());

  it('shows the comments to someone without an account, and lets them sign in to write', async () => {
    const { element, list, texts } = await render(new StubAuthProvider());
    expect(element.querySelector('[role="status"]')?.textContent).toContain('Loading the comments');
    await list([comment()]);
    expect(texts()).toEqual(['Why does it slow down?']);
    expect(element.querySelector(BOX)).toBeNull();
    expect(element.textContent).toContain('Sign in to comment');
  });

  it('posts a comment that points to the step on screen when the box is ticked', async () => {
    const { element, http, list, set, atStep, box, write, press, settle, texts } = await render();
    await list([comment()]);
    expect(element.textContent).toContain('anyone with a secret link to this run');
    expect(atStep()).toBeNull();
    await set('step', 0);
    expect(atStep()?.closest('label')?.textContent?.trim()).toBe('At step 0');
    await set('step', 1200);
    atStep()!.click();
    await settle();
    // The replay goes on, the comment stays where it was.
    await set('step', 1300);
    expect(atStep()?.closest('label')?.textContent?.trim()).toBe('At step 1,200');

    await write('Look here');
    await press('Post comment');
    const post = http.expectOne({ method: 'POST', url: '/api/runs/run-1/comments' });
    expect(post.request.body).toEqual({ text: 'Look here', step: 1200 });
    post.flush(comment({ id: 'c2', text: 'Look here', step: 1200, mine: true, canDelete: true }));
    await settle();
    expect(texts()).toEqual(['Step 1,200 Look here', 'Why does it slow down?']);
    expect(box().value).toBe('');
    expect(atStep()!.checked).toBe(false);
  });

  it('goes to the step of a comment', async () => {
    const { fixture, list, press } = await render();
    const seen: number[] = [];
    fixture.componentInstance.seek.subscribe((step) => seen.push(step));
    await list([comment({ step: 0 }), comment({ id: 'c2', step: 12 })]);
    await press('Step 0');
    await press('Step 12');
    expect(seen).toEqual([0, 12]);
  });

  it('keeps what was written when it fails, and on this device until it is posted', async () => {
    const { http, element, list, write, press, set, box, settle } = await render();
    await list([]);
    expect(element.querySelector('[data-testid="no-comments"]')).not.toBeNull();
    await write('A long thought');
    await press('Post comment');
    http
      .expectOne({ method: 'POST', url: '/api/runs/run-1/comments' })
      .flush({ detail: 'Wait a minute.' }, { status: 429, statusText: 'Too Many Requests' });
    await settle();
    expect(box().value).toBe('A long thought');
    expect(element.querySelector('.field-error')?.textContent).toBe('Wait a minute.');

    // Another run has a text of its own.
    await set('itemId', 'run-2');
    await list([], '/api/runs/run-2/comments');
    expect(box().value).toBe('');
    expect(element.querySelector('.field-error')).toBeNull();
    await set('itemId', 'run-1');
    await list([]);
    expect(box().value).toBe('A long thought');

    await press('Post comment');
    http
      .expectOne({ method: 'POST', url: '/api/runs/run-1/comments' })
      .flush(comment({ mine: true }));
    await settle();
    expect(Object.keys(localStorage).filter((key) => key.includes('comment.'))).toEqual([]);
  });

  it('deletes a comment once that is confirmed, and puts the focus on the heading', async () => {
    const { http, list, press, settle, texts } = await render();
    vi.spyOn(TestBed.inject(ConfirmService), 'ask').mockResolvedValue(true);
    await list([comment(), comment({ id: 'c2', text: 'Mine', mine: true, canDelete: true })]);
    await press('Delete');
    http.expectOne({ method: 'DELETE', url: '/api/comments/c2' }).flush(null);
    await settle();
    expect(texts()).toEqual(['Why does it slow down?']);
    expect(document.activeElement?.textContent?.trim()).toBe('Comments');
  });

  it('says that the comments are missing, and tries again', async () => {
    const { http, element, list, press, settle, texts } = await render();
    http
      .expectOne('/api/runs/run-1/comments')
      .flush(null, { status: 403, statusText: 'Forbidden' });
    await settle();
    expect(element.querySelector('[data-testid="no-comments"]')).toBeNull();
    await press('Try again');
    await list([comment()]);
    expect(texts()).toHaveLength(1);
  });
});
