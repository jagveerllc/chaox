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

function sameCopy(
  current: Partial<Unsaved> | null | undefined,
  expected: Partial<Unsaved>
): boolean {
  return (
    !!current &&
    current.code === expected.code &&
    current.readme === expected.readme &&
    current.base === expected.base
  );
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
  private mine: Unsaved | null = null;
  /** Before comparison with the saved simulation, which can hide unchanged fields in the offer. */
  private offered: Partial<Unsaved> | null = null;

  /** What an earlier visit left, until the person restores or discards it. */
  readonly offer = signal<(Unsaved & { savedAt: Date }) | null>(null);
  /** The session ended: leaving loses nothing, the copy is there after signing in again. */
  readonly stays = computed(() => !this.auth.isAuthenticated());

  /** Call it with the open simulation whenever something changes. */
  keep(simulation: SimulationDetail, unsaved: Unsaved): void {
    const name = `simulation.${simulation.id}`;
    if (this.name !== name) {
      this.name = name;
      this.mine = null;
      this.offer.set(this.left(name, simulation));
    }
    if (unsaved.code !== null || unsaved.readme !== null) {
      // Unrelated metadata changes shouldn't write over another editor's work.
      if (sameCopy(this.mine, unsaved)) return;
      this.mine = unsaved;
      this.drafts.write(name, unsaved);
    } else if (this.mine) {
      this.remove(this.mine);
      this.mine = null;
    }
  }

  /** The person restored it, or doesn't want it. */
  forget(): void {
    if (this.offered && !this.mine) this.remove(this.offered);
    this.offered = null;
    this.offer.set(null);
  }

  /** Leaving the page with unsaved work was the person's decision, unless the session ended. */
  ngOnDestroy(): void {
    if (this.mine) this.remove(this.mine);
  }

  /** The key is shared across tabs. Never remove a newer edit in place of the copy we saw. */
  private remove(expected: Partial<Unsaved>): void {
    if (!this.name) return;
    const current = this.drafts.read<Partial<Unsaved> | null>(this.name)?.value;
    if (sameCopy(current, expected)) this.drafts.remove(this.name);
  }

  private left(name: string, simulation: SimulationDetail): (Unsaved & { savedAt: Date }) | null {
    const kept = this.drafts.read<Partial<Unsaved> | null>(name);
    this.offered = kept?.value ?? null;
    const changed = (value: unknown, saved: string) =>
      typeof value === 'string' && value !== saved ? value : null;
    const code = changed(kept?.value?.code, simulation.currentSourceCode);
    const readme = changed(kept?.value?.readme, simulation.readme ?? '');
    if (!kept || (code === null && readme === null)) return null;
    return { code, readme, base: String(kept.value?.base), savedAt: kept.savedAt };
  }
}
