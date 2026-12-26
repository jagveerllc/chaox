import { Injectable, OnDestroy, computed, inject, signal } from '@angular/core';
import { AuthService, DeviceDrafts } from '@jagveerllc/platform/auth';
import type { SimulationDetail } from '@/api/types';

/** What isn't saved in the editor: null for what is as saved. */
export interface Unsaved {
  code: string | null;
  readme: string | null;
  /** The saved code it was written on. */
  base: string;
}

/**
 * What someone changed in the editor and hasn't saved is kept in this browser too, so that a closed tab, a crash or an
 * ended session doesn't lose it. The editor offers it when it opens again. Provided by the page.
 */
@Injectable()
export class UnsavedCopy implements OnDestroy {
  private readonly drafts = inject(DeviceDrafts);
  private readonly auth = inject(AuthService);
  private name: string | null = null;
  /** The copy is this page's. Another tab's isn't touched. */
  private mine = false;

  /** What an earlier visit left, until the person restores or discards it. */
  readonly offer = signal<(Unsaved & { savedAt: Date }) | null>(null);
  /** The session ended: leaving loses nothing, the copy is there after signing in again. */
  readonly stays = computed(() => !this.auth.isAuthenticated());

  /** Call it with the open simulation whenever something changes. */
  keep(simulation: SimulationDetail, unsaved: Unsaved): void {
    const name = `simulation.${simulation.id}`;
    if (this.name !== name) {
      this.name = name;
      this.mine = false;
      this.offer.set(this.left(name, simulation));
    }
    if (unsaved.code !== null || unsaved.readme !== null) {
      this.mine = true;
      this.drafts.write(name, unsaved);
    } else if (this.mine) this.remove();
  }

  /** The person restored it, or doesn't want it. */
  forget(): void {
    this.offer.set(null);
    this.remove();
  }

  /** Leaving the page with unsaved work was the person's decision, unless the session ended. */
  ngOnDestroy(): void {
    if (this.mine) this.remove();
  }

  private remove(): void {
    this.mine = false;
    if (this.name) this.drafts.remove(this.name);
  }

  private left(name: string, simulation: SimulationDetail): (Unsaved & { savedAt: Date }) | null {
    const kept = this.drafts.read<Partial<Unsaved> | null>(name);
    const changed = (value: unknown, saved: string) =>
      typeof value === 'string' && value !== saved ? value : null;
    const code = changed(kept?.value?.code, simulation.currentSourceCode);
    const readme = changed(kept?.value?.readme, simulation.readme ?? '');
    if (!kept || (code === null && readme === null)) return null;
    return { code, readme, base: String(kept.value?.base), savedAt: kept.savedAt };
  }
}
