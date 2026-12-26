import { Injectable, inject, signal } from '@angular/core';
import { Observable, tap } from 'rxjs';
import { ApiService } from '@/core/services/api.service';

/** The runs and sweeps whose end the person gets an email about. */
@Injectable({ providedIn: 'root' })
export class EndNotices {
  private readonly api = inject(ApiService);
  private readonly list = signal<ReadonlySet<string> | null>(null);
  private loading = false;

  /** Null until they are known. */
  readonly ids = this.list.asReadonly();

  /** Loads them once. A failed request is sent again by the next caller. */
  ensureLoaded(): void {
    if (this.loading || this.list()) return;
    this.loading = true;
    this.api.listEndNotices().subscribe({
      next: ({ runIds, sweepIds }) => this.list.set(new Set([...runIds, ...sweepIds])),
      error: () => (this.loading = false),
    });
  }

  set(kind: 'run' | 'sweep', id: string, wanted: boolean): Observable<void> {
    return this.api.setEndNotice(kind, id, wanted).pipe(
      tap(() =>
        this.list.update((ids) => {
          const next = new Set(ids);
          if (wanted) next.add(id);
          else next.delete(id);
          return next;
        })
      )
    );
  }
}
