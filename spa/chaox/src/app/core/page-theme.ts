import { DestroyRef, DOCUMENT, inject, Injectable, signal } from '@angular/core';

/**
 * The theme the page shows now: the instance's, or the one its reader chose in the menu or in their system. For what
 * can't follow the design tokens by itself, such as the player's page and the code editor.
 */
@Injectable({ providedIn: 'root' })
export class PageTheme {
  private readonly root = inject(DOCUMENT).documentElement;
  readonly current = signal(this.read());

  constructor() {
    const observer = new MutationObserver(() => this.current.set(this.read()));
    observer.observe(this.root, { attributes: true, attributeFilter: ['data-theme'] });
    inject(DestroyRef).onDestroy(() => observer.disconnect());
  }

  private read(): 'dark' | 'light' {
    return this.root.dataset['theme'] === 'light' ? 'light' : 'dark';
  }
}
