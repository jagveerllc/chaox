// The inline player as an MCP App (CONTRACTS.md C14): it shows run_simulation and get_run results inside an
// agent host (Claude, VS Code, ...). It speaks the MCP Apps host protocol (modelcontextprotocol/ext-apps,
// spec 2026-01-26): JSON-RPC 2.0 over postMessage with the host, which renders it in a sandboxed iframe.
//
// - Replay only: no Python runs here. A RunResult's `recording` is either signed URLs (hosted servers; files
//   are fetched as the player needs them) or the files as base64 (the local server).
// - Without a recording it shows the status, the summary, the error and each metric's points.
// - The parameters form calls run_simulation again through the host (tools/call) with the same code or
//   simulation, seed and steps, and replays the new run.
//
// Hosted servers serve a small page that loads <PublicUrl>/player/mcp-app.js; the local server serves one
// self-contained page with this script inlined (scripts/build-mcp-app.mjs). Everything a result holds is
// untrusted data: it is shown as text, and only http(s) URLs are fetched or opened.
//
// `chaox view` serves the same page as a page of its own, with a `chaox-view` meta tag: it then replays the
// run whose files sit next to the page's URL, fetching each file as the player needs it (no host, no reruns).
// Under `chaox view --watch` it also polls the server's watch.json and moves to each new run of the file.

import { checkRecordingPath, Player, recordingFromFiles, type ParamJSON, type RecordingSource, type Theme } from '@chaox/player';

const PROTOCOL_VERSION = '2026-01-26';
/** This app's own revision, sent as appInfo.version. */
const APP_VERSION = '1';
const REQUEST_TIMEOUT_MS = 60_000;
/** A rerun waits this long on the server, and the request a little longer. */
const RERUN_WAIT_SECONDS = 25;
const RERUN_TIMEOUT_MS = 150_000;
/** Following a run that is still going: get_run waits this long per call, for at most FOLLOW_MS in all. */
const FOLLOW_WAIT_SECONDS = 20;
const FOLLOW_MS = 30 * 60_000;
/** `chaox view --watch`: how often the page asks the server for a newer run, and after how many failed asks in a
 * row it says the server has stopped (and asks less often). */
const WATCH_POLL_MS = 1000;
const WATCH_FAILURES = 3;
/** Parameter changes this close together make one rerun. */
const RERUN_DEBOUNCE_MS = 400;
const ENDED = new Set(['completed', 'time_limit', 'failed', 'canceled', 'error']);
/** run_simulation arguments a rerun keeps from the call that made the shown run. */
const KEPT_ARGUMENTS = ['code', 'simulation_id', 'version', 'dt', 'changes', 'kind', 'workspace'];

type Dict = Record<string, unknown>;

interface RunError {
  phase?: string;
  message: string;
  line?: number | null;
  step?: number | null;
  source_line?: string | null;
  traceback?: string | null;
}

interface MetricSummary {
  last: number | null;
  min: number | null;
  max: number | null;
  mean: number | null;
  points: [number, number | null][];
}

interface RunResult {
  run_id: string;
  status: string;
  kind?: string;
  simulation_id?: string | null;
  steps?: number | null;
  steps_completed?: number | null;
  t?: number | null;
  seed?: number | null;
  params?: Dict;
  duration_seconds?: number | null;
  summary?: Dict | null;
  error?: RunError | null;
  metrics?: Record<string, MetricSummary>;
  url?: string | null;
  recording?: { files: Record<string, string>; manifest?: Dict } | { inline: Record<string, string> } | null;
  params_schema?: ParamJSON[] | null;
  path?: string;
}

interface CallToolResult {
  _meta?: { recording?: unknown };
  content?: { type: string; text?: string }[];
  structuredContent?: unknown;
  isError?: boolean;
}

interface HostContext {
  theme?: string;
  styles?: { variables?: Record<string, string | undefined> };
  containerDimensions?: { height?: number; maxHeight?: number; width?: number; maxWidth?: number };
}

const isDict = (value: unknown): value is Dict => typeof value === 'object' && value !== null && !Array.isArray(value);
const isNumber = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);

// ─── JSON-RPC with the host ─────────────────────────────────────────────────────────────────────────────

let nextId = 1;
const pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> }>();

function post(message: Dict): void {
  if (window.parent === window) return;
  window.parent.postMessage({ jsonrpc: '2.0', ...message }, '*');
}

function request<T>(method: string, params: Dict, timeoutMs = REQUEST_TIMEOUT_MS): Promise<T> {
  const id = nextId++;
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`the host did not answer ${method}`));
    }, timeoutMs);
    pending.set(id, { resolve: resolve as (value: unknown) => void, reject, timer });
    post({ id, method, params });
  });
}

function notify(method: string, params: Dict = {}): void {
  post({ method, params });
}

function onMessage(event: MessageEvent): void {
  // Only the host (the frame's parent) talks to the player.
  if (event.source !== window.parent || window.parent === window) return;
  const message = event.data;
  if (!isDict(message) || message.jsonrpc !== '2.0') return;
  const method = message.method;
  if (typeof method !== 'string') {
    const waiter = typeof message.id === 'number' ? pending.get(message.id) : undefined;
    if (!waiter) return;
    pending.delete(message.id as number);
    clearTimeout(waiter.timer);
    if (isDict(message.error)) waiter.reject(new Error(String(message.error.message ?? 'the host refused')));
    else waiter.resolve(message.result);
    return;
  }
  const params = isDict(message.params) ? message.params : {};
  if ('id' in message && (typeof message.id === 'number' || typeof message.id === 'string')) {
    hostRequest(message.id, method);
  } else {
    hostNotification(method, params);
  }
}

