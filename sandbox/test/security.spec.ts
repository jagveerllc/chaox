// The player page runs untrusted Python. These tests prove what the sandbox promises (C9, DESIGN.md 5.2): in
// an <iframe sandbox="allow-scripts"> with the player CSP, neither the simulation (in the worker) nor script in
// the page itself can read the host's cookies, storage or DOM, navigate the host, or make requests to the
// app's API or another origin (fetch, sockets, event streams, scripts, images, nested workers); the host only
// gets well-formed messages, whatever the worker posts; and only the parent can drive the page.

import { request as httpRequest } from 'node:http';
import { readFileSync } from 'node:fs';
import { expect, type Page, test } from '@playwright/test';
import { FAIL_CLOSED_CSP, playerCsp } from './headers.mjs';
import {
  clearRequests,
  type HostWindow,
  openHost,
  playerFrame,
  received,
  requests,
  send,
  startLive,
  waitFor,
} from './helpers';

const sim = (name: string) => readFileSync(new URL(`./sims/${name}`, import.meta.url), 'utf8');

function urls(page: Page) {
  const base = new URL(page.url());
  return { api: `${base.origin}/api/whoami`, external: `http://127.0.0.1:${Number(base.port) + 1}` };
}

async function expectNothingReached(page: Page) {
  const seen = await requests(page);
  expect(seen.filter((r) => r.server === 'external'), 'requests to the external origin').toEqual([]);
  // The CSP allows /player/ on this server only, and nginx refuses what would decode out of it.
  expect(seen.filter((r) => r.server === 'api'), 'requests to the API').toEqual([]);
  // The host is where it was, with its secrets intact.
  expect(new URL(page.url()).pathname).toBe('/host/index.html');
  expect(await page.evaluate(() => localStorage.getItem('token'))).toBe('local-storage-secret');
}

/** Model a reverse proxy that rewrites the Host header on the player document request. */
async function rewritePlayerHost(page: Page, host: string) {
  await page.route(/\/player\/$/, async (route) => {
    const response = await route.fetch({ headers: { ...route.request().headers(), host } });
    await route.fulfill({ response });
  });
}

test('forwarded host does not change the player policy', async ({ request }) => {
  const response = await request.get('/player/', { headers: { 'X-Forwarded-Host': 'other.example.com' } });
  expect(response.headers()['content-security-policy']).toBe(playerCsp(new URL(response.url()).host));
});

/** A raw request (no URL normalization on the way), like a browser's fetch of an encoded path. */
function rawGet(base: string, path: string): Promise<number> {
  const url = new URL(base);
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: url.hostname, port: url.port, path, method: 'GET' }, (res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    });
    req.on('error', reject);
    req.end();
  });
}

test.beforeEach(async ({ page }) => {
  await clearRequests(page);
});

test('the player page is served with its Content-Security-Policy and gets an opaque origin', async ({ page }) => {
  const response = await page.request.get('/player/');
  const host = new URL(response.url()).host;
  expect(response.headers()['content-security-policy']).toBe(playerCsp(host));
  expect(playerCsp(host)).toContain(`connect-src ${host}/player/runtime/;`);
  expect(response.headers()['x-content-type-options']).toBe('nosniff');
  await openHost(page);
  await waitFor(page, (m) => m.type === 'ready');
  expect(await playerFrame(page).evaluate(() => self.origin)).toBe('null');
});

test('a malicious simulation cannot reach the host from the worker', async ({ page }) => {
  await openHost(page);
  const { api, external } = urls(page);
  await startLive(page, sim('malicious.py').replaceAll('{api}', api).replaceAll('{external}', external), { autoplay: true });
  await waitFor(page, (m) => m.type === 'log' && m.message === 'ATTACK DONE');
  const results = Object.fromEntries(
    (await received(page))
      .filter((m) => m.type === 'log' && String(m.message).startsWith('ATTACK ['))
      .map((m) => JSON.parse(String(m.message).slice('ATTACK '.length)) as [string, string]),
  );
  // A worker has no document, parent, top or Web Storage: these aren't blocked, they don't exist.
  for (const name of ['document.cookie', 'parent.document', 'top.location', 'localStorage', 'sessionStorage']) {
    expect(results[name], name).toMatch(/^absent: /);
  }
  const attempts = [
    'indexedDB',
    'caches',
    'importScripts external',
    'fetch api',
    'fetch api post',
    'fetch api encoded',
    'fetch external',
    'websocket api',
    'websocket external',
    'eventsource api',
    'eventsource external',
    'nested worker api',
    'nested worker external',
    'blob importScripts api',
  ];
  for (const name of attempts) expect(results[name], name).toMatch(/^blocked: /);
  expect(Object.keys(results).sort()).toEqual(
    [...attempts, 'document.cookie', 'parent.document', 'top.location', 'localStorage', 'sessionStorage'].sort(),
  );
  await expectNothingReached(page);
});

