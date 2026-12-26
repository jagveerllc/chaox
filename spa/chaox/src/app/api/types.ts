/**
 * Chaox API Types
 *
 * Type definitions for backend API responses and requests.
 * These map to the .NET backend DTOs exactly.
 */

import type { CommentView } from '@jagveerllc/platform/comments';
import type { ProfileSummary } from '@jagveerllc/platform/profiles';
import type { WorkspaceRole } from '@jagveerllc/platform/shell';

// =============================================================================
// SIMULATION TYPES
// =============================================================================

/** The supported packages (C7) a simulation can import besides the standard library. */
export const SUPPORTED_PACKAGES = [
  'numpy',
  'scipy',
  'pandas',
  'networkx',
  'simpy',
  'mesa',
] as const;
export type SupportedPackage = (typeof SUPPORTED_PACKAGES)[number];

/**
 * A simulation's thumbnail: a PNG the web app drew from one frame of a run.
 */
export interface SimulationThumbnail {
  /** `/api/simulations/{id}/thumbnail?v=…`: changes with the thumbnail, so it can be cached. */
  url: string;
  sha256: string;
}

/**
 * Simulation summary for list views.
 */
export interface SimulationSummary {
  id: string;
  /** The workspace that owns it. */
  workspaceId: string;
  createdByUserId: string;
  name: string;
  createdAtUtc: string;
  versionCount: number;
  /** Excludes the draft and private checkpoints, even for workspace members. */
  publishedVersionCount: number;
  isPublic: boolean;
  /** The supported packages its latest published version imports (the draft's before it has one). */
  packages?: SupportedPackage[];
  /** Whether that version has data files. */
  hasDataFiles?: boolean;
  thumbnail?: SimulationThumbnail | null;
  description?: string | null;
  /** How many simulations were forked from it (private ones counted, not named). */
  forkCount?: number;
  /** When its shown code was last saved (in a workspace's list, any version's). */
  updatedAtUtc?: string | null;
  /** The person or Team it is by; null while they have no handle. */
  author?: ProfileSummary | null;
  /** A moderator hid it: only its workspace sees it. */
  hidden?: boolean;
}

/** A simulation in its workspace's Deleted list. */
export interface DeletedSimulation {
  id: string;
  name: string;
  /** Until then it can be restored. */
  eraseAtUtc: string;
}

/** Another simulation, by id and name. */
export interface SimulationReference {
  id: string;
  name: string;
}

/** What a secret link opens, and what a comment can be on. */
export type SecretLinkKind = 'draft' | 'run' | 'sweep';

/** `GET /api/shared`: what the link that the request came with opens. */
export interface SharedItem {
  kind: SecretLinkKind;
  simulation: SimulationReference;
  runId: string | null;
  sweepId: string | null;
  /** The class whose copy it is: only those who can edit the simulation that it hands out opened it. */
  class: { name: string; simulationId: string; versionId: string } | null;
}

/** `GET /api/simulations/{id}/links`: one secret link, with its address. */
export interface SecretLink {
  id: string;
  /** `class`: what lets the people behind a class open the draft. */
  kind: SecretLinkKind | 'class';
  /** Null for a class: its link works for nobody else. */
  url: string | null;
  createdAtUtc: string;
  runId: string | null;
  sweepId: string | null;
  /** The run's name, when it has one, or the class's. */
  name: string | null;
  /** When the run or sweep was created. */
  itemCreatedAtUtc: string | null;
  /** How many runs the sweep has. */
  runs: number | null;
}

/** `GET /api/simulations/{id}/classes`: one class that the simulation was handed out to. */
export interface SimulationClass {
  id: string;
  name: string;
  /** Where people take their copies. */
  url: string;
  /** The version that everyone in it gets. */
  versionId: string;
  versionNumber: number;
  /** How many copies are in it now. */
  copies: number;
  /** Nobody can take a copy. */
  closed: boolean;
  createdAtUtc: string;
}

