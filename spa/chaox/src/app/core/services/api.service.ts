import { Injectable, inject } from '@angular/core';
import {
  HttpClient,
  HttpEvent,
  HttpEventType,
  HttpParams,
  HttpResponse,
} from '@angular/common/http';
import { Observable, filter, map, take } from 'rxjs';
import { inlineErrors, UPLOAD_HTTP } from '@jagveerllc/platform/http';

import type {
  ClassCopy,
  ClassInvitation,
  ComputeReview,
  DeletedSimulation,
  EndNoticeIds,
  Example,
  GalleryQuery,
  ItemComment,
  ListPage,
  OwnComment,
  PageQuery,
  SimulationThumbnail,
  SimulationSummary,
  SimulationDetail,
  SimulationVersionDetail,
  CreateSimulationRequest,
  CreateSimulationResponse,
  ForkSimulationResponse,
  UpdateSimulationCurrentVersionRequest,
  PublishVersionRequest,
  UpdateSimulationVisibilityRequest,
  UpdateSimulationInfoRequest,
  UpdateSimulationReadmeRequest,
  Run,
  CreateRunRequest,
  CheckRequest,
  CheckResult,
  WorkspaceRunsQuery,
  RunsQuery,
  UpdateRunRequest,
  CreateSweepRequest,
  SecretLink,
  SecretLinkKind,
  SharedItem,
  SimulationClass,
  Sweep,
  SweepRunResults,
  WorkspaceSweepsQuery,
  DataFile,
  DataFileList,
} from '@/api/types';

/** A slash-separated path with each segment encoded, such as a recording file's. */
const encodePath = (path: string): string => path.split('/').map(encodeURIComponent).join('/');

/**
 * Core API service for communicating with the Chaox backend.
 * Provides typed HTTP methods for all backend endpoints.
 */
@Injectable({ providedIn: 'root' })
export class ApiService {
  private readonly http = inject(HttpClient);
  private readonly uploadHttp = inject(UPLOAD_HTTP);
  private readonly baseUrl = '/api';

  // ===========================================================================
  // ASSISTANT COMPUTE REQUESTS
  // ===========================================================================

  getComputeReview(id: string): Observable<ComputeReview> {
    return this.http.get<ComputeReview>(`${this.baseUrl}/mcp/reviews/${encodeURIComponent(id)}`, {
      ...inlineErrors(),
    });
  }

  decideComputeReview(id: string, decision: 'approve' | 'reject'): Observable<ComputeReview> {
    return this.http.post<ComputeReview>(
      `${this.baseUrl}/mcp/reviews/${encodeURIComponent(id)}/${decision}`,
      {},
      inlineErrors()
    );
  }

  // ===========================================================================
  // SIMULATIONS
  // ===========================================================================

  /**
   * A page of the public gallery, sorted and narrowed by the query (search, packages, data files, who made them).
   */
  listSimulations(query: GalleryQuery = {}): Observable<ListPage<SimulationSummary>> {
    return this.http.get<ListPage<SimulationSummary>>(`${this.baseUrl}/simulations`, {
      params: galleryParams(query),
      ...inlineErrors(),
    });
  }

  /** A page of a workspace's simulations (any member), narrowed like the gallery. */
  listWorkspaceSimulations(
    slug: string,
    query: GalleryQuery = {}
  ): Observable<ListPage<SimulationSummary>> {
    return this.http.get<ListPage<SimulationSummary>>(`${this.workspaceUrl(slug)}/simulations`, {
      params: galleryParams(query),
      ...inlineErrors(),
    });
  }

  /**
   * Get a simulation by ID.
   */
  getSimulation(id: string): Observable<SimulationDetail> {
    return this.http.get<SimulationDetail>(
      `${this.baseUrl}/simulations/${encodeURIComponent(id)}`,
      inlineErrors()
    );
  }

  /**
   * Get a specific version of a simulation.
   */
  getSimulationVersion(
    simulationId: string,
    versionId: string
  ): Observable<SimulationVersionDetail> {
    return this.http.get<SimulationVersionDetail>(
      `${this.baseUrl}/simulations/${encodeURIComponent(simulationId)}/versions/${encodeURIComponent(versionId)}`,
      inlineErrors()
    );
  }