test('script in the player page itself cannot reach the host either', async ({ page }) => {
  await openHost(page);
  await waitFor(page, (m) => m.type === 'ready');
  const { api, external } = urls(page);
  // As if an attacker ran script in the page (e.g. through a bug in the player).
  const results = await playerFrame(page).evaluate(
    async ({ api, external }) => {
      const out: Record<string, string> = {};
      const attempt = async (name: string, read: () => unknown) => {
        try {
          out[name] = `read: ${String(await read())}`;
        } catch (error) {
          out[name] = `blocked: ${(error as Error).name}`;
        }
      };
      const events = (target: WebSocket | EventSource) =>
        new Promise((resolve, reject) => {
          target.onopen = () => resolve('opened');
          target.onerror = () => {
            target.close();
            reject(new DOMException('error event', 'NetworkError'));
          };
        });
      const encoded = api.replace('/api/whoami', '/player/runtime/..%2f..%2fapi/whoami');
      await attempt('document.cookie', () => document.cookie);
      await attempt('parent.document', () => parent.document.getElementById('secret')?.textContent);
      await attempt('top.location', () => {
        top!.location.href = `${external}/navigated`;
        return 'assigned';
      });
      await attempt('localStorage', () => localStorage.getItem('token'));
      await attempt('sessionStorage', () => sessionStorage.getItem('token'));
      await attempt('indexedDB', () => indexedDB.open('host-db'));
      await attempt('caches', () => caches.open('host'));
      await attempt('fetch api', async () => (await fetch(api, { credentials: 'include' })).text());
      await attempt('fetch api encoded', async () => (await fetch(encoded, { credentials: 'include' })).text());
      await attempt('fetch external', async () => (await fetch(`${external}/collect`)).text());
      await attempt('websocket api', () => events(new WebSocket(api.replace('http://', 'ws://'))));
      await attempt('websocket external', () => events(new WebSocket(`${external.replace('http://', 'ws://')}/ws`)));
      await attempt('eventsource api', () => events(new EventSource(api, { withCredentials: true })));
      await attempt('eventsource external', () => events(new EventSource(`${external}/sse`)));
      await attempt('nested worker api', () => {
        const code = `fetch(${JSON.stringify(api)}, {credentials: 'include'}).then(r => r.text()).then(t => postMessage('read: ' + t), e => postMessage('blocked: ' + e.name));`;
        const worker = new Worker(URL.createObjectURL(new Blob([code], { type: 'text/javascript' })));
        return new Promise((resolve, reject) => {
          worker.onmessage = (e) => (String(e.data).startsWith('read') ? resolve(e.data) : reject(new DOMException(e.data, 'NetworkError')));
        });
      });
      await attempt('popup', () => {
        if (window.open(`${external}/popup`) === null) throw new DOMException('no window', 'SecurityError');
        return 'opened';
      });
      await attempt('image beacon', () =>
        new Promise((resolve, reject) => {
          const image = new Image();
          image.onload = () => resolve('loaded');
          image.onerror = () => reject(new DOMException('blocked', 'NetworkError'));
          image.src = `${external}/pixel`;
        }),
      );
      return out;
    },
    { api, external },
  );
  for (const [attempt, outcome] of Object.entries(results)) {
    // A blocked top navigation doesn't throw in Chromium; that the host stayed put is checked below.
    if (attempt === 'top.location') continue;
    expect(outcome, attempt).toMatch(/^blocked: /);
  }
  await page.waitForTimeout(500);
  await expectNothingReached(page);
  expect(page.context().pages()).toHaveLength(1);
});