function hostRequest(id: number | string, method: string): void {
  if (method === 'ping') {
    post({ id, result: {} });
  } else if (method === 'ui/resource-teardown') {
    teardown();
    post({ id, result: {} });
  } else {
    post({ id, error: { code: -32601, message: `${method} is not supported` } });
  }
}

function hostNotification(method: string, params: Dict): void {
  switch (method) {
    case 'ui/notifications/tool-input':
      toolInput = isDict(params.arguments) ? params.arguments : {};
      if (!shown) showWaiting();
      return;
    case 'ui/notifications/tool-result':
      void showToolResult(params as CallToolResult, false);
      return;
    case 'ui/notifications/tool-cancelled':
      if (!shown) showMessage('The tool call was canceled.', 'warning');
      return;
    case 'ui/notifications/host-context-changed':
      applyHostContext({ ...hostContext, ...params });
      return;
  }
}

// ─── State and layout ───────────────────────────────────────────────────────────────────────────────────

let hostContext: HostContext = {};
let canCallTools = false;
let canOpenLinks = false;
let toolInput: Dict | null = null;
/** The run shown now, and a counter that invalidates work for runs no longer shown. */
let shown: RunResult | null = null;
let generation = 0;
/** The shown recording: a rerun of a run whose call didn't carry the code (get_run) reads its sim.py. */
let shownSource: RecordingSource | null = null;
let shownHasCode = false;
let theme: Theme = 'dark';
let player: Player | null = null;
let rerunTimer: ReturnType<typeof setTimeout> | undefined;
let rerunning = false;
let queuedValues: Dict | null = null;
/** `chaox view`: the page shows one run of the local server (see startView); `watch` under --watch. */
let view: { dir: string; watch: WatchConfig | null } | null = null;

/** `chaox view --watch`: where the server says which run is the newest, and the file it runs. */
interface WatchConfig {
  url: string;
  run: string | null;
  file: string;
  path: string | null;
}

const STYLE = `
:root { color-scheme: light dark; }
html, body { margin: 0; padding: 0; background: transparent; }
.cxa { font-family: var(--font-sans, Inter, system-ui, -apple-system, "Segoe UI", sans-serif); font-size: 13px;
  color: var(--cxa-fg); --cxa-fg: var(--color-text-primary, #e8e6f0); --cxa-muted: var(--color-text-secondary, #a09cb0);
  --cxa-bg: var(--color-background-secondary, #17151f); --cxa-border: var(--color-border-primary, #2c2938);
  --cxa-accent: #a78bfa; --cxa-danger: var(--color-text-danger, #f87171); --cxa-warning: var(--color-text-warning, #fbbf24);
  --cxa-success: var(--color-text-success, #4ade80); display: flex; flex-direction: column; gap: 8px; }
[data-theme="light"] .cxa { --cxa-fg: var(--color-text-primary, #1f1d27); --cxa-muted: var(--color-text-secondary, #5f5b6e);
  --cxa-bg: var(--color-background-secondary, #f5f4f8); --cxa-border: var(--color-border-primary, #dddbe5); --cxa-accent: #7c3aed;
  --cxa-danger: var(--color-text-danger, #b91c1c); --cxa-warning: var(--color-text-warning, #a16207); --cxa-success: var(--color-text-success, #15803d); }
.cxa-head { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.cxa-pill { border-radius: 999px; padding: 2px 9px; font-weight: 600; font-size: 12px; border: 1px solid var(--cxa-border); }
.cxa-pill[data-tone="success"] { color: var(--cxa-success); } .cxa-pill[data-tone="danger"] { color: var(--cxa-danger); }
.cxa-pill[data-tone="warning"] { color: var(--cxa-warning); } .cxa-pill[data-tone="busy"] { color: var(--cxa-accent); }
.cxa-meta { color: var(--cxa-muted); font-variant-numeric: tabular-nums; }
.cxa-spacer { flex: 1; }
.cxa-link { font: inherit; color: var(--cxa-accent); background: none; border: 1px solid var(--cxa-border); border-radius: 6px;
  padding: 3px 9px; cursor: pointer; }
.cxa-notice { color: var(--cxa-muted); } .cxa-notice[data-tone="warning"] { color: var(--cxa-warning); }
.cxa-notice[data-tone="danger"] { color: var(--cxa-danger); }
.cxa-error { border: 1px solid var(--cxa-danger); border-radius: 8px; padding: 8px 10px; color: var(--cxa-fg); }
.cxa-error strong { color: var(--cxa-danger); }
.cxa-error pre, .cxa-mono { font-family: var(--font-mono, ui-monospace, SFMono-Regular, Menlo, monospace); font-size: 12px; }
.cxa-error pre { margin: 6px 0 0; white-space: pre-wrap; overflow-wrap: anywhere; }
.cxa-summary { display: flex; flex-wrap: wrap; gap: 6px; }
.cxa-chip { background: var(--cxa-bg); border: 1px solid var(--cxa-border); border-radius: 6px; padding: 3px 8px; }
.cxa-chip span { color: var(--cxa-muted); margin-right: 6px; }
.cxa-metrics { display: grid; grid-template-columns: repeat(auto-fill, minmax(220px, 1fr)); gap: 8px; }
.cxa-metric { background: var(--cxa-bg); border: 1px solid var(--cxa-border); border-radius: 8px; padding: 8px 10px; }
.cxa-metric-name { color: var(--cxa-muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.cxa-metric-value { font-size: 16px; font-weight: 600; font-variant-numeric: tabular-nums; }
.cxa-metric svg { display: block; width: 100%; height: 36px; margin-top: 4px; }
.cxa-metric polyline { fill: none; stroke: var(--cxa-accent); stroke-width: 1.5; vector-effect: non-scaling-stroke; }
html[data-view] { background: #0f0e14; } html[data-view][data-theme="light"] { background: #ffffff; }
html[data-view] .cxa { max-width: 1200px; margin: 0 auto; padding: 16px; }
.cxa-title { font-weight: 600; overflow-wrap: anywhere; } .cxa-back { color: var(--cxa-accent); text-decoration: none; }
.cxa-watch { color: var(--cxa-muted); } .cxa-watch[data-tone="danger"] { color: var(--cxa-danger); }
.cxa-watch[data-tone="warning"] { color: var(--cxa-warning); } .cxa-watch[data-tone="busy"] { color: var(--cxa-accent); }
.cxa-command { font-family: var(--font-mono, ui-monospace, SFMono-Regular, Menlo, monospace); font-size: 12px;
  user-select: all; overflow-wrap: anywhere; }
[hidden] { display: none !important; }
`;

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className?: string, text?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