/** `GET /api/simulations/{id}/classes/{classId}/copies`: one copy in a class. */
export interface ClassCopy {
  /** For taking it out of the class. */
  id: string;
  simulationId: string;
  student: ProfileSummary;
  /** Opens the copy as it is saved, for those who can edit the class's simulation. */
  url: string;
  joinedAtUtc: string;
  /** When its code or files were last saved. */
  savedAtUtc: string;
}

/** `GET /api/class`: what the class says whose address the request came with. */
export interface ClassInvitation {
  name: string;
  simulation: string;
  description: string | null;
  /** Whose simulation it is. */
  by: string;
  closed: boolean;
  /** The person's copy, when they took one. */
  copyId: string | null;
  /** Whether their Personal workspace has room for a copy; null without sign-in. */
  room: boolean | null;
}

/** The most characters of a class's name (`SimulationClass.MaxNameLength`). */
export const MAX_CLASS_NAME = 100;

/** `GET /api/{simulations|runs|sweeps}/{id}/comments`. */
export interface ItemComment extends CommentView {
  text: string;
  /** The step of the run that it points to. */
  step: number | null;
}

/** `GET /api/comments`: something the person wrote, wherever it is. */
export interface OwnComment {
  id: string;
  on: SecretLinkKind;
  /** The simulation's name. Null, like `url`, when the person can't open it any more. */
  simulation: string | null;
  /** The page within the app. */
  url: string | null;
  text: string;
  step: number | null;
  createdAt: string;
  /** A moderator hid it. */
  hidden: boolean;
}

/** Which page of a list to answer: the first, or the one after `cursor` (a page's `nextCursor`). */
export interface PageQuery {
  cursor?: string | null;
  /** At most this many items (1 to 100; the server's default is 50). */
  limit?: number;
}

/** A page of a list. `nextCursor` is null on the last one. */
export interface ListPage<T> {
  items: T[];
  nextCursor: string | null;
}

/** The orders a simulation list comes in: newest first, latest code first, or most forked first. */
export type GallerySort = 'newest' | 'updated' | 'forks';

/**
 * What the public gallery (`GET /api/simulations`) and a workspace's list (`GET /api/workspaces/{slug}/simulations`)
 * may be narrowed to.
 */
export interface GalleryQuery extends PageQuery {
  /** Simulations that import every one of these. */
  packages?: readonly SupportedPackage[];
  /** With data files (true) or without (false). */
  hasDataFiles?: boolean | null;
  /** Words every simulation's name or description contains (at most 200 characters). */
  q?: string;
  /** Those of one person or Team, by the ID of their profile. */
  author?: string;
  /** Those of the people and Teams the caller follows (the gallery only). */
  following?: boolean;
  /** The order (newest first when left out). */
  sort?: GallerySort;
}

/**
 * Simulation version summary.
 */
export interface SimulationVersion {
  id: string;
  versionNumber: number;
  isLocked: boolean;
  /** Published, so open to whoever can open the simulation. A locked version that isn't is a private checkpoint. */
  isPublished: boolean;
  createdAtUtc: string;
  lastUpdatedAtUtc: string;
  /** The `chaox` version that last read or ran this version's source, when known. */
  runtimeVersion?: string | null;
  /** What its publisher said changed in it (plain text); null when nothing was said, and on the editable version. */
  notes?: string | null;
  /** The version's data files (C16). */
  dataFiles: DataFile[];
}

/** What publishing the draft does. What it leaves out stays as it is. */
export interface PublishVersionRequest {
  notes?: string;
  /** What the author was shown: publishing something else is refused (409). */
  expectedRevision?: string;
  expectedPublic?: boolean;
  expectedFiles?: Record<string, string>;
  /** Who can open the simulation from now on. */
  isPublic?: boolean;
  /** The versions published before become private checkpoints. */
  hideEarlier?: boolean;
  /** The sha256 of the picture the author was shown. Opening to everyone without it removes the picture. */
  thumbnail?: string;
}

/** The most characters of a version's notes (`SimulationVersion.MaxNotesLength`). */
export const MAX_VERSION_NOTES = 2000;

/**
 * Simulation version with source code.
 */