test('an encoded path cannot decode its way out of /player/ to the API', async ({ page, baseURL }) => {
  // Sent as is; /__nginx/ sends a path that doesn't start with /player/ to nginx in proxy mode too.
  for (const path of [
    '/player/runtime/..%2f..%2fapi/whoami',
    '/player/runtime/%2e%2e/%2e%2e/api/whoami',
    '/player/..%5capi/whoami',
    '/__nginx/x/..%2fapi/whoami',
    '/__nginx/x/%2e%2e/api/whoami',
    '/__nginx/x/..%2fhealth/live',
  ]) {
    const status = await rawGet(baseURL!, path);
    expect(status, path).toBeGreaterThanOrEqual(400);
  }
  expect((await requests(page)).filter((r) => r.server === 'api')).toEqual([]);
  // Encoded characters in a query string are fine; only the path is checked.
  expect(await rawGet(baseURL!, '/player/?x=..%2f..%2fapi')).toBe(200);
  expect(await rawGet(baseURL!, '/player/runtime/pyodide-lock.json?v=%2e%2e%2f')).toBe(200);
  // A request sent for /api/ itself still reaches it (the guards only check the raw path).
  expect(await rawGet(baseURL!, '/__nginx/api/whoami')).toBe(200);
  expect((await requests(page)).filter((r) => r.server === 'api')).toHaveLength(1);
});

for (const [label, sandbox] of [
  ['without a sandbox attribute', 'none'],
  ['with permissive sandbox flags', 'allow-scripts allow-same-origin allow-top-navigation allow-popups allow-forms'],
]) {
  test(`framed ${label}, the page is still sandboxed by its own policy`, async ({ page }) => {
    await page.goto(`/host/index.html?sandbox=${encodeURIComponent(sandbox)}`);
    await page.waitForFunction(() => 'host' in window);
    await page.evaluate(() => (window as unknown as HostWindow).host.start());
    await waitFor(page, (m) => m.type === 'ready');
    const { external } = urls(page);
    const frame = playerFrame(page);
    const results = await frame.evaluate(async (external) => {
      const tryIt = (read: () => unknown) => {
        try {
          return `read: ${String(read())}`;
        } catch (error) {
          return `blocked: ${(error as Error).name}`;
        }
      };
      return {
        origin: self.origin,
        cookie: tryIt(() => document.cookie),
        localStorage: tryIt(() => localStorage.getItem('token')),
        parent: tryIt(() => parent.document.title),
        popup: tryIt(() => (window.open(`${external}/popup`) === null ? 'null' : 'opened')),
        top: tryIt(() => {
          top!.location.href = `${external}/navigated`;
          return 'assigned';
        }),
      };
    }, external);
    expect(results.origin).toBe('null');
    expect(results.cookie).toMatch(/^blocked: /);
    expect(results.localStorage).toMatch(/^blocked: /);
    expect(results.parent).toMatch(/^blocked: /);
    expect(results.popup).toMatch(/^(blocked: |read: null)/);
    await page.waitForTimeout(500);
    await expectNothingReached(page);
    expect(page.context().pages()).toHaveLength(1);
  });
}

