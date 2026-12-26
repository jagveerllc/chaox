import { type ToastService } from '@jagveerllc/platform/ui';
import { asProblem, errorMessage, problemLinks } from '@jagveerllc/platform/http';
import { formatDate } from '@jagveerllc/platform/i18n';
import type { WorkspaceService } from '@/core/workspace.service';
import {
  ENDED_RUN_STATUSES,
  type Run,
  type RunListFilter,
  type RunStatus,
  type SimulationError,
} from '@/api/types';
import { changesCount } from './run-changes';

/** The run hasn't ended: it can be cancelled, and its status is polled. */
export function isActiveRun(run: Pick<Run, 'status'>): boolean {
  return !ENDED_RUN_STATUSES.includes(run.status);
}

const STATUS_LABELS: Record<RunStatus, string> = {
  queued: 'Waiting for a machine',
  running: 'Running',
  completed: 'Completed',
  time_limit: 'Time limit',
  failed: 'Failed',
  canceled: 'Canceled',
  error: 'Error',
};

export function runStatusLabel(status: RunStatus): string {
  return STATUS_LABELS[status] ?? status;
}

/** Green done, red failed, amber stopped early or waiting, blue running. */
export function runStatusBadge(status: RunStatus): string {
  switch (status) {
    case 'completed':
      return 'badge-success';
    case 'failed':
    case 'error':
      return 'badge-danger';
    case 'running':
      return 'badge-info';
    case 'canceled':
      return '';
    default:
      return 'badge-warning';
  }
}

export function runKindLabel(run: Pick<Run, 'kind'>): string {
  return run.kind === 'browser' ? 'Browser' : run.kind === 'batch' ? 'Batch' : 'Quick';
}

/** Who started a run that a person didn't start in the web app: an agent over MCP, or the in-app AI. */
export function runOriginLabel(run: Pick<Run, 'origin'>): string | null {
  switch (run.origin) {
    case 'mcp':
      return 'via MCP';
    case 'ai':
      return 'via AI';
    default:
      return null;
  }
}

/** The origin label's longer form, for its title. */
export function runOriginTitle(run: Pick<Run, 'origin'>): string {
  return run.origin === 'mcp'
    ? 'Started by an agent over MCP'
    : run.origin === 'ai'
      ? 'Started by the AI assistant'
      : '';
}

/** What a run is called: its name, else when it was created (`Run of Nov 2, 10:00 AM`). */
export function runTitle(run: Pick<Run, 'name' | 'createdAtUtc'>): string {
  return run.name?.trim() || `Run of ${formatDate(run.createdAtUtc, 'monthDayTime')}`;
}

/** The runs list's status filter: any, or one group of statuses. */
export type RunStatusFilter = '' | 'running' | 'finished' | 'failed' | 'canceled';
/** The runs list's "from" filter: anywhere, or one place runs come from. */
export type RunSourceFilter = '' | 'browser' | 'server' | 'ai' | 'mcp';

export const RUN_STATUS_FILTERS: readonly { value: RunStatusFilter; label: string }[] = [
  { value: '', label: 'Any status' },
  { value: 'running', label: 'Running' },
  { value: 'finished', label: 'Finished' },
  { value: 'failed', label: 'Failed' },
  { value: 'canceled', label: 'Canceled' },
];

export const RUN_SOURCE_FILTERS: readonly { value: RunSourceFilter; label: string }[] = [
  { value: '', label: 'From anywhere' },
  { value: 'browser', label: 'Browser runs' },
  { value: 'server', label: 'Server runs' },
  { value: 'ai', label: 'The AI assistant' },
  { value: 'mcp', label: 'Agents over MCP' },
];

/**
 * The API's filter for the list's choices (C11 "Run list filters"): running is queued or running, finished is
 * completed or stopped at its time limit, failed includes the runner's errors; server runs are the ones a person
 * started in the web app (the AI's and agents' have their own choice).
 */
export function runListFilter(
  status: RunStatusFilter,
  source: RunSourceFilter,
  q: string
): RunListFilter {
  const filter: RunListFilter = {};
  switch (status) {
    case 'running':
      filter.status = ['queued', 'running'];
      break;
    case 'finished':
      filter.status = ['completed', 'time_limit'];
      break;
    case 'failed':
      filter.status = ['failed', 'error'];
      break;
    case 'canceled':
      filter.status = ['canceled'];
      break;
  }
  switch (source) {
    case 'browser':
      filter.kind = ['browser'];
      break;
    case 'server':
      filter.kind = ['quick', 'batch'];
      filter.origin = ['web'];
      break;
    case 'ai':
      filter.origin = ['ai'];
      break;
    case 'mcp':
      filter.origin = ['mcp'];
      break;
  }
  const query = q.trim();
  if (query) filter.q = query;
  return filter;
}

/** The filter keeps every run. */
export function isEmptyRunFilter(filter: RunListFilter): boolean {
  return (
    !filter.status?.length && !filter.kind?.length && !filter.origin?.length && !filter.q?.trim()
  );
}

