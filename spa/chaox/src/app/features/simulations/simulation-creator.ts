import { Injectable, inject } from '@angular/core';
import { firstValueFrom } from 'rxjs';
import { ApiService } from '@/core/services/api.service';
import { DataFileUploads } from '@/features/data-files/data-file-uploads';
import type { NewSimulation } from './new-simulation';

/** Creates simulations, private to their workspace, with the data files they start with. */
@Injectable({ providedIn: 'root' })
export class SimulationCreator {
  private readonly api = inject(ApiService);
  private readonly uploads = inject(DataFileUploads);

  /** Resolves to the new simulation's ID. */
  async create(
    workspace: string,
    { name, description, sourceCode, gitHubUrl, files = [] }: NewSimulation
  ): Promise<string> {
    const { id } = await firstValueFrom(
      this.api.createSimulation(workspace, {
        name,
        description,
        sourceCode,
        gitHubUrl,
        isPublic: false,
      })
    );
    await this.uploads.save(id, files);
    return id;
  }
}
