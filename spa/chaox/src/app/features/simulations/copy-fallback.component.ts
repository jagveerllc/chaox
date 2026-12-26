import { Component, DestroyRef, inject, linkedSignal, input } from '@angular/core';
import { ToastService, copyText } from '@jagveerllc/platform/ui';

/** Keep a denied clipboard write next to its action, including on insecure local origins. */
@Component({
  selector: 'app-copy-fallback',
  host: { class: 'contents' },
  template: `
    @if (manual(); as value) {
      <div class="flex w-full min-w-0 items-end gap-2 py-1">
        <label class="min-w-0 flex-1 text-xs text-fg-2">
          <span role="status">Clipboard unavailable. Copy this {{ value.label }} manually.</span>
          <input
            #field
            readonly
            class="input mt-1 w-full"
            [value]="value.text"
            (focus)="field.select()"
            (click)="field.select()"
            data-testid="manual-copy"
          />
        </label>
        <button type="button" class="btn btn-ghost btn-sm" (click)="manual.set(null)">Done</button>
      </div>
    }
  `,
})
export class CopyFallbackComponent {
  private readonly toast = inject(ToastService);
  private readonly destroyRef = inject(DestroyRef);
  readonly scope = input.required<string>();
  readonly manual = linkedSignal<string, { text: string; label: string } | null>({
    source: this.scope,
    computation: () => null,
  });
  private attempt = 0;

  async copy(text: string, success: string, label = 'link'): Promise<void> {
    const scope = this.scope();
    const attempt = ++this.attempt;
    this.manual.set(null);
    const copied = await copyText(text);
    if (this.destroyRef.destroyed || attempt !== this.attempt || scope !== this.scope()) return;
    if (copied) this.toast.success(success);
    else this.manual.set({ text, label });
  }
}