export interface SimulationVersionDetail extends SimulationVersion {
  sourceCode: string;
  paramsSchema?: ParamJSON[] | null;
}

/**
 * Full simulation detail.
 */
export interface SimulationDetail {
  /** Opaque save and publication precondition, supplied only for workspace drafts. */
  draftRevision?: string | null;
  id: string;
  workspaceId: string;
  /** The owning workspace's slug when the caller is a member of it; null for a public simulation seen from outside. */
  workspaceSlug: string | null;
  /** The caller's role in that workspace, when a member. */
  role: WorkspaceRole | null;
  /** Whether the caller may change it, start runs and check it. */
  canEdit: boolean;
  createdByUserId: string;
  name: string;
  description?: string | null;
  createdAtUtc: string;
  defaultRunSettings?: string | null;
  isPublic: boolean;
  currentVersionId?: string | null;
  /** Python source (`sim.py`, the chaox API). */
  currentSourceCode: string;
  /** The current version's parameter schema; null when unknown. */
  currentParamsSchema?: ParamJSON[] | null;
  currentRuntimeVersion?: string | null;
  readme: string | null;
  versions: SimulationVersion[];
  /** Its thumbnail; null when it has none. */
  thumbnail: SimulationThumbnail | null;
  /** The person or Team it is by; null while they have no handle. */
  author?: ProfileSummary | null;
  /** A moderator hid it: only its workspace sees it. */
  hidden?: boolean;
  /** How many simulations were forked from it (private ones counted, not named). */
  forkCount?: number;
  /** The simulation it was forked from, when the caller may read that one. */
  forkedFrom?: SimulationReference | null;
  /** The Python file on GitHub that its code comes from. */
  gitHubUrl?: string | null;
  /** The name of the class it is a copy of. Only for its workspace. */
  class?: string | null;
}

/**
 * Request to update simulation readme.
 */
export interface UpdateSimulationReadmeRequest {
  readme: string;
  /** The readme that the change started from. */
  expectedReadme: string;
}

/**
 * Request to create a new simulation. Without `sourceCode` it starts from the server's starter.
 */
export interface CreateSimulationRequest {
  name: string;
  description?: string;
  sourceCode?: string;
  paramsSchema?: ParamJSON[];
  runtimeVersion?: string;
  defaultRunSettings?: string;
  isPublic: boolean;
  /** The Python file on GitHub that `sourceCode` comes from. */
  gitHubUrl?: string;
}

/** An example a new simulation can start from (`GET /api/simulations/examples`). */
export interface Example {
  /** Its picture is `/examples/{id}.png`. */
  id: string;
  title: string;
  description: string;
  packages: string[];
  code: string;
}

/**
 * Response from creating a simulation.
 */
export interface CreateSimulationResponse {
  id: string;
}

/**
 * Response from forking a simulation.
 */
export interface ForkSimulationResponse {
  id: string;
}

/**
 * Request to update the current simulation version source. A schema sent with the source replaces the stored
 * one; without one, the server keeps it when the source didn't change and clears it when it did.
 */
export interface UpdateSimulationCurrentVersionRequest {
  expectedRevision?: string;
  /** When saving a schema, the exact files the browser used to compute it. */
  expectedFiles?: Record<string, string>;
  sourceCode: string;
  paramsSchema?: ParamJSON[];
  runtimeVersion?: string;
}

/**
 * Request to update simulation visibility.
 */
export interface UpdateSimulationVisibilityRequest {
  isPublic: boolean;
  /** As in {@link PublishVersionRequest}. */
  thumbnail?: string;
}

/**
 * Request to update simulation metadata (name, description, GitHub link).
 */
export interface UpdateSimulationInfoRequest {
  name: string;
  description?: string;
  /** Without it, the simulation no longer has one. */
  gitHubUrl?: string;
}

// =============================================================================
// DATA FILES (C16)
// =============================================================================

/**
 * A data file of a simulation version, which its code reads with `cx.data(name)`. The bytes are stored by their
 * sha256; `name` follows the name rule (`isDataFileName`).
 */