/** Whether the server's filter would keep `run` (for runs added here without asking it). */
export function matchesRunFilter(
  run: Pick<Run, 'status' | 'kind' | 'origin' | 'name' | 'note'>,
  filter: RunListFilter
): boolean {
  if (filter.status?.length && !filter.status.includes(run.status)) return false;
  if (filter.kind?.length && !filter.kind.includes(run.kind)) return false;
  if (filter.origin?.length && !filter.origin.includes(run.origin)) return false;
  const q = filter.q?.trim().toLowerCase();
  if (
    q &&
    !`${run.name ?? ''}`.toLowerCase().includes(q) &&
    !`${run.note ?? ''}`.toLowerCase().includes(q)
  )
    return false;
  return true;
}

/**
 * Steps, duration, seed, how often something changed while it ran, and (server runs) resources:
 * `600 of 600 steps · 1 min 14 s · seed 5 · 2 changes · 2 CPU · 4096 MB`.
 */
export function runFacts(
  run: Pick<Run, 'steps' | 'stepsCompleted' | 'durationSeconds' | 'seed' | 'changes' | 'resources'>
): string {
  const steps = run.steps
    ? `${run.stepsCompleted} of ${run.steps} steps`
    : `${run.stepsCompleted} steps`;
  const resources = run.resources
    ? `${run.resources.cpuMillicores / 1000} CPU · ${run.resources.memoryMb} MB`
    : '';
  const changes = run.changes?.length ? changesCount(run.changes) : '';
  return [steps, formatDuration(run.durationSeconds), `seed ${run.seed}`, changes, resources]
    .filter(Boolean)
    .join(' · ');
}

/** `4 s`, `2 min 5 s`, `1 h 3 min`. */
export function formatDuration(seconds: number | null | undefined): string {
  if (seconds === null || seconds === undefined || !Number.isFinite(seconds)) return '';
  if (seconds < 10) return `${Math.round(seconds * 10) / 10} s`;
  if (seconds < 60) return `${Math.round(seconds)} s`;
  const total = Math.round(seconds);
  if (total < 3600) {
    const s = total % 60;
    return s ? `${Math.floor(total / 60)} min ${s} s` : `${total / 60} min`;
  }
  const m = Math.floor((total % 3600) / 60);
  return m ? `${Math.floor(total / 3600)} h ${m} min` : `${total / 3600} h`;
}

/** A summary value for a table cell: numbers rounded to 4 significant digits, anything else as compact JSON. */
export function formatValue(value: unknown): string {
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return String(value);
    if (Number.isInteger(value)) return String(value);
    return String(Number(value.toPrecision(4)));
  }
  if (typeof value === 'string') return value;
  const json = JSON.stringify(value);
  return json === undefined ? '' : json.length > 80 ? `${json.slice(0, 77)}…` : json;
}

export function summaryEntries(
  summary: Record<string, unknown> | null | undefined
): [string, string][] {
  if (!summary || typeof summary !== 'object') return [];
  return Object.entries(summary).map(([key, value]) => [key, formatValue(value)]);
}

/** The run's error as a C1 error (an infrastructure `error` has only a message). */
export function runError(run: Pick<Run, 'error'>): SimulationError | null {
  const error = run.error;
  if (!error || typeof error !== 'object' || typeof error.message !== 'string') return null;
  return {
    phase: 'phase' in error && typeof error.phase === 'string' ? error.phase : '',
    ...error,
  };
}

/** Where a C1 error happened: "in step() after 5 steps, line 12", "while loading, line 3". */
export function errorWhere(error: SimulationError): string {
  const steps = error.step ?? null;
  const after = steps === null ? '' : ` after ${steps} ${steps === 1 ? 'step' : 'steps'}`;
  const phases: Record<string, string> = {
    load: 'while loading',
    params: 'in the parameters',
    setup: 'in setup()',
    step: `in step()${after}`,
    done: `in done()${after}`,
    summary: 'in summary()',
    limit: 'at a limit',
  };
  const where = phases[error.phase] ?? (error.phase ? `in ${error.phase}` : '');
  return [where, error.line ? `line ${error.line}` : ''].filter(Boolean).join(', ');
}

/**
 * Reports a failed request that skipped the error interceptor's toast. Plan and usage problems that carry
 * links (Upgrade, View usage) were already shown with them by the interceptor; other problems are warnings
 * with the server's words; everything else is an error.
 */
export function reportRequestError(
  error: unknown,
  toast: ToastService,
  workspaces: WorkspaceService,
  fallback: string
): void {
  const problem = asProblem(error);
  if (problem && problemLinks(problem, undefined, (url) => workspaces.accountLink(url)).length > 0)
    return;
  if (problem?.detail) {
    toast.warning(problem.detail, 6000);
    return;
  }
  toast.error(errorMessage(error, { other: fallback }));
}