  /** The examples a new simulation can start from, with their code. */
  listExamples(): Observable<Example[]> {
    return this.http.get<Example[]>(`${this.baseUrl}/simulations/examples`, inlineErrors());
  }

  /**
   * Create a new simulation in a workspace.
   */
  createSimulation(
    slug: string,
    request: CreateSimulationRequest
  ): Observable<CreateSimulationResponse> {
    return this.http.post<CreateSimulationResponse>(
      `${this.workspaceUrl(slug)}/simulations`,
      request,
      {
        ...inlineErrors(),
      }
    );
  }

  /**
   * Update the current (unlocked) version's source code.
   */
  updateSimulationCurrentVersion(
    id: string,
    request: UpdateSimulationCurrentVersionRequest
  ): Observable<HttpResponse<void>> {
    return this.http.put<void>(
      `${this.baseUrl}/simulations/${encodeURIComponent(id)}/current`,
      request,
      { observe: 'response', ...inlineErrors() }
    );
  }

  /**
   * Update simulation visibility (public/private).
   */
  updateSimulationVisibility(
    id: string,
    request: UpdateSimulationVisibilityRequest
  ): Observable<void> {
    return this.http.put<void>(
      `${this.baseUrl}/simulations/${encodeURIComponent(id)}/visibility`,
      request
    );
  }

  /**
   * Update simulation metadata (name, description, GitHub link).
   */
  updateSimulationInfo(id: string, request: UpdateSimulationInfoRequest): Observable<void> {
    return this.http.put<void>(
      `${this.baseUrl}/simulations/${encodeURIComponent(id)}/info`,
      request
    );
  }

  /**
   * Update simulation readme/documentation.
   */
  updateSimulationReadme(id: string, request: UpdateSimulationReadmeRequest): Observable<void> {
    return this.http.put<void>(
      `${this.baseUrl}/simulations/${encodeURIComponent(id)}/readme`,
      request,
      {
        ...inlineErrors(),
      }
    );
  }

  /** Locks the current version and starts the next. */
  publishVersion(id: string, request: PublishVersionRequest): Observable<void> {
    return this.http.post<void>(
      `${this.baseUrl}/simulations/${encodeURIComponent(id)}/versions`,
      request,
      inlineErrors()
    );
  }

  /** Publishes a private checkpoint. The current version stays as it is. */
  publishCheckpoint(id: string, versionId: string, expectedPublic: boolean): Observable<void> {
    return this.http.post<void>(
      `${this.baseUrl}/simulations/${encodeURIComponent(id)}/versions/${encodeURIComponent(versionId)}/publish`,
      { expectedPublic }
    );
  }

  /** Makes a published version a private checkpoint. */
  hideVersion(id: string, versionId: string): Observable<void> {
    return this.http.post<void>(
      `${this.baseUrl}/simulations/${encodeURIComponent(id)}/versions/${encodeURIComponent(versionId)}/hide`,
      null
    );
  }

  /** Moves a simulation to its workspace's Deleted list (Editors). */
  deleteSimulation(id: string): Observable<void> {
    return this.http.delete<void>(`${this.baseUrl}/simulations/${encodeURIComponent(id)}`);
  }

  /** A page of a workspace's Deleted list, the last deleted first (Editors). */
  listDeletedSimulations(slug: string, cursor?: string): Observable<ListPage<DeletedSimulation>> {
    return this.http.get<ListPage<DeletedSimulation>>(
      `${this.workspaceUrl(slug)}/simulations/deleted`,
      { params: cursor ? { cursor } : {}, ...inlineErrors() }
    );
  }

  /** Brings a simulation back from the Deleted list, as it was. */
  restoreSimulation(id: string): Observable<void> {
    return this.http.post<void>(
      `${this.baseUrl}/simulations/${encodeURIComponent(id)}/restore`,
      null
    );
  }

  /** Erases a simulation that is in the Deleted list. */
  deleteSimulationForGood(id: string): Observable<void> {
    return this.http.delete<void>(`${this.baseUrl}/simulations/${encodeURIComponent(id)}`, {
      params: { permanent: true },
    });
  }

