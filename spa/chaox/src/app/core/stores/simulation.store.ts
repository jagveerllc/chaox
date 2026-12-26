import { Injectable, inject, signal, computed } from '@angular/core';
import { Observable, of } from 'rxjs';
import { tap, catchError, map, switchMap } from 'rxjs/operators';
import { errorMessage, problemCode } from '@jagveerllc/platform/http';

import { ApiService } from '../services/api.service';
import type {
  SimulationDetail,
  SimulationVersionDetail,
  DataFile,
  ParamJSON,
  PublishVersionRequest,
  SimulationClass,
} from '@/api/types';

/**
 * State shape for simulation store.
 */
interface SimulationState {
  // Detail state
  currentSimulation: SimulationDetail | null;
  currentVersion: SimulationVersionDetail | null;
  detailLoading: boolean;
  detailError: string | null;
  /** The simulation itself couldn't be had: `not-found` for a 404 (also one the caller may not see). */
  missing: 'not-found' | 'failed' | null;

  // Action state
  saving: boolean;
  saveError: string | null;
  /** The last save or publication was refused because the simulation changed since this page read it. */
  outdated: boolean;
}

const initialState: SimulationState = {
  currentSimulation: null,
  currentVersion: null,
  detailLoading: false,
  detailError: null,
  missing: null,
  saving: false,
  saveError: null,
  outdated: false,
};

/** The simulation a page has open: loading it and its versions, saving its draft and publishing it. */
@Injectable({ providedIn: 'root' })
export class SimulationStore {
  private readonly api = inject(ApiService);
  private detailRequest = 0;

  // ===========================================================================
  // STATE SIGNALS
  // ===========================================================================

  private readonly state = signal<SimulationState>(initialState);

  // Detail state
  readonly currentSimulation = computed(() => this.state().currentSimulation);
  readonly currentVersion = computed(() => this.state().currentVersion);
  readonly detailLoading = computed(() => this.state().detailLoading);
  readonly detailError = computed(() => this.state().detailError);
  readonly missing = computed(() => this.state().missing);

  // Action state
  readonly saving = computed(() => this.state().saving);
  readonly saveError = computed(() => this.state().saveError);
  readonly outdated = computed(() => this.state().outdated);

  // Derived state
  readonly currentSourceCode = computed(() => {
    // Prefer version source code if a specific version is loaded
    const version = this.currentVersion();
    if (version) return version.sourceCode;
    return this.currentSimulation()?.currentSourceCode ?? '';
  });

  // ===========================================================================
  // ACTIONS - DETAIL
  // ===========================================================================

  /**
   * Load a simulation by ID.
   */
  loadSimulation(id: string): Observable<SimulationDetail | null> {
    const requestId = ++this.detailRequest;
    this.patchState({
      detailLoading: true,
      detailError: null,
      missing: null,
      currentSimulation: null,
      currentVersion: null,
    });

    return this.api.getSimulation(id).pipe(
      tap((simulation) => {
        if (requestId !== this.detailRequest) return;
        this.patchState({ currentSimulation: simulation, detailLoading: false });
      }),
      catchError((error) => {
        if (requestId !== this.detailRequest) return of(null);
        this.patchState({
          detailError: errorMessage(error),
          missing: (error as { status?: number }).status === 404 ? 'not-found' : 'failed',
          detailLoading: false,
        });
        return of(null);
      })
    );
  }

  /**
   * Load a specific version of a simulation.
   */
  loadSimulationVersion(
    simulationId: string,
    versionId: string
  ): Observable<SimulationVersionDetail | null> {
    const requestId = ++this.detailRequest;
    this.patchState({ detailLoading: true, detailError: null });

    return this.api.getSimulationVersion(simulationId, versionId).pipe(
      tap((version) => {
        if (requestId !== this.detailRequest) return;
        this.patchState({ currentVersion: version, detailLoading: false });
      }),
      catchError((error) => {
        if (requestId !== this.detailRequest) return of(null);
        this.patchState({ detailError: errorMessage(error), detailLoading: false });
        return of(null);
      })
    );
  }