export interface DataFile {
  name: string;
  size: number;
  sha256: string;
  uploadedAtUtc: string;
}

/** The server's caps on a version's data files (`Data:*`). */
export interface DataLimits {
  maxFileBytes: number;
  maxFiles: number;
  maxTotalBytes: number;
}

/** `GET /api/simulations/{id}/data?version=N`. */
export interface DataFileList {
  /** The version's number (the current one's when none was asked for). */
  version?: number;
  files: DataFile[];
  limits: DataLimits;
}

// =============================================================================
// THE CHAOX RUNTIME (C1, C5)
// =============================================================================

/** A parameter value: what `cx.params` declares (C1). */
export type ParamValue = number | boolean | string;

/** Parameter values by name, as runs take them. */
export type ParamValues = Record<string, ParamValue>;

/** One parameter of a simulation's schema (C1 ParamJSON). */
export interface ParamJSON {
  name: string;
  kind: 'number' | 'integer' | 'boolean' | 'choice';
  default: ParamValue;
  min?: number;
  max?: number;
  step?: number;
  options?: ParamValue[];
  help?: string;
  unit?: string;
  /** It can change while a run goes on (`live=True`). */
  live?: boolean;
}

/** New values of live parameters from a step of a run on. */
export interface RunChange {
  step: number;
  params: ParamValues;
}

/** A simulation's `cx.settings` (steps, dt, record_every). */
export interface RunSettings {
  steps?: number | null;
  dt?: number;
  record_every?: number | null;
}

/** The channels a simulation emits, in order (C2 ChannelIndex). */
export interface ChannelIndex {
  order: string[];
  items: Record<string, { kind: string; [key: string]: unknown }>;
}

/** A simulation error (C1): where it happened, the message and the user's line. */
export interface SimulationError {
  phase: string;
  message: string;
  line?: number | null;
  step?: number | null;
  source_line?: string | null;
  traceback?: string | null;
  /** The data file the simulation reads and doesn't have (C16: only cx.data's FileNotFoundError sets it). */
  data_file?: string | null;
}

/** One problem a check found (C5). */
export interface CheckProblem {
  severity: 'error' | 'warning';
  message: string;
  line?: number | null;
  phase?: string;
  source_line?: string | null;
  traceback?: string | null;
  /** The data file the code reads and the simulation doesn't have (C16), on that warning and the error it causes. */
  data_file?: string | null;
}

/** A server check's result (C5): import, setup and one step. */
export interface CheckResult {
  ok: boolean;
  problems: CheckProblem[];
  params?: ParamJSON[];
  settings?: RunSettings;
  seed?: number;
  channels?: ChannelIndex;
  setup_seconds?: number | null;
  step_seconds?: number | null;
  summary?: Record<string, unknown> | null;
  logs?: { step: number; t: number; level: string; message: string }[];
  /** The runtime version, when the result carries it. */
  chaox?: string;
  /** The check ran past the cloudrunner's limit. */
  timedOut?: boolean;
}

// =============================================================================
// RUNS (C11)
// =============================================================================

export type RunKind = 'quick' | 'batch' | 'browser';
export type RunOrigin = 'web' | 'mcp' | 'ai';
export type RunStatus =
  'queued' | 'running' | 'completed' | 'time_limit' | 'failed' | 'canceled' | 'error';

/** Statuses a run never leaves. */
export const ENDED_RUN_STATUSES: readonly RunStatus[] = [
  'completed',
  'time_limit',
  'failed',
  'canceled',
  'error',
];

/**
 * A server run or a saved browser run, with its recording under `/api/runs/{id}/files/`. A scratch run (C13: an
 * agent ran code that isn't a saved simulation) has no simulation and belongs to its workspace.
 */