  /**
   * Set a simulation's thumbnail (Editors): a PNG drawn from one frame of a run. Refused (409) when the simulation
   * isn't `expectedPublic` any more, because then other people see it than the editor thinks.
   */
  putThumbnail(id: string, png: Blob, expectedPublic: boolean): Observable<SimulationThumbnail> {
    return this.http.put<SimulationThumbnail>(
      `${this.baseUrl}/simulations/${encodeURIComponent(id)}/thumbnail`,
      png,
      {
        params: { expectedPublic },
        headers: { 'Content-Type': 'image/png' },
        ...inlineErrors(),
      }
    );
  }

  removeThumbnail(id: string): Observable<void> {
    return this.http.delete<void>(
      `${this.baseUrl}/simulations/${encodeURIComponent(id)}/thumbnail`
    );
  }

  /**
   * A thumbnail's bytes with the user's credentials (a private simulation's, which an `<img>` can't fetch).
   */
  getThumbnail(thumbnail: SimulationThumbnail): Observable<Blob> {
    return this.http.get(this.thumbnailUrl(thumbnail), {
      responseType: 'blob',
      ...inlineErrors(),
    });
  }

  /** Where a thumbnail is fetched from: its URL, under this app's API base. */
  thumbnailUrl(thumbnail: SimulationThumbnail): string {
    return `${this.baseUrl}${thumbnail.url.replace(/^\/api(?=\/)/, '')}`;
  }

  /**
   * Fork a simulation into a workspace where the user can edit (default: their personal workspace).
   */
  forkSimulation(
    id: string,
    workspace?: string,
    version?: number
  ): Observable<ForkSimulationResponse> {
    return this.http.post<ForkSimulationResponse>(
      `${this.baseUrl}/simulations/${encodeURIComponent(id)}/fork`,
      { workspace: workspace ?? null, ...(version !== undefined ? { version } : {}) },
      {
        ...inlineErrors(),
      }
    );
  }

  // ===========================================================================
  // RUNS AND CHECKS (C11)
  // ===========================================================================

  /**
   * Starts a server run. A quick run is waited for: 201 with the ended run, else 202 with the run so far (poll
   * {@link getRun}). A batch run answers at once. Plan and usage problems (402/403) and
   * `feature-disabled` (404, server runs are off) come back as problems the error interceptor shows.
   */
  createRun(simulationId: string, request: CreateRunRequest): Observable<Run> {
    return this.http.post<Run>(
      `${this.baseUrl}/simulations/${encodeURIComponent(simulationId)}/runs`,
      request
    );
  }

  /**
   * A page of a simulation's runs, newest first (non-members see only the runs of its saved code), kept to those that
   * match the query's filters (C11 "Run list filters").
   */
  listRuns(simulationId: string, query: RunsQuery = {}): Observable<ListPage<Run>> {
    return this.http.get<ListPage<Run>>(
      `${this.baseUrl}/simulations/${encodeURIComponent(simulationId)}/runs`,
      { params: runsParams(query), ...inlineErrors() }
    );
  }

  getRun(runId: string): Observable<Run> {
    return this.http.get<Run>(`${this.baseUrl}/runs/${encodeURIComponent(runId)}`, {
      ...inlineErrors(),
    });
  }

  /**
   * A page of a workspace's runs, newest first; with `scratch`, only the runs without a simulation that agents
   * started (C13, members only). Errors aren't toasted: the page shows them.
   */
  listWorkspaceRuns(slug: string, query: WorkspaceRunsQuery = {}): Observable<ListPage<Run>> {
    const params = runsParams(query);
    return this.http.get<ListPage<Run>>(`${this.workspaceUrl(slug)}/runs`, {
      params: query.scratch ? params.set('scratch', true) : params,
      ...inlineErrors(),
    });
  }

  /**
   * Names a run and keeps a note on it (members of its workspace from Member up): a field left out stays as it is,
   * null or blank removes it. Answers the run as it is now.
   */
  updateRun(runId: string, request: UpdateRunRequest): Observable<Run> {
    return this.http.patch<Run>(`${this.baseUrl}/runs/${encodeURIComponent(runId)}`, request);
  }