const style = el('style');
style.textContent = STYLE;
document.head.append(style);
const root = el('div', 'cxa');
const head = el('div', 'cxa-head');
const status = el('span', 'cxa-pill cxa-status');
const meta = el('span', 'cxa-meta');
const openLink = el('button', 'cxa-link', 'Open in Chaox');
openLink.type = 'button';
openLink.hidden = true;
head.append(status, meta, el('span', 'cxa-spacer'), openLink);
const notice = el('div', 'cxa-notice');
const errorBox = el('div', 'cxa-error');
const summaryBox = el('div', 'cxa-summary');
const metricsBox = el('div', 'cxa-metrics');
const playerBox = el('div', 'cxa-player');
for (const node of [notice, errorBox, summaryBox, metricsBox, playerBox]) node.hidden = true;
root.append(head, notice, errorBox, summaryBox, metricsBox, playerBox);
status.hidden = true;

openLink.addEventListener('click', () => {
  const url = shown?.url;
  if (url && safeUrl(url)) request('ui/open-link', { url }).catch(() => showMessage('The host did not open the link.', 'warning'));
});

function safeUrl(text: string): URL | null {
  try {
    const url = new URL(text);
    return url.protocol === 'https:' || url.protocol === 'http:' ? url : null;
  } catch {
    return null;
  }
}

const TONES: Record<string, string> = {
  completed: 'success',
  failed: 'danger',
  error: 'danger',
  time_limit: 'warning',
  canceled: 'warning',
  running: 'busy',
  queued: 'busy',
};
const LABELS: Record<string, string> = { time_limit: 'time limit' };

function format(value: unknown): string {
  if (typeof value === 'number') return Number.isInteger(value) ? String(value) : value.toPrecision(4).replace(/\.?0+(e|$)/, '$1');
  if (value === null || value === undefined) return '–';
  if (typeof value === 'string') return value;
  return JSON.stringify(value);
}

function showMessage(text: string, tone: 'info' | 'warning' | 'danger' = 'info'): void {
  notice.textContent = text;
  notice.dataset.tone = tone;
  notice.hidden = !text;
}

function showWaiting(): void {
  const steps = isNumber(toolInput?.steps) ? ` for ${toolInput!.steps} steps` : '';
  status.hidden = false;
  status.textContent = 'running';
  status.dataset.tone = 'busy';
  showMessage(`Running the simulation${steps}…`);
}

function showHeader(run: RunResult): void {
  status.hidden = false;
  status.textContent = LABELS[run.status] ?? run.status;
  status.dataset.tone = TONES[run.status] ?? '';
  const parts: string[] = [];
  if (isNumber(run.steps_completed)) parts.push(isNumber(run.steps) ? `${run.steps_completed} of ${run.steps} steps` : `${run.steps_completed} steps`);
  if (isNumber(run.t)) parts.push(`t = ${format(run.t)}`);
  if (isNumber(run.seed)) parts.push(`seed ${run.seed}`);
  if (isNumber(run.duration_seconds)) parts.push(`${run.duration_seconds.toFixed(1)} s`);
  meta.textContent = parts.join(' · ');
  openLink.hidden = !(typeof run.url === 'string' && safeUrl(run.url) && canOpenLinks);
}