export interface Run {
  /** Server-verified run of a public release. Visibility still depends on the simulation. */
  publicationVerified?: boolean;
  id: string;
  /** Null for a scratch run. */
  simulationId: string | null;
  /** The sweep that started it (C15); its runs stay out of the run lists. */
  sweepId: string | null;
  /** The version whose source ran; null for other code (an unsaved draft). */
  simulationVersionId: string | null;
  workspaceId: string;
  createdByUserId: string;
  kind: RunKind;
  origin: RunOrigin;
  status: RunStatus;
  /** What the workspace's members named the run (at most 100 characters); null or absent when unnamed. */
  name?: string | null;
  /** Their note on the run (at most 2,000 characters); null or absent when there is none. */
  note?: string | null;
  codeSha256: string;
  /** The values it started with. */
  params: ParamValues | null;
  /** What changed while it went on; null or absent when nothing did. */
  changes?: RunChange[] | null;
  seed: number;
  steps: number | null;
  dt: number | null;
  recordEvery: number | null;
  resources: { cpuMillicores: number; memoryMb: number; timeLimitSeconds: number } | null;
  stepsCompleted: number;
  summary: Record<string, unknown> | null;
  /** `failed`: the C1 error; `error`: `{message}`. */
  error: SimulationError | { message: string; phase?: string } | null;
  runtimeVersion: string | null;
  hasRecording: boolean;
  createdAtUtc: string;
  startedAtUtc: string | null;
  completedAtUtc: string | null;
  durationSeconds: number | null;
  expiresAtUtc: string | null;
  /**
   * The model calls a server run made so far through the API and their tokens (C18), in lists too, and `capped`: a
   * batch was refused for the run's caps, so its later calls got no answer. Null when it made none and wasn't capped.
   * The replay shows the recording's count instead (run.json `llm`, see `run-llm.ts`).
   */
  llm?: { calls: number; inputTokens: number; outputTokens: number; capped?: boolean } | null;
}

/** `POST /api/simulations/{id}/runs`. Every field is optional. */
export interface CreateRunRequest {
  /** Selects a published version by number, instead of running workspace code. */
  version?: number;
  kind?: 'quick' | 'batch';
  /** Source to run instead of the current version's (the editor's unsaved code). */
  source?: string;
  params?: ParamValues;
  /** New values of live parameters while it goes on. */
  changes?: RunChange[];
  seed?: number;
  steps?: number;
  dt?: number;
  recordEvery?: number;
  /** Batch only. */
  timeLimitSeconds?: number;
  /** Batch only. */
  cpuMillicores?: number;
  /** Batch only. */
  memoryMb?: number;
}

/** `POST .../check`: checks `source`, or the current version's saved source when it is left out. */
export interface CheckRequest {
  /** Refuse checks against a different saved source or set of input files. */
  expectedRevision?: string;
  expectedFiles?: Record<string, string>;
  source?: string;
  params?: ParamValues;
  seed?: number;
}

/** `GET /api/simulations/{id}/runs`. */
export interface RunsQuery extends RunListFilter, PageQuery {}

/** `GET /api/workspaces/{slug}/runs`: `scratch` lists only the runs that have no simulation (C13). */
export interface WorkspaceRunsQuery extends RunsQuery {
  scratch?: boolean;
}

/**
 * The run lists' filters (C11 "Run list filters"): each list keeps runs whose status, kind and origin are among the
 * given ones (empty or absent: any) and whose name or note contains `q` (case ignored).
 */
export interface RunListFilter {
  status?: readonly RunStatus[];
  kind?: readonly RunKind[];
  origin?: readonly RunOrigin[];
  q?: string;
}

/** `PATCH /api/runs/{id}`: a field left out stays as it is; null or blank removes it. */
export interface UpdateRunRequest {
  name?: string | null;
  note?: string | null;
}

// =============================================================================
// SWEEPS (C15)
// =============================================================================

/** A swept parameter's values: a list, or `count` points from `from` to `to` (evenly, or on a log scale). */
export type SweepAxis = ParamValue[] | SweepRange;

export interface SweepRange {
  from: number;
  to: number;
  /** Grid sweeps; a stored grid range is already its list of values. */
  count?: number;
  log?: boolean;
  /** Stored random sweeps and searches: the parameter is an integer (draws are whole numbers). */
  integer?: boolean;
}