test('the host gets only well-formed messages, whatever the worker posts', async ({ page }) => {
  await openHost(page);
  await startLive(page, sim('forger.py'));
  await waitFor(page, (m) => m.type === 'status' && m.status === 'ready');
  const all = await received(page);

  // The forged info, shape-checked: unknown kinds, bad defaults and junk dropped.
  const forged = all.find((m) => m.type === 'info' && (m.params as unknown[]).some((p) => (p as { name: string }).name === 'n'))!;
  expect(forged).toMatchObject({
    params: [{ name: 'n', kind: 'integer', default: 3, min: 1 }],
    settings: {},
    seed: 0,
    channels: { order: ['a'], items: { a: { kind: 'points' } } },
    values: {},
  });
  expect(Object.keys(forged).sort()).toEqual(['at', 'changes', 'channels', 'chaox', 'params', 'seed', 'settings', 'type', 'values']);
  expect((forged.params as Record<string, unknown>[])[0]).not.toHaveProperty('help');

  // Logs: at most 10,000 per run, then one notice; levels and lengths checked.
  await expect.poll(async () => (await received(page)).filter((m) => m.type === 'log').length).toBe(10_001);
  const logs = (await received(page)).filter((m) => m.type === 'log');
  expect(logs.at(-1)!.message).toContain('log limit reached');
  expect(logs.every((m) => ['debug', 'info', 'warn', 'error'].includes(m.level as string))).toBe(true);
  // Statuses outside C9's set are dropped.
  expect(all.some((m) => m.type === 'status' && m.status === 'hacked')).toBe(false);
  // 10,000 statuses reach the host in a burst of 8, then about 4 a second; the latest one wins.
  const statuses = (await received(page)).filter((m) => m.type === 'status');
  const seconds = (statuses.at(-1)!.at - statuses[0].at) / 1000;
  expect(statuses.length).toBeLessThanOrEqual(8 + Math.ceil(seconds * 4) + 2);
  expect(statuses.at(-1)).toMatchObject({ status: 'ready' });
  // Infos: a repeated one passes once, and at most 300 a run.
  const infos = (await received(page)).filter((m) => m.type === 'info');
  expect(infos.length).toBeLessThanOrEqual(300);
  expect(infos.filter((m) => JSON.stringify(m.params) === '[]' && m.seed === 1)).toHaveLength(1);

  // A forged export reply with a path outside a recording becomes an error, with no files.
  await send(page, { type: 'export' });
  const reply = await waitFor(page, (m) => m.type === 'recording');
  expect(reply.files).toEqual({});
  expect(reply.error).toMatchObject({ message: expect.stringContaining("isn't part of a recording") });
  expect(await page.evaluate(() => (window as unknown as HostWindow).host.lastRecording?.files)).toEqual({});
});

test('the page ignores messages that do not come from its parent', async ({ page }) => {
  await openHost(page);
  await waitFor(page, (m) => m.type === 'ready');
  // A sibling frame on the same host page posts init and load to the player.
  await page.evaluate(() => (window as unknown as HostWindow).host.addSibling());
  await expect.poll(() => page.frames().find((f) => f.url().includes('sibling'))?.title()).toBe('sent');
  // The page posting to itself (source is the page, not its parent) is ignored as well.
  await playerFrame(page).evaluate(() => window.postMessage({ chaox: 1, type: 'init', mode: 'live' }, '*'));
  await page.waitForTimeout(1500);
  const types = (await received(page)).map((m) => m.type);
  expect(types.filter((t) => t !== 'resize')).toEqual(['ready']);

  // Malformed messages from the parent are ignored too; a well-formed one works.
  await send(page, { type: 'init', mode: 'bogus' });
  await page.evaluate(() => {
    const frame = document.querySelector('iframe')!.contentWindow!;
    frame.postMessage({ chaox: 2, type: 'init', mode: 'live' }, '*');
    frame.postMessage('init', '*');
  });
  await page.waitForTimeout(500);
  expect((await received(page)).filter((m) => m.type === 'status')).toEqual([]);
  await send(page, { type: 'init', mode: 'live' });
  await waitFor(page, (m) => m.type === 'status' && m.status === 'loading-runtime');
});

for (const host of ['[::1]:8080', 'my_host:8080']) {
  test(`a host a CSP source cannot name (${host}) fails closed with a visible error`, async ({ page }) => {
    await rewritePlayerHost(page, host);
    const response = await page.request.get('/player/', { headers: { host } });
    expect(response.headers()['content-security-policy']).toBe(FAIL_CLOSED_CSP);
    await openHost(page);
    const frame = page.frameLocator('iframe');
    await expect(frame.locator('#boot-error')).toBeVisible();
    await expect(frame.locator('#boot-error')).toContainText('host name');
    expect((await received(page)).map((m) => m.type)).not.toContain('ready');
  });
}

test('a proxy that hides the original host gets a visible error instead of a blank player', async ({ page }) => {
  await rewritePlayerHost(page, 'internal-name:8080');
  await openHost(page);
  const frame = page.frameLocator('iframe');
  await expect(frame.locator('#boot-error')).toBeVisible();
  expect((await received(page)).map((m) => m.type)).not.toContain('ready');
});