function showError(error: RunError | null | undefined): void {
  errorBox.replaceChildren();
  errorBox.hidden = !error;
  if (!error) return;
  const where = [error.phase, isNumber(error.step) ? `after ${error.step} steps` : '', isNumber(error.line) ? `line ${error.line}` : '']
    .filter(Boolean)
    .join(', ');
  const title = el('strong', undefined, where ? `Failed (${where}): ` : 'Failed: ');
  errorBox.append(title, document.createTextNode(String(error.message)));
  const detail = typeof error.traceback === 'string' && error.traceback ? error.traceback : error.source_line;
  if (typeof detail === 'string' && detail) errorBox.append(el('pre', undefined, detail.trimEnd()));
}

function showSummary(summary: Dict | null | undefined): void {
  summaryBox.replaceChildren();
  const entries = isDict(summary) ? Object.entries(summary).slice(0, 24) : [];
  summaryBox.hidden = entries.length === 0;
  for (const [name, value] of entries) {
    const chip = el('div', 'cxa-chip cxa-mono');
    chip.append(el('span', undefined, name), document.createTextNode(format(value)));
    summaryBox.append(chip);
  }
}

/** Each metric's last value and a line through its points (shown when there's no recording to replay). */
function showMetrics(metrics: Record<string, MetricSummary> | undefined): void {
  metricsBox.replaceChildren();
  const entries = isDict(metrics) ? Object.entries(metrics).slice(0, 64) : [];
  metricsBox.hidden = entries.length === 0;
  for (const [name, metric] of entries) {
    if (!isDict(metric)) continue;
    const card = el('div', 'cxa-metric');
    card.append(el('div', 'cxa-metric-name', name), el('div', 'cxa-metric-value', format(metric.last)));
    const points = Array.isArray(metric.points) ? metric.points.filter((p) => Array.isArray(p) && isNumber(p[0]) && isNumber(p[1])) : [];
    if (points.length > 1) {
      const xs = points.map((p) => p[0] as number);
      const ys = points.map((p) => p[1] as number);
      const [x0, x1, y0, y1] = [Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys)];
      const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
      svg.setAttribute('viewBox', '0 0 100 36');
      svg.setAttribute('preserveAspectRatio', 'none');
      svg.setAttribute('aria-hidden', 'true');
      const line = document.createElementNS('http://www.w3.org/2000/svg', 'polyline');
      const sx = (x: number) => (x1 > x0 ? ((x - x0) / (x1 - x0)) * 100 : 50);
      const sy = (y: number) => (y1 > y0 ? 34 - ((y - y0) / (y1 - y0)) * 32 : 18);
      line.setAttribute('points', points.map((p) => `${sx(p[0] as number).toFixed(2)},${sy(p[1] as number).toFixed(2)}`).join(' '));
      svg.append(line);
      card.append(svg);
    }
    metricsBox.append(card);
  }
}

function applyHostContext(context: HostContext): void {
  hostContext = context;
  const next: Theme = context.theme === 'light' ? 'light' : 'dark';
  if (next !== theme) {
    theme = next;
    player?.setTheme(theme);
  }
  document.documentElement.dataset.theme = theme;
  const variables = context.styles?.variables;
  if (isDict(variables)) {
    for (const [name, value] of Object.entries(variables)) {
      if (/^--[a-z0-9-]+$/.test(name) && typeof value === 'string' && value.length < 400) {
        document.documentElement.style.setProperty(name, value);
      }
    }
  }
  const fixedHeight = isNumber(context.containerDimensions?.height);
  document.documentElement.style.height = fixedHeight ? '100vh' : '';
  document.documentElement.style.overflowY = fixedHeight ? 'auto' : '';
}

// ─── Showing results ────────────────────────────────────────────────────────────────────────────────────

function isRunResult(value: unknown): value is RunResult {
  return isDict(value) && typeof value.run_id === 'string' && typeof value.status === 'string';
}

/** A delegated tool result keeps recording capabilities out of the model's structured content.
 * The compact manifest contains only replay metadata. Never infer a rerun form for this flow. */
function withPlayback(run: RunResult, result: CallToolResult): RunResult {
  const replay = result._meta?.recording;
  if (!isDict(replay) || !isDict(replay.manifest) || !isDict(replay.files)) return run;
  return { ...run, params: {}, params_schema: [], recording: {
    files: replay.files as Record<string, string>, manifest: replay.manifest,
  } };
}

function toolErrorText(result: CallToolResult): string {
  const structured = result.structuredContent;
  if (isDict(structured) && isDict(structured.error) && typeof structured.error.message === 'string') {
    return structured.error.message;
  }
  const text = result.content?.find((c) => c.type === 'text' && typeof c.text === 'string')?.text;
  return text || 'The tool call failed.';
}

async function showToolResult(result: CallToolResult, fromRerun: boolean): Promise<void> {
  if (!isDict(result)) return;
  if (result.isError || !isRunResult(result.structuredContent)) {
    if (fromRerun && shown) {
      showMessage(`The new run could not start: ${toolErrorText(result)}`, 'danger');
      return;
    }
    status.hidden = false;
    status.textContent = 'error';
    status.dataset.tone = 'danger';
    meta.textContent = '';
    showMessage(toolErrorText(result), 'danger');
    return;
  }
  const run = withPlayback(result.structuredContent, result);
  // The host may also send the result of a call this player made itself: it is already shown.
  if (shown && run.run_id === shown.run_id && run.status === shown.status) return;
  await showRun(run);
}

