import { expect, type Page } from '@playwright/test';

export interface Received {
  type: string;
  at: number;
  [key: string]: unknown;
}

export const API_REQUESTS = '/__requests';

/** Opens the test host page and embeds the player page in a sandboxed iframe. */
export async function openHost(page: Page, query = ''): Promise<void> {
  await page.goto(`/host/index.html${query}`);
  await page.waitForFunction(() => 'host' in window);
  await page.evaluate(() => (window as unknown as HostWindow).host.start());
}

export interface HostWindow {
  host: {
    received: Received[];
    startedAt: number;
    lastRecording: { files: Record<string, ArrayBuffer>; error?: unknown } | null;
    start(src?: string): void;
    send(message: Record<string, unknown>, transfer?: Transferable[]): void;
    sendRecording(runJson: object, files: Record<string, string>): void;
    addSibling(): void;
    inspectRecording(): RecordingSummary;
    replayLast(params?: unknown[]): void;
    replayLastLazy(params?: unknown[], failures?: string[], runJsonPatch?: Record<string, unknown>): void;
    /** The files that failed can be sent from now on. */
    repair(): void;
  };
}

export interface RecordingSummary {
  paths: string[];
  runJson: Record<string, unknown> & { frames: { count: number; chunks: { file: string }[] } };
  metrics: string;
  logs: string;
  source: string;
  chunkHeads: number[][];
}

export async function exportRecording(page: Page): Promise<RecordingSummary> {
  const before = (await received(page)).filter((m) => m.type === 'recording').length;
  await send(page, { type: 'export' });
  await expect.poll(async () => (await received(page)).filter((m) => m.type === 'recording').length).toBe(before + 1);
  return page.evaluate(() => (window as unknown as HostWindow).host.inspectRecording());
}

export async function send(page: Page, message: Record<string, unknown>): Promise<void> {
  await page.evaluate((m) => (window as unknown as HostWindow).host.send(m), message);
}

export async function received(page: Page): Promise<Received[]> {
  return page.evaluate(() => (window as unknown as HostWindow).host.received);
}

/** Waits for a message from the player that matches `predicate`, and returns it. */
export async function waitFor(
  page: Page,
  predicate: (message: Received) => boolean,
  timeout = 60_000,
): Promise<Received> {
  let found: Received | undefined;
  await expect
    .poll(
      async () => {
        found = (await received(page)).find(predicate);
        return found !== undefined;
      },
      { timeout, intervals: [50, 100, 250] },
    )
    .toBe(true);
  return found!;
}

export const isStatus = (status: string) => (m: Received) => m.type === 'status' && m.status === status;

export async function startLive(page: Page, source: string, extra: Record<string, unknown> = {}): Promise<void> {
  await waitFor(page, (m) => m.type === 'ready');
  await send(page, { type: 'init', mode: 'live', theme: 'dark' });
  await send(page, { type: 'load', source, ...extra });
}

export async function requests(page: Page): Promise<{ server: string; path: string; cookie: string | null; origin: string | null }[]> {
  const response = await page.request.get(API_REQUESTS);
  return response.json();
}

export async function clearRequests(page: Page): Promise<void> {
  await page.request.delete(API_REQUESTS);
}

/** The player page's frame (the sandboxed iframe). */
export function playerFrame(page: Page) {
  const frame = page.frames().find((f) => f.url().includes('/player/'));
  if (!frame) throw new Error('player frame not found');
  return frame;
}
