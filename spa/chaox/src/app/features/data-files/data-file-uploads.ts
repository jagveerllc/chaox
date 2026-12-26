import { Injectable, inject } from '@angular/core';
import { HttpEventType } from '@angular/common/http';
import { filter, firstValueFrom } from 'rxjs';
import { errorMessage } from '@jagveerllc/platform/http';
import { ToastService } from '@jagveerllc/platform/ui';
import type { DataFile } from '@/api/types';
import { ApiService } from '@/core/services/api.service';

/** Gives a simulation's draft data files that come with its code, rather than one by one from the Files tab. */
@Injectable({ providedIn: 'root' })
export class DataFileUploads {
  private readonly api = inject(ApiService);
  private readonly toast = inject(ToastService);

  /** Saves the files one after another and resolves to those that were. The first one refused ends it, with a message. */
  async save(simulationId: string, files: readonly File[]): Promise<DataFile[]> {
    const saved: DataFile[] = [];
    for (const file of files) {
      try {
        const { body } = await firstValueFrom(
          this.api
            .putDataFile(simulationId, file.name, file)
            .pipe(filter((event) => event.type === HttpEventType.Response))
        );
        if (body) saved.push(body);
      } catch (error) {
        const why = errorMessage(error, { other: 'Try again.' });
        this.toast.error(
          `${file.name} wasn't saved. ${why} You can upload it in the Files tab.`,
          10_000
        );
        break;
      }
    }
    return saved;
  }
}