async function showRun(run: RunResult, given?: RecordingSource): Promise<void> {
  const mine = ++generation;
  shown = run;
  showHeader(run);
  showError(run.recording || given ? null : run.error);
  showSummary(run.summary);
  showMessage('');
  if (run.recording || given) {
    metricsBox.hidden = true;
    await replay(run, mine, given);
    return;
  }
  playerBox.hidden = true;
  showMetrics(run.metrics);
  if (!ENDED.has(run.status)) {
    showMessage(`Running: step ${run.steps_completed ?? 0}${isNumber(run.steps) ? ` of ${run.steps}` : ''}…`);
    void follow(run, mine);
  } else if (typeof run.path === 'string' && (run.status === 'completed' || run.status === 'time_limit' || (run.status === 'failed' && (run.steps_completed ?? 0) > 0))) {
    // The local server leaves out a recording over 5 MB.
    showMessage(`The recording is too large to show here. The run is saved in ${run.path}; watch it with: chaox view ${run.path}`);
  }
}

/** A run still going: polls get_run through the host until it ends, then shows it, and says when it stops looking. */
async function follow(run: RunResult, mine: number): Promise<void> {
  if (await followed(run, mine)) return;
  if (mine === generation) showMessage('This player stopped following the run. Ask for the run again to see how it went.');
}

/** Whether the run ended, or another took its place, while this player could still ask about it. */
async function followed(run: RunResult, mine: number): Promise<boolean> {
  if (!canCallTools) return false;
  const started = Date.now();
  while (mine === generation && Date.now() - started < FOLLOW_MS) {
    let result: CallToolResult;
    try {
      result = await request<CallToolResult>(
        'tools/call',
        { name: 'get_run', arguments: { run_id: run.run_id, wait_seconds: FOLLOW_WAIT_SECONDS } },
        (FOLLOW_WAIT_SECONDS + 40) * 1000,
      );
    } catch {
      return false;
    }
    if (mine !== generation) return true;
    if (result.isError || !isRunResult(result.structuredContent)) return false;
    const next = withPlayback(result.structuredContent, result);
    if (ENDED.has(next.status)) {
      await showRun(next);
      return true;
    }
    showHeader(next);
    showMessage(`Running: step ${next.steps_completed ?? 0}${isNumber(next.steps) ? ` of ${next.steps}` : ''}…`);
  }
  return mine !== generation;
}

function base64Bytes(text: string): ArrayBuffer {
  const binary = atob(text);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes.buffer;
}

/** Signed URLs, one per file: fetched without credentials as the player asks; expired links are renewed once. */
function urlSource(run: RunResult, initial: Record<string, string>): RecordingSource {
  let files = initial;
  // Files that find their link expired at the same time wait for one renewal; later expiries renew again.
  let renewal: Promise<void> | null = null;
  const renew = () =>
    (renewal ??= request<CallToolResult>('tools/call', { name: 'get_run', arguments: { run_id: run.run_id } })
      .then((fresh) => {
        const recording = isRunResult(fresh?.structuredContent) ? withPlayback(fresh.structuredContent, fresh).recording : null;
        if (recording && 'files' in recording && isDict(recording.files)) files = recording.files;
      })
      .finally(() => {
        renewal = null;
      }));
  const fetchFile = async (path: string, links: Record<string, string>, signal?: AbortSignal): Promise<Response> => {
    checkRecordingPath(path);
    const url = typeof links[path] === 'string' ? safeUrl(links[path]) : null;
    if (!url) throw new Error(`the recording has no ${path}`);
    return fetch(url.href, { signal, credentials: 'omit', referrerPolicy: 'no-referrer' });
  };
  const get = async (path: string, options?: { signal?: AbortSignal }): Promise<ArrayBuffer> => {
    // Signed links last a few minutes: an expired one gets fresh links for the same run (at most twice per
    // file). A file whose links were renewed while it was being fetched just tries the newer ones.
    for (let renewals = 0; ; ) {
      const links = files;
      const response = await fetchFile(path, links, options?.signal);
      if ((response.status === 401 || response.status === 403) && canCallTools && renewals < 2) {
        if (files === links) {
          renewals++;
          await renew();
        }
        continue;
      }
      if (!response.ok) throw new Error(`could not fetch ${path}: HTTP ${response.status}`);
      return response.arrayBuffer();
    }
  };
  return {
    runJson: async (options?: { signal?: AbortSignal }) =>
      run.recording && 'manifest' in run.recording && run.recording.manifest
        ? run.recording.manifest
        : JSON.parse(new TextDecoder().decode(await get('run.json', options))),
    file: get,
  };
}

/** The params form's schema: the server's, else one inferred from the run's values (no bounds). */
function formSchema(run: RunResult): ParamJSON[] {
  if (Array.isArray(run.params_schema) && run.params_schema.length) return run.params_schema;
  const out: ParamJSON[] = [];
  for (const [name, value] of Object.entries(isDict(run.params) ? run.params : {})) {
    if (typeof value === 'boolean') out.push({ name, kind: 'boolean', default: value } as ParamJSON);
    else if (isNumber(value)) out.push({ name, kind: 'number', default: value } as ParamJSON);
  }
  return out;
}