  /** Cancels a server run; an ended run comes back as it ended. 503 `RunNotStopped` when it couldn't be stopped. */
  cancelRun(runId: string): Observable<Run> {
    return this.http.post<Run>(`${this.baseUrl}/runs/${encodeURIComponent(runId)}/cancel`, {});
  }

  /** The runs and sweeps whose end the caller gets an email about. Errors aren't shown: the switch stays away. */
  listEndNotices(): Observable<EndNoticeIds> {
    return this.http.get<EndNoticeIds>(`${this.baseUrl}/end-notices`, inlineErrors());
  }

  /** Whether the caller gets an email when the run or sweep ends. */
  setEndNotice(kind: 'run' | 'sweep', id: string, wanted: boolean): Observable<void> {
    const url = `${this.baseUrl}/${kind}s/${encodeURIComponent(id)}/end-notice`;
    return wanted ? this.http.put<void>(url, null) : this.http.delete<void>(url);
  }

  /** Deletes an ended run and its recording. */
  deleteRun(runId: string): Observable<void> {
    return this.http.delete<void>(`${this.baseUrl}/runs/${encodeURIComponent(runId)}`);
  }

  /**
   * One file of a run's C4 recording, with the user's credentials (the interceptors add them). `path` must be a
   * recording path (see `isRecordingPath`); the API answers 404 for anything else. Errors aren't toasted: the
   * caller (the player, a download) reports them.
   */
  getRunFile(runId: string, path: string): Observable<ArrayBuffer> {
    return this.http.get(
      `${this.baseUrl}/runs/${encodeURIComponent(runId)}/files/${encodePath(path)}`,
      {
        responseType: 'arraybuffer',
        ...inlineErrors(),
      }
    );
  }

  /**
   * One file of a run's recording as text, or null when it is larger than `maxBytes`: the download stops as soon as
   * that is known (from its Content-Length, else from what has arrived). Errors aren't toasted.
   */
  getRunFileText(runId: string, path: string, maxBytes: number): Observable<string | null> {
    return this.http
      .get(`${this.baseUrl}/runs/${encodeURIComponent(runId)}/files/${encodePath(path)}`, {
        responseType: 'text',
        observe: 'events',
        reportProgress: true,
        ...inlineErrors(),
      })
      .pipe(
        map((event) => {
          switch (event.type) {
            case HttpEventType.ResponseHeader:
              return Number(event.headers.get('Content-Length') ?? 0) > maxBytes ? null : undefined;
            case HttpEventType.DownloadProgress:
              return event.loaded > maxBytes ? null : undefined;
            case HttpEventType.Response:
              return event.body !== null && event.body.length > maxBytes
                ? null
                : (event.body ?? '');
            default:
              return undefined;
          }
        }),
        filter((text): text is string | null => text !== undefined),
        // The first answer ends the request: a file found too large is no longer downloaded.
        take(1)
      );
  }

  /**
   * Saves a run that ran in the browser: one multipart file part per recording file, named by its C4 path.
   * Errors aren't toasted here (`invalid-recording`, `recording-too-large` are explained by the caller), except
   * plan problems with links, which the error interceptor always shows.
   */
  uploadRun(simulationId: string, files: FormData): Observable<Run> {
    return this.http.post<Run>(
      `${this.baseUrl}/simulations/${encodeURIComponent(simulationId)}/runs/upload`,
      files,
      {
        ...inlineErrors(),
      }
    );
  }

  /**
   * Checks a simulation on the server (import, setup and one step): `source` when given, else its saved
   * source (whose result then becomes the version's parameter schema).
   */
  checkSimulation(simulationId: string, request: CheckRequest = {}): Observable<CheckResult> {
    return this.http.post<CheckResult>(
      `${this.baseUrl}/simulations/${encodeURIComponent(simulationId)}/check`,
      request,
      {
        ...inlineErrors(),
      }
    );
  }

  // ===========================================================================
  // SWEEPS (C15)
  // ===========================================================================

