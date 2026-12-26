import { Component, inject, input, signal } from '@angular/core';
import { LinkSharing, ToastService } from '@jagveerllc/platform/ui';
import { finalize } from 'rxjs';
import { ApiService } from '@/core/services/api.service';

/** Shares one run or sweep with a secret link. For editors; the Share window lists the links and switches them off. */
@Component({
  selector: 'app-secret-link-button',
  host: { class: 'contents' },
  template: `
    <button
      type="button"
      class="btn btn-ghost btn-sm"
      [disabled]="busy()"
      [title]="'Copies a link that opens this ' + kind() + ' for anyone, without an account'"
      (click)="share()"
      data-testid="secret-link"
    >
      Secret link
    </button>
  `,
})
export class SecretLinkButtonComponent {
  private readonly api = inject(ApiService);
  private readonly sharing = inject(LinkSharing);
  private readonly toast = inject(ToastService);

  readonly simulationId = input.required<string>();
  readonly kind = input.required<'run' | 'sweep'>();
  /** The run's or the sweep's ID. */
  readonly itemId = input.required<string>();

  protected readonly busy = signal(false);

  protected share(): void {
    const kind = this.kind();
    const item = kind === 'run' ? { runId: this.itemId() } : { sweepId: this.itemId() };
    this.busy.set(true);
    this.api
      .createSecretLink(this.simulationId(), item)
      .pipe(finalize(() => this.busy.set(false)))
      .subscribe({
        next: async ({ url }) => {
          if ((await this.sharing.share({ title: `Simulation ${kind}`, url })) === 'copied')
            this.toast.success(
              `Link copied. Anyone who has it can see this ${kind} and its code. Share lists it, to switch it off.`
            );
        },
        // The interceptor has said why.
        error: () => undefined,
      });
  }
}