  /**
   * Update the current version's source code. `schema` is the parameter schema the runtime read from exactly
   * this source (with the runtime's version); without one the server keeps the stored schema when the source
   * didn't change and clears it when it did.
   */
  updateSourceCode(
    id: string,
    sourceCode: string,
    schema?: { paramsSchema: ParamJSON[]; runtimeVersion?: string | null; files?: DataFile[] }
  ): Observable<boolean> {
    this.patchState({ saving: true, saveError: null, outdated: false });

    const request = schema
      ? {
          sourceCode,
          paramsSchema: schema.paramsSchema,
          ...(schema.files
            ? {
                expectedFiles: Object.fromEntries(
                  schema.files.map((file) => [file.name, file.sha256])
                ),
              }
            : {}),
          ...(schema.runtimeVersion ? { runtimeVersion: schema.runtimeVersion } : {}),
        }
      : { sourceCode };
    const loaded = this.currentSimulation();
    const expectedRevision = loaded?.id === id ? loaded.draftRevision : null;
    return this.api
      .updateSimulationCurrentVersion(id, {
        ...request,
        ...(expectedRevision ? { expectedRevision } : {}),
      })
      .pipe(
        tap((response) => {
          // Never overwrite a newer load or discard the guard on a missing response header.
          const current = this.currentSimulation();
          if (current && current.id === id && current.draftRevision === loaded?.draftRevision) {
            const changed = current.currentSourceCode !== sourceCode;
            this.patchState({
              currentSimulation: {
                ...current,
                versions: withDraftFiles(current.versions, schema?.files),
                draftRevision: response.headers.get('X-Chaox-Revision') ?? current.draftRevision,
                currentSourceCode: sourceCode,
                currentParamsSchema: schema
                  ? schema.paramsSchema
                  : changed
                    ? null
                    : (current.currentParamsSchema ?? null),
                currentRuntimeVersion:
                  schema?.runtimeVersion ?? current.currentRuntimeVersion ?? null,
              },
              saving: false,
            });
          } else {
            this.patchState({ saving: false });
          }
        }),
        switchMap(() => of(true)),
        catchError((error) => {
          this.refused(error, errorMessage(error));
          return of(false);
        })
      );
  }

  /** Publishes the draft and loads the next one. Resolves to whether it worked; `saveError` says why not. */
  publishVersion(id: string, request: PublishVersionRequest): Observable<boolean> {
    return this.changeVersions(id, this.api.publishVersion(id, request), 'Failed to publish');
  }

  publishCheckpoint(id: string, versionId: string, expectedPublic: boolean): Observable<boolean> {
    return this.changeVersions(
      id,
      this.api.publishCheckpoint(id, versionId, expectedPublic),
      'Failed to publish'
    );
  }

  hideVersion(id: string, versionId: string): Observable<boolean> {
    return this.changeVersions(id, this.api.hideVersion(id, versionId), 'Failed to hide');
  }

  /**
   * Hands the saved draft out to a new class. That can make it a version of its own: the editor goes on with the draft
   * after it, and keeps what isn't saved.
   */
  createClass(id: string, name: string): Observable<SimulationClass> {
    const loaded = this.currentSimulation();
    const expectedRevision = (loaded?.id === id && loaded.draftRevision) || undefined;
    return this.api.createClass(id, { name, expectedRevision }).pipe(
      tap(({ headers }) =>
        this.patchCurrent(id, {
          draftRevision: headers.get('X-Chaox-Revision') ?? expectedRevision,
        })
      ),
      switchMap(({ body }) =>
        this.api.getSimulation(id).pipe(
          tap(({ versions, currentVersionId }) =>
            this.patchCurrent(id, { versions, currentVersionId })
          ),
          catchError(() => of(null)),
          map(() => body!)
        )
      )
    );
  }

  private changeVersions(
    id: string,
    change: Observable<void>,
    failure: string
  ): Observable<boolean> {
    this.patchState({ saving: true, saveError: null, outdated: false });

    const detailRequest = this.detailRequest;
    return change.pipe(
      tap(() => {
        this.patchState({ saving: false });
        // A response from a previous editor must never replace the currently open model.
        if (detailRequest === this.detailRequest && this.currentSimulation()?.id === id) {
          this.loadSimulation(id).subscribe();
        }
      }),
      switchMap(() => of(true)),
      catchError((error) => {
        this.refused(error, errorMessage(error, { other: failure }));
        return of(false);
      })
    );
  }

  // ===========================================================================
  // UTILITIES
  // ===========================================================================

  /** Updates the loaded simulation in place (what the server changed itself, such as a check's schema). */
  patchCurrent(id: string, patch: Partial<SimulationDetail>, files?: DataFile[]): void {
    const current = this.currentSimulation();
    if (current && current.id === id) {
      this.patchState({
        currentSimulation: {
          ...current,
          ...patch,
          versions: withDraftFiles(patch.versions ?? current.versions, files),
        },
      });
    }
  }

  private refused(error: unknown, saveError: string): void {
    this.patchState({
      saveError,
      saving: false,
      outdated: problemCode(error) === 'draft-conflict',
    });
  }

  /**
   * Patch state helper.
   */
  private patchState(patch: Partial<SimulationState>): void {
    this.state.update((state) => ({ ...state, ...patch }));
  }
}

/** Keep the file manifest attached to the schema that was saved or checked. */
function withDraftFiles(versions: SimulationDetail['versions'], files?: DataFile[]) {
  return files ? versions.map((v) => (v.isLocked ? v : { ...v, dataFiles: files })) : versions;
}