  /**
   * Starts a sweep of a simulation: its runs are queued and the server submits them as run slots free up. Plan,
   * usage and size problems (`max_sweep_runs`) come back as problems the error interceptor shows.
   */
  createSweep(simulationId: string, request: CreateSweepRequest): Observable<Sweep> {
    return this.http.post<Sweep>(
      `${this.baseUrl}/simulations/${encodeURIComponent(simulationId)}/sweeps`,
      request
    );
  }

  /** A page of a simulation's sweeps, newest first. Errors aren't toasted: the list shows them. */
  listSweeps(simulationId: string, query: PageQuery = {}): Observable<ListPage<Sweep>> {
    return this.http.get<ListPage<Sweep>>(
      `${this.baseUrl}/simulations/${encodeURIComponent(simulationId)}/sweeps`,
      { params: pageParams(query), ...inlineErrors() }
    );
  }

  /** A page of a workspace's sweeps; with `scratch`, only those without a simulation (agents' code). */
  listWorkspaceSweeps(slug: string, query: WorkspaceSweepsQuery = {}): Observable<ListPage<Sweep>> {
    const params = pageParams(query);
    return this.http.get<ListPage<Sweep>>(`${this.workspaceUrl(slug)}/sweeps`, {
      params: query.scratch ? params.set('scratch', true) : params,
      ...inlineErrors(),
    });
  }

  getSweep(sweepId: string): Observable<Sweep> {
    return this.http.get<Sweep>(`${this.baseUrl}/sweeps/${encodeURIComponent(sweepId)}`, {
      ...inlineErrors(),
    });
  }

  /** One row per child run, with its run id, parameters and result values. */
  getSweepRunResults(sweepId: string): Observable<SweepRunResults> {
    return this.http.get<SweepRunResults>(
      `${this.baseUrl}/sweeps/${encodeURIComponent(sweepId)}/results`,
      {
        params: { format: 'json', aggregate: 'run' },
        ...inlineErrors(),
      }
    );
  }

  /** The results as CSV: one row per run, or per point (mean, std, min and max over the seeds). */
  getSweepResultsCsv(sweepId: string, aggregate: 'run' | 'point'): Observable<ArrayBuffer> {
    return this.http.get(`${this.baseUrl}/sweeps/${encodeURIComponent(sweepId)}/results`, {
      params: { format: 'csv', aggregate },
      responseType: 'arraybuffer',
      ...inlineErrors(),
    });
  }

  /** An explicit editor-only download. No signed object URL reaches the browser. */
  getSweepInputs(sweepId: string): Observable<Blob> {
    return this.http.get(`${this.baseUrl}/sweeps/${encodeURIComponent(sweepId)}/inputs.zip`, {
      responseType: 'blob',
      ...inlineErrors(),
    });
  }

  /** Cancels the sweep's queued and running runs; answers the sweep as it is after. */
  cancelSweep(sweepId: string): Observable<Sweep> {
    return this.http.post<Sweep>(
      `${this.baseUrl}/sweeps/${encodeURIComponent(sweepId)}/cancel`,
      {}
    );
  }

  /** Deletes the sweep and its runs (cancelling those still going). */
  deleteSweep(sweepId: string): Observable<void> {
    return this.http.delete<void>(`${this.baseUrl}/sweeps/${encodeURIComponent(sweepId)}`);
  }

  // ===========================================================================
  // SECRET LINKS
  // ===========================================================================

  private linksUrl(simulationId: string): string {
    return `${this.baseUrl}/simulations/${encodeURIComponent(simulationId)}/links`;
  }

  /** The simulation's secret links, newest first. Editors only. */
  listSecretLinks(simulationId: string): Observable<SecretLink[]> {
    return this.http.get<SecretLink[]>(this.linksUrl(simulationId), inlineErrors());
  }

  /** The secret link to the draft, or to one run or sweep: the one there is, else a new one. */
  createSecretLink(
    simulationId: string,
    item: { runId?: string; sweepId?: string } = {}
  ): Observable<SecretLink & { url: string }> {
    return this.http.post<SecretLink & { url: string }>(this.linksUrl(simulationId), item);
  }