async function replay(run: RunResult, mine: number, given?: RecordingSource): Promise<void> {
  const recording = run.recording ?? {};
  let source: RecordingSource;
  if (given) {
    source = given;
    shownHasCode = true;
  } else if ('inline' in recording && isDict(recording.inline)) {
    const files: Record<string, ArrayBuffer> = {};
    for (const [path, data] of Object.entries(recording.inline)) {
      if (typeof data === 'string') files[path] = base64Bytes(data);
    }
    source = recordingFromFiles(files);
    shownHasCode = 'sim.py' in files;
  } else if ('files' in recording && isDict(recording.files)) {
    source = urlSource(run, recording.files as Record<string, string>);
    shownHasCode = typeof recording.files['sim.py'] === 'string';
  } else {
    showMessage('The run has no recording to show.', 'warning');
    return;
  }
  shownSource = source;
  if (!player) {
    player = new Player(playerBox, { theme });
    player.on('params', (values) => scheduleRerun(values));
  }
  playerBox.hidden = false;
  try {
    await player.loadRecording(source, { params: formSchema(run) });
  } catch (error) {
    if (mine !== generation || (error instanceof Error && error.name === 'AbortError')) return;
    showMessage(`Could not show the recording: ${error instanceof Error ? error.message : String(error)}`, 'danger');
  }
}

// ─── Reruns from the params form ────────────────────────────────────────────────────────────────────────

/** What the shown run was started with, from its run.json: the result that a tool gave doesn't say all of it. */
async function startedWith(): Promise<{ dt: number | null; changes: { step: number; params: Dict }[]; dataFiles: string[] }> {
  let run: unknown = null;
  try {
    if (shownSource) run = JSON.parse(new TextDecoder().decode(await shownSource.file('run.json')));
  } catch {
    // no run.json to read
  }
  const { dt, changes, data } = isDict(run) ? run : ({} as Dict);
  const files = isDict(data) && Array.isArray(data.files) ? data.files : [];
  return {
    dt: isNumber(dt) ? dt : null,
    changes: (Array.isArray(changes) ? changes : []).flatMap((change) =>
      isDict(change) && isNumber(change.step) && isDict(change.params) ? [{ step: change.step, params: change.params }] : [],
    ),
    dataFiles: files.flatMap((file) => (isDict(file) && typeof file.name === 'string' ? [file.name] : [])),
  };
}

async function rerunArguments(values: Dict): Promise<Dict | null> {
  if (!shown) return null;
  const input = toolInput ?? {};
  const args: Dict = {};
  for (const key of KEPT_ARGUMENTS) if (key in input) args[key] = input[key];
  if (typeof args.code !== 'string' && shownSource && shownHasCode) {
    // The call carried no code (a get_run result, or a saved simulation): run exactly the code the recording
    // ran, which may be a draft rather than the simulation's current version.
    try {
      args.code = new TextDecoder().decode(await shownSource.file('sim.py'));
    } catch {
      // no code in the recording: the simulation's own, below
    }
  }
  if (typeof args.simulation_id !== 'string' && typeof shown.simulation_id === 'string') args.simulation_id = shown.simulation_id;
  if (typeof args.code !== 'string' && typeof args.simulation_id !== 'string') return null;
  // The shown run's values, with the form's on top: a value the form doesn't show (text, a choice it couldn't
  // offer) keeps its value and its type.
  args.params = { ...(isDict(shown.params) ? shown.params : {}), ...values };
  if (isNumber(shown.seed)) args.seed = shown.seed;
  if (isNumber(shown.steps)) args.steps = shown.steps;
  const { dt, changes } = await startedWith();
  if (dt !== null) args.dt = dt;
  if (changes.length > 0) args.changes = changes;
  args.wait_seconds = RERUN_WAIT_SECONDS;
  return args;
}

function scheduleRerun(values: Dict): void {
  clearTimeout(rerunTimer);
  rerunTimer = setTimeout(() => void rerun(values), RERUN_DEBOUNCE_MS);
}

async function rerun(values: Dict): Promise<void> {
  if (rerunning) {
    queuedValues = values;
    return;
  }
  if (view) {
    await showViewCommand(values);
    return;
  }
  if (!canCallTools) {
    showMessage('This host does not let the player run the simulation again; ask in the chat instead.', 'warning');
    return;
  }
  rerunning = true;
  const args = await rerunArguments(values).catch(() => null);
  if (!args) {
    rerunning = false;
    showMessage('The player has no code to run again; ask in the chat instead.', 'warning');
    return;
  }
  status.textContent = 'running';
  status.dataset.tone = 'busy';
  showMessage('Running with the new parameters…');
  try {
    const result = await request<CallToolResult>('tools/call', { name: 'run_simulation', arguments: args }, RERUN_TIMEOUT_MS);
    await showToolResult(result, true);
    if (isRunResult(result?.structuredContent)) tellModel(result.structuredContent, values);
  } catch (error) {
    showMessage(`The new run could not start: ${error instanceof Error ? error.message : String(error)}`, 'danger');
    if (shown) showHeader(shown);
  } finally {
    rerunning = false;
    const next = queuedValues;
    queuedValues = null;
    if (next) void rerun(next);
  }
}