/** What a search looks for: the lowest or highest value of a number of the run's result, or the one nearest `aim`. */
export interface SweepGoal {
  metric: string;
  aim?: 'lowest' | 'highest' | number;
}

/**
 * What a sweep runs (C15): every point of the axes' grid (or `samples` random points drawn from them, or `samples` tries
 * of a search for the `goal`) with each of the seeds (1..k for a number, else the list), the other parameters fixed by
 * `params`.
 */
export interface SweepSpec {
  axes: Record<string, SweepAxis>;
  mode: 'grid' | 'random' | 'search';
  /** Search mode only. */
  goal?: SweepGoal;
  /** Random mode: how many points to draw. Search mode: how many settings to try. */
  samples?: number;
  seeds: number | number[];
  params?: ParamValues;
  steps?: number;
  dt?: number;
  kind?: 'quick' | 'batch';
  /** Metrics whose last value goes into the results, next to the summary's numbers. */
  metrics?: string[];
  /** Random and search mode: the seed of the draws (the server chooses one when it isn't given, and records it). */
  sampleSeed?: number;
  /** Batch runs' resources (the batch defaults when left out). */
  timeLimitSeconds?: number;
  cpuMillicores?: number;
  memoryMb?: number;
  /** Stored specs: the number of points. */
  points?: number;
}

/** `POST /api/simulations/{id}/sweeps`: the spec, and the editor's unsaved code as `source`. */
export interface CreateSweepRequest extends SweepSpec {
  source?: string;
}

export type SweepStatus = 'queued' | 'running' | 'completed' | 'partial' | 'canceled' | 'failed';

/** Statuses a sweep never leaves. */
export const ENDED_SWEEP_STATUSES: readonly SweepStatus[] = [
  'completed',
  'partial',
  'canceled',
  'failed',
];

/** The runs and sweeps whose end the caller gets an email about. */
export interface EndNoticeIds {
  runIds: string[];
  sweepIds: string[];
}

/**
 * A sweep and its child runs' progress (C15). A scratch sweep (an agent's code) has no simulation. Its runs go in
 * seed-major order: every point's first seed before any second seed. A search runs each try with all its seeds, and
 * starts a round of tries when the round before has ended.
 */
export interface Sweep {
  /** This experiment retained its exact input manifest when it was submitted. */
  inputsPinned?: boolean;
  id: string;
  simulationId: string | null;
  /** The version whose source ran; null for other code (an unsaved draft). */
  simulationVersionId: string | null;
  workspaceId: string;
  createdByUserId: string;
  origin: RunOrigin;
  kind?: 'quick' | 'batch';
  status: SweepStatus;
  codeSha256: string;
  /**
   * The spec as the server resolved it: seeds as a list, a grid's ranges as their values, the `sampleSeed` of a random
   * sweep or a search, and `points`.
   */
  spec: SweepSpec;
  /** Child runs: in all, ended (failed ones included), and of those the ones without a result. */
  total: number;
  done: number;
  failed: number;
  /** Runs going now. */
  running?: number;
  /** Why it ended early (`partial`: a usage limit; `failed`): `{message, code}`. */
  error?: { message: string; code?: string | null } | null;
  createdAtUtc: string;
  startedAtUtc: string | null;
  completedAtUtc: string | null;
  expiresAtUtc?: string | null;
}

/**
 * One child run in `GET /api/sweeps/{id}/results?format=json&aggregate=run`. `params` holds the point's swept values
 * (the fixed ones are the spec's `params`). `values` holds the summary's numbers (as `summary.key`) and the last
 * value of each of the spec's metrics; empty while the run hasn't ended.
 */
export interface SweepRunRow {
  /** Whether the server compares this run with the others, decided over the full sweep. */
  eligibility: 'common' | 'short' | 'unknown' | 'mixed' | 'incomplete';
  horizon?: { steps: number | null; stepsCompleted: number | null; dt: number | null };
  point: number;
  seed: number;
  status: RunStatus;
  runId: string;
  params: ParamValues;
  values: Record<string, number | null>;
}