  /** Switches a secret link off: its address never works again. */
  deleteSecretLink(simulationId: string, linkId: string): Observable<void> {
    return this.http.delete<void>(`${this.linksUrl(simulationId)}/${encodeURIComponent(linkId)}`);
  }

  /** What the secret link of the open page opens (its requests carry the link). */
  getSharedItem(): Observable<SharedItem> {
    return this.http.get<SharedItem>(`${this.baseUrl}/shared`, inlineErrors());
  }

  // ===========================================================================
  // CLASSES
  // ===========================================================================

  private classesUrl(simulationId: string, classId?: string): string {
    const base = `${this.baseUrl}/simulations/${encodeURIComponent(simulationId)}/classes`;
    return classId === undefined ? base : `${base}/${encodeURIComponent(classId)}`;
  }

  /** The simulation's classes, newest first. Editors only. */
  listClasses(simulationId: string): Observable<SimulationClass[]> {
    return this.http.get<SimulationClass[]>(this.classesUrl(simulationId), inlineErrors());
  }

  /** Hands the simulation's saved code and files out to a new class. `X-Chaox-Revision` is the draft's revision after it. */
  createClass(
    simulationId: string,
    request: { name: string; expectedRevision?: string }
  ): Observable<HttpResponse<SimulationClass>> {
    return this.http.post<SimulationClass>(this.classesUrl(simulationId), request, {
      observe: 'response',
    });
  }

  /** Stops new copies, or lets people take them again. */
  changeClass(simulationId: string, classId: string, closed: boolean): Observable<void> {
    return this.http.patch<void>(this.classesUrl(simulationId, classId), { closed });
  }

  /** Ends a class. The copies stay with whoever took them. */
  deleteClass(simulationId: string, classId: string): Observable<void> {
    return this.http.delete<void>(this.classesUrl(simulationId, classId));
  }

  /** The copies in a class, the last one taken first. */
  listClassCopies(
    simulationId: string,
    classId: string,
    page: PageQuery = {}
  ): Observable<ListPage<ClassCopy>> {
    return this.http.get<ListPage<ClassCopy>>(`${this.classesUrl(simulationId, classId)}/copies`, {
      params: pageParams(page),
      ...inlineErrors(),
    });
  }

  removeClassCopy(simulationId: string, classId: string, copyId: string): Observable<void> {
    return this.http.delete<void>(
      `${this.classesUrl(simulationId, classId)}/copies/${encodeURIComponent(copyId)}`
    );
  }

  /** What the class of the open page hands out (its requests carry the class's key). */
  getClassInvitation(): Observable<ClassInvitation> {
    return this.http.get<ClassInvitation>(`${this.baseUrl}/class`, inlineErrors());
  }

  /** Takes the person's copy, or answers the one they have. */
  takeClassCopy(): Observable<{ copyId: string }> {
    return this.http.post<{ copyId: string }>(`${this.baseUrl}/class/copy`, {});
  }

  // ===========================================================================
  // COMMENTS
  // ===========================================================================

  private commentsUrl(kind: SecretLinkKind, id: string): string {
    const items = kind === 'draft' ? 'simulations' : `${kind}s`;
    return `${this.baseUrl}/${items}/${encodeURIComponent(id)}/comments`;
  }

  /** The comments on a draft (by its simulation's ID), a run or a sweep, newest first. */
  listComments(
    kind: SecretLinkKind,
    id: string,
    page: PageQuery = {}
  ): Observable<ListPage<ItemComment>> {
    return this.http.get<ListPage<ItemComment>>(this.commentsUrl(kind, id), {
      params: pageParams(page),
      ...inlineErrors(),
    });
  }

  postComment(
    kind: SecretLinkKind,
    id: string,
    comment: { text: string; step: number | null }
  ): Observable<ItemComment> {
    return this.http.post<ItemComment>(this.commentsUrl(kind, id), comment, inlineErrors());
  }