/** Lets the agent know what the person ran in the player (hosts may ignore it). */
function tellModel(run: RunResult, values: Dict): void {
  const params = Object.entries(values).map(([k, v]) => `${k}=${format(v)}`).join(', ');
  const summary = isDict(run.summary) ? Object.entries(run.summary).map(([k, v]) => `${k}=${format(v)}`).join(', ') : '';
  const text =
    `In the Chaox player, the person ran the simulation again with ${params} (run_id ${run.run_id}): ` +
    `${run.status}${summary ? `; summary ${summary}` : ''}.`;
  request('ui/update-model-context', { content: [{ type: 'text', text }] }).catch(() => undefined);
}

// ─── chaox view ─────────────────────────────────────────────────────────────────────────────────────────

/** A word as a POSIX shell reads it: as is when it is plain, else single-quoted. */
function shellWord(text: string): string {
  return /^[A-Za-z0-9_./:=+,@%-]+$/.test(text) ? text : `'${text.replaceAll("'", "'\\''")}'`;
}

/** The params form changed: no Python runs here, so the page says how to run it again on this machine. */
async function showViewCommand(values: Dict): Promise<void> {
  if (!view || !shown) return;
  const mine = generation;
  const run = shown;
  const watching = view.watch?.path ?? null;
  // Under --watch the runs' directories come and go: the command names the watched file instead.
  const words = watching ? ['chaox', 'view', '--watch', watching] : ['chaox', 'run', `${view.dir.replace(/[\\/]+$/, '')}/sim.py`];
  const plain = (value: unknown): boolean => ['number', 'boolean', 'string'].includes(typeof value);
  for (const [name, value] of Object.entries({ ...(isDict(run.params) ? run.params : {}), ...values })) {
    if (plain(value)) words.push('-p', `${name}=${String(value)}`);
  }
  if (isNumber(run.seed)) words.push('--seed', String(run.seed));
  if (isNumber(run.steps)) words.push('--steps', String(run.steps));
  const { dt, changes, dataFiles } = await startedWith();
  if (mine !== generation) return;
  if (dt !== null) words.push('--dt', String(dt));
  // Only `chaox run` takes changes and has no data/ beside the file: a watched file is where its author keeps it.
  let hint = '';
  if (!watching) {
    for (const { step, params } of changes) {
      for (const [name, value] of Object.entries(params)) if (plain(value)) words.push('--change', `${step}:${name}=${String(value)}`);
    }
    if (dataFiles.length > 0) hint = ` Add --data and the directory of its data files (${dataFiles.join(', ')}).`;
  }
  notice.replaceChildren(
    document.createTextNode(
      watching
        ? 'chaox view replays recordings. To watch the file with these values, stop chaox view and start it again with: '
        : 'chaox view replays recordings. To run it again with these values: ',
    ),
    el('span', 'cxa-command', words.map(shellWord).join(' ')),
    document.createTextNode(hint),
  );
  notice.dataset.tone = 'info';
  notice.hidden = false;
}

/** run.json (C4) as the RunResult the page shows. */
function runFromJson(run: Dict, name: string): RunResult {
  const number = (value: unknown) => (isNumber(value) ? value : null);
  return {
    run_id: name,
    status: typeof run.status === 'string' ? run.status : 'completed',
    steps: number(run.steps),
    steps_completed: number(run.steps_completed),
    t: number(run.t),
    seed: number(run.seed),
    params: isDict(run.params) ? run.params : {},
    duration_seconds: number(run.duration_seconds),
    summary: isDict(run.summary) ? run.summary : null,
    error: isDict(run.error) && typeof run.error.message === 'string' ? (run.error as unknown as RunError) : null,
  };
}

/** The run's files next to the page, fetched without credentials as the player asks for them. */
function viewSource(base: URL): RecordingSource {
  const get = async (path: string, options?: { signal?: AbortSignal }): Promise<ArrayBuffer> => {
    checkRecordingPath(path);
    const response = await fetch(new URL(path, base).href, { signal: options?.signal, credentials: 'omit' });
    if (!response.ok) throw new Error(`could not fetch ${path}: HTTP ${response.status}`);
    return response.arrayBuffer();
  };
  // The page reads run.json first, then the player does: one fetch serves both.
  let runJson: Promise<unknown> | null = null;
  return {
    runJson: () => (runJson ??= get('run.json').then((data) => JSON.parse(new TextDecoder().decode(data)))),
    file: get,
  };
}

/** A path on this server (never another host's URL). */
function localPath(value: unknown): string | null {
  return typeof value === 'string' && value.startsWith('/') && !value.startsWith('//') && !/[\\\r\n\t]/.test(value) ? value : null;
}

function watchConfig(value: unknown): WatchConfig | null {
  if (!isDict(value)) return null;
  const url = localPath(value.url);
  if (!url) return null;
  return {
    url,
    run: typeof value.run === 'string' ? value.run : null,
    file: typeof value.file === 'string' ? value.file : 'the file',
    path: typeof value.path === 'string' && value.path ? value.path : null,
  };
}

/**
 * `chaox view --watch`: asks the server every second which run is the newest, goes to its page when it isn't the
 * one shown, and says in `line` whether a run is going or why the last save didn't run.
 */