export interface SweepRunResults {
  /** The value columns in table order: the spec's metrics, the summary's numbers, other metrics. */
  columns?: string[];
  rows: SweepRunRow[];
  /** A search's: the goal's number for each try it has chosen, by point; null while there is none. */
  goals?: (number | null)[];
}

/** `GET /api/workspaces/{slug}/sweeps`: `scratch` lists only the sweeps that have no simulation. */
export interface WorkspaceSweepsQuery extends PageQuery {
  scratch?: boolean;
}

// =============================================================================
// AI AGENT TYPES (docs/CONTRACTS.md, "AI agent API")
// =============================================================================

/** A message of the conversation, kept by the client and sent with every turn. */
export interface AgentMessage {
  role: 'user' | 'assistant';
  content: string;
}

/** The person's last run of the editor's code. */
export interface AgentLastRun {
  /** A saved or server run, which the agent can read. */
  runId?: string;
  kind?: RunKind;
  status?: RunStatus;
  error?: SimulationError | { message: string; phase?: string } | null;
  summary?: Record<string, unknown> | null;
}

/** What the editor shows when the person sends a message. */
export interface AgentContext {
  code?: string;
  params?: ParamValues;
  settings?: { steps?: number; dt?: number; seed?: number };
  simulationId?: string;
  lastRun?: AgentLastRun;
}

/** `POST /api/workspaces/{slug}/ai/turns`. */
export interface AgentTurnRequest {
  messages: AgentMessage[];
  context?: AgentContext;
  approvedSweep?: AgentSweepPlan;
  /** One of the models in `/api/config`'s `ai.models`; left out: the server's default. */
  model?: string;
}

/** The exact preview the user chose to run, sent outside the model conversation once. */
export interface AgentSweepPlan {
  runs: number;
  arguments: { code: string; [key: string]: unknown };
}

export interface AgentObservation {
  label: string;
  url: string;
}

export type AgentStepStatus = 'started' | 'ok' | 'error';

/** How much a code proposal was verified in its turn: it ran (and passed a check), it passed a check, or neither. */
export type AgentVerification = 'ran' | 'checked' | 'none';

export type AgentDoneReason =
  'code' | 'answer' | 'max-model-calls' | 'time-budget' | 'output-limit';

/** What a turn tells as it goes, until `done`. One that fails ends with a problem instead. */
export type AgentEvent =
  | { event: 'text'; data: { delta: string } }
  | { event: 'step'; data: AgentStep }
  | { event: 'run'; data: { runId: string; status: RunStatus } }
  | { event: 'code'; data: AgentCode }
  | { event: 'usage'; data: AgentUsage }
  | { event: 'done'; data: { reason: AgentDoneReason } };

export interface AgentStep {
  id: string;
  tool: string;
  status: AgentStepStatus;
  summary: string;
  proposedSweep?: AgentSweepPlan | null;
  evidence?: AgentObservation[] | null;
}

export interface AgentCode {
  source: string;
  explanation: string;
  verified: AgentVerification;
  /** The agent handed it over itself; false: the last code it tried when a limit ended the turn. */
  final: boolean;
}

export interface AgentUsage {
  promptTokens: number;
  completionTokens: number;
  modelCalls: number;
  /** The model that answers the turn. */
  model?: string | null;
  /** What the turn counts towards the workspace's usage: its tokens times the model's usage multiplier. */
  aiTokens?: number;
}

/** The immutable proposal reviewed by a signed-in user before an assistant can start compute. */
export interface ComputeReview {
  receiptOnly?: boolean;
  id: string;
  clientName: string;
  kind: 'run' | 'sweep';
  workspace: string;
  workspaceSlug: string;
  simulation: string;
  simulationId: string;
  version: number;
  runCount: number;
  parameters: {
    settings: Record<string, unknown>;
    limitsPerRun: NonNullable<Run['resources']>;
    attachedFiles: number;
  };
  status: 'pending' | 'dispatching' | 'unknown' | 'approved' | 'rejected' | 'expired' | 'failed';
  expiresAt: string;
  url: string | null;
}
