import { Injectable, computed, inject, linkedSignal, signal } from '@angular/core';
import { ToastService } from '@jagveerllc/platform/ui';
import { errorMessage, problemCode } from '@jagveerllc/platform/http';
import { firstValueFrom } from 'rxjs';
import { ApiService } from '@/core/services/api.service';
import { SimulationStore } from '@/core/stores';

/** The readme as it is being written in the editor. The page keeps it, so that it outlives the Info tab. */
@Injectable()
export class ReadmeDraft {
  private readonly api = inject(ApiService);
  private readonly store = inject(SimulationStore);
  private readonly toast = inject(ToastService);

  private readonly saved = computed(() => {
    const simulation = this.store.currentSimulation();
    return { id: simulation?.id ?? null, readme: simulation?.readme ?? '' };
  });
  private readonly simulationId = computed(() => this.saved().id);

  readonly editing = linkedSignal({ source: this.simulationId, computation: () => false });
  /** What was changed stays while the simulation is read again, and so does the readme it started from. */
  private readonly draft = linkedSignal<
    { id: string | null; readme: string },
    { text: string; base: string }
  >({
    source: this.saved,
    computation: (saved, previous) =>
      previous?.source.id === saved.id && previous.value.text !== previous.value.base
        ? previous.value
        : { text: saved.readme, base: saved.readme },
  });
  readonly text = computed(() => this.draft().text);
  readonly saving = signal(false);
  readonly unsaved = computed(() => this.editing() && this.text() !== this.saved().readme);
  /** The readme that somebody else saved meanwhile, until the person keeps one of the two. */
  readonly theirs = signal<string | null>(null);

  write(text: string): void {
    this.draft.update((draft) => ({ ...draft, text }));
  }

  /** Goes on with a text that wasn't saved. */
  restore(text: string): void {
    this.write(text);
    this.editing.set(true);
  }

  cancel(): void {
    const { readme } = this.saved();
    this.draft.set({ text: readme, base: readme });
    this.editing.set(false);
  }

  takeTheirs(): void {
    this.settle();
    this.cancel();
  }

  keepMine(): Promise<boolean> {
    this.settle();
    return this.save();
  }

  /** Resolves to whether it was saved. */
  async save(): Promise<boolean> {
    const id = this.simulationId();
    if (!id) return false;
    const { text: readme, base: expectedReadme } = this.draft();
    this.saving.set(true);
    try {
      await firstValueFrom(this.api.updateSimulationReadme(id, { readme, expectedReadme }), {
        defaultValue: undefined,
      });
    } catch (error) {
      const theirs = problemCode(error) === 'draft-conflict' ? await this.newest(id) : null;
      if (theirs === null) this.toast.error(errorMessage(error));
      else if (this.simulationId() === id) this.theirs.set(theirs);
      return false;
    } finally {
      this.saving.set(false);
    }
    this.draft.update((draft) => ({ ...draft, base: readme }));
    if (this.text() === readme) this.editing.set(false);
    this.toast.success('Readme saved.');
    this.store.patchCurrent(id, { readme });
    return true;
  }

  /** The other one is what is saved now: mine, if it stays, was written with it in view. */
  private settle(): void {
    const id = this.simulationId();
    const readme = this.theirs();
    this.theirs.set(null);
    if (id === null || readme === null) return;
    this.draft.update((draft) => ({ ...draft, base: readme }));
    this.store.patchCurrent(id, { readme });
  }

  private async newest(id: string): Promise<string | null> {
    try {
      return (await firstValueFrom(this.api.getSimulation(id))).readme ?? '';
    } catch {
      return null;
    }
  }
}