function followWatch(watch: WatchConfig, line: HTMLElement): void {
  let failures = 0;
  const say = (text: string, tone?: string) => {
    line.textContent = text;
    if (tone) line.dataset.tone = tone;
    else delete line.dataset.tone;
  };
  const poll = async (): Promise<void> => {
    try {
      const response = await fetch(watch.url, { cache: 'no-store', credentials: 'omit' });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const state: unknown = await response.json();
      if (!isDict(state)) throw new Error('not an object');
      failures = 0;
      const run = typeof state.run === 'string' ? state.run : null;
      const page = localPath(state.page);
      if (run && page && run !== watch.run) {
        window.location.replace(page);
        return;
      }
      if (typeof state.message === 'string' && state.message) say(state.message, 'danger');
      else if (state.running === true) say(watch.run ? `${watch.file} changed: running it again…` : `Running ${watch.file}…`, 'busy');
      else say(`Watching ${watch.file}: each save runs it again.`);
    } catch {
      failures++;
      if (failures >= WATCH_FAILURES) say('chaox view has stopped: this page no longer follows the file.', 'warning');
    }
    setTimeout(() => void poll(), failures >= WATCH_FAILURES ? 5 * WATCH_POLL_MS : WATCH_POLL_MS);
  };
  void poll();
}

async function startView(content: string | null): Promise<void> {
  let config: Dict = {};
  try {
    const parsed: unknown = JSON.parse(content ?? '{}');
    if (isDict(parsed)) config = parsed;
  } catch {
    // shown without a name below
  }
  const watch = watchConfig(config.watch);
  const name = typeof config.run === 'string' ? config.run : 'run';
  view = { dir: typeof config.dir === 'string' ? config.dir : '.', watch };
  document.documentElement.dataset.view = '';
  document.title = `${name} · Chaox`;
  const light = window.matchMedia?.('(prefers-color-scheme: light)');
  const applyTheme = () => applyHostContext({ theme: light?.matches ? 'light' : 'dark' });
  applyTheme();
  light?.addEventListener('change', applyTheme);
  const title = el('div', 'cxa-head');
  const list = localPath(config.list);
  if (list) {
    const back = el('a', 'cxa-back', '← All runs');
    back.href = list;
    title.append(back);
  }
  title.append(el('span', 'cxa-title', watch && !watch.run ? watch.file : name));
  root.prepend(title);
  if (watch) {
    const line = el('span', 'cxa-watch');
    line.setAttribute('role', 'status');
    title.append(line);
    followWatch(watch, line);
    if (!watch.run) {
      // No run has ended yet: the page waits for the first.
      status.hidden = false;
      status.textContent = 'running';
      status.dataset.tone = 'busy';
      return;
    }
  }
  const source = viewSource(new URL('./', document.baseURI));
  let runJson: unknown;
  try {
    runJson = await source.runJson();
  } catch (error) {
    showMessage(`Could not read the run: ${error instanceof Error ? error.message : String(error)}`, 'danger');
    return;
  }
  if (!isDict(runJson)) {
    showMessage('The run has no readable run.json.', 'danger');
    return;
  }
  await showRun(runFromJson(runJson, name), source);
}

// ─── Lifecycle ──────────────────────────────────────────────────────────────────────────────────────────

function teardown(): void {
  generation++;
  clearTimeout(rerunTimer);
  player?.destroy();
  player = null;
}

let lastSize = '';
function reportSize(): void {
  const html = document.documentElement;
  const previous = html.style.height;
  html.style.height = 'max-content';
  const height = Math.ceil(html.getBoundingClientRect().height);
  html.style.height = previous;
  const width = Math.ceil(window.innerWidth);
  const key = `${width}x${height}`;
  if (key === lastSize) return;
  lastSize = key;
  notify('ui/notifications/size-changed', { width, height });
}

let sizeScheduled = false;
const resizeObserver = new ResizeObserver(() => {
  if (sizeScheduled) return;
  sizeScheduled = true;
  requestAnimationFrame(() => {
    sizeScheduled = false;
    reportSize();
  });
});

async function start(): Promise<void> {
  window.addEventListener('message', onMessage);
  if (window.parent === window) {
    const viewMeta = document.querySelector('meta[name="chaox-view"]');
    if (viewMeta) return startView(viewMeta.getAttribute('content'));
    showMessage('This is the Chaox inline player: it shows runs inside an agent host that supports MCP Apps.');
    return;
  }
  try {
    const result = await request<Dict>('ui/initialize', {
      appInfo: { name: 'chaox-player', version: APP_VERSION },
      appCapabilities: { availableDisplayModes: ['inline'] },
      protocolVersion: PROTOCOL_VERSION,
    });
    const capabilities = isDict(result?.hostCapabilities) ? result.hostCapabilities : {};
    canCallTools = isDict(capabilities.serverTools);
    canOpenLinks = isDict(capabilities.openLinks);
    applyHostContext(isDict(result?.hostContext) ? (result.hostContext as HostContext) : {});
  } catch (error) {
    showMessage(`The host did not start the player: ${error instanceof Error ? error.message : String(error)}`, 'danger');
    return;
  }
  notify('ui/notifications/initialized');
  resizeObserver.observe(document.documentElement);
  resizeObserver.observe(document.body);
  reportSize();
}

// The hosted page may load this script in its head: mount once the body exists.
function mount(): void {
  (document.getElementById('app') ?? document.body).append(root);
  void start();
}
if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', mount, { once: true });
else mount();