  /** Everything the signed-in person commented, newest first. */
  listOwnComments(page: PageQuery = {}): Observable<ListPage<OwnComment>> {
    return this.http.get<ListPage<OwnComment>>(`${this.baseUrl}/comments`, {
      params: pageParams(page),
      ...inlineErrors(),
    });
  }

  deleteComment(id: string): Observable<void> {
    return this.http.delete<void>(`${this.baseUrl}/comments/${encodeURIComponent(id)}`);
  }

  // ===========================================================================
  // DATA FILES (C16)
  // ===========================================================================

  private dataUrl(simulationId: string, name?: string): string {
    const base = `${this.baseUrl}/simulations/${encodeURIComponent(simulationId)}/data`;
    return name === undefined ? base : `${base}/${encodeURIComponent(name)}`;
  }

  /**
   * A version's data files and the server's caps; without `version` (a version number), the current version's.
   * Errors aren't toasted: the Files tab shows them.
   */
  listDataFiles(simulationId: string, version?: number | null): Observable<DataFileList> {
    return this.http.get<DataFileList>(this.dataUrl(simulationId), {
      params: version ? { version } : {},
      ...inlineErrors(),
    });
  }

  /**
   * One data file's bytes, with the user's credentials; the response's `ETag` is the file's sha256 (quoted). Errors
   * aren't toasted: the caller (a run, a preview, a download) reports them.
   */
  getDataFile(
    simulationId: string,
    name: string,
    version?: number | null
  ): Observable<HttpResponse<ArrayBuffer>> {
    return this.http.get(this.dataUrl(simulationId, name), {
      params: version ? { version } : {},
      responseType: 'arraybuffer',
      observe: 'response',
      ...inlineErrors(),
    });
  }

  /**
   * Creates or replaces a data file in the simulation's editable version, reporting the upload's progress (the
   * request goes through {@link UPLOAD_HTTP}). The answer is the stored DataFile; `413` `too-large`, `409`
   * `limit-reached` (the file count or the total). Errors aren't toasted, except plan problems with links.
   */
  putDataFile(simulationId: string, name: string, body: Blob): Observable<HttpEvent<DataFile>> {
    return this.uploadHttp.put<DataFile>(this.dataUrl(simulationId, name), body, {
      headers: { 'Content-Type': 'application/octet-stream' },
      reportProgress: true,
      observe: 'events',
      ...inlineErrors(),
    });
  }

  /** Deletes a data file of the simulation's editable version. */
  deleteDataFile(simulationId: string, name: string): Observable<void> {
    return this.http.delete<void>(this.dataUrl(simulationId, name), {
      ...inlineErrors(),
    });
  }

  private workspaceUrl(slug: string): string {
    return `${this.baseUrl}/workspaces/${encodeURIComponent(slug)}`;
  }
}

/** Which page to answer, as query parameters. */
function pageParams({ cursor, limit }: PageQuery): HttpParams {
  let params = new HttpParams();
  if (cursor) params = params.set('cursor', cursor);
  if (limit !== undefined) params = params.set('limit', limit);
  return params;
}

/** A list query's page, filters and order as query parameters (`packages` comma-separated). */
function galleryParams(query: GalleryQuery): HttpParams {
  let params = pageParams(query);
  if (query.packages?.length) params = params.set('packages', query.packages.join(','));
  if (query.hasDataFiles !== undefined && query.hasDataFiles !== null) {
    params = params.set('hasDataFiles', query.hasDataFiles);
  }
  const q = query.q?.trim();
  if (q) params = params.set('q', q);
  if (query.author) params = params.set('author', query.author);
  if (query.following) params = params.set('following', true);
  if (query.sort && query.sort !== 'newest') params = params.set('sort', query.sort);
  return params;
}

/** A run list's page and filters as query parameters: each list comma-separated, `q` only when it isn't blank. */
function runsParams(query: RunsQuery): HttpParams {
  let params = pageParams(query);
  if (query.status?.length) params = params.set('status', query.status.join(','));
  if (query.kind?.length) params = params.set('kind', query.kind.join(','));
  if (query.origin?.length) params = params.set('origin', query.origin.join(','));
  const q = query.q?.trim();
  if (q) params = params.set('q', q);
  return params;
}
