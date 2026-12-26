// Data files (C16): the host passes `load.files`; the page checks them, gives every worker a copy, and the worker
// writes them read-only into /home/pyodide/data, the run's data_dir, which cx.data reads.

import { createHash } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { checkDataFiles, MAX_DATA_BYTES } from '../src/protocol';
import { exportRecording, type HostWindow, isStatus, openHost, received, send, waitFor } from './helpers';

const TABLE = 'x,y\n1,2\n3,4\n';
const BLOB = [0, 1, 2, 253, 254, 255];

const READER = `import numpy as np

import chaox as cx

TABLE = np.loadtxt(cx.data("table.csv"), delimiter=",", skiprows=1, ndmin=2)
cx.settings(steps=5)


def setup(sim):
    sim.total = 0.0
    sim.blob = list(cx.data("blob.bin").read_bytes())
    cx.log("files " + ",".join(cx.data_files()) + " in " + str(cx.data("table.csv").parent))
    for attempt in ("write", "create"):
        try:
            name = "table.csv" if attempt == "write" else "new.csv"
            open(cx.data("table.csv").parent / name, "w").write("changed")
            cx.log(attempt + " allowed")
        except OSError as error:
            cx.log(attempt + " refused: " + type(error).__name__)


def step(sim, dt):
    sim.total += float(TABLE[:, 1].sum())
    cx.metric("total", sim.total)


def summary(sim):
    return {"total": sim.total, "blob": sim.blob}
`;

const sha256 = (data: string | Uint8Array) => createHash('sha256').update(data).digest('hex');

/** A load with data files, made in the host page and transferred to the player. */
async function loadWithFiles(page: import('@playwright/test').Page, extra: Record<string, unknown>, files: Record<string, string | number[]>) {
  await page.evaluate(
    ({ extra, files }) => {
      const buffers: Record<string, ArrayBuffer> = {};
      for (const [name, content] of Object.entries(files)) {
        const bytes = typeof content === 'string' ? new TextEncoder().encode(content) : new Uint8Array(content);
        buffers[name] = bytes.buffer as ArrayBuffer;
      }
      (window as unknown as HostWindow).host.send({ type: 'load', ...extra, files: buffers }, Object.values(buffers));
    },
    { extra, files },
  );
}

test.describe('checking load.files', () => {
  const buffer = (text: string) => new TextEncoder().encode(text).buffer as ArrayBuffer;

  test('names that follow the rule, as ArrayBuffers, within the total', () => {
    const ok = checkDataFiles({ 'table.csv': buffer(TABLE), 'A_1-b.TSV': buffer(''), x: new ArrayBuffer(3) });
    expect('files' in ok && Object.keys(ok.files)).toEqual(['table.csv', 'A_1-b.TSV', 'x']);
    expect(checkDataFiles({})).toEqual({ files: {} });
  });

  test('anything else is refused, saying what is wrong', () => {
    for (const name of ['../x.csv', 'data/x.csv', '.x', 'x.', 'a b', 'x\n', 'é.csv', '__proto__', 'x'.repeat(101), '']) {
      const checked = checkDataFiles({ [name]: buffer('a') });
      expect('error' in checked && checked.error).toContain("isn't allowed: names are flat");
    }
    expect(checkDataFiles({ 'a.csv': 'text' })).toEqual({ error: 'The data file "a.csv" isn\'t an ArrayBuffer' });
    expect(checkDataFiles({ 'a.csv': new Uint8Array(2) })).toMatchObject({ error: expect.stringContaining('ArrayBuffer') });
    for (const value of [null, [], 'files', 3]) {
      expect(checkDataFiles(value)).toEqual({ error: 'The data files must be an object of name: ArrayBuffer' });
    }
    const big = checkDataFiles({ a: new ArrayBuffer(MAX_DATA_BYTES / 2), b: new ArrayBuffer(MAX_DATA_BYTES / 2 + 1) });
    expect(big).toEqual({ error: 'The data files hold more than 104857600 bytes (100 MB), the most a run may have' });
    expect('files' in checkDataFiles({ a: new ArrayBuffer(MAX_DATA_BYTES) })).toBe(true);
  });
});

test('a run reads its files with cx.data, read-only; a reset keeps them, a load without files has none', async ({ page }) => {
  await openHost(page);
  await waitFor(page, (m) => m.type === 'ready');
  await send(page, { type: 'init', mode: 'live' });
  await loadWithFiles(page, { id: 'with-files', source: READER, autoplay: true, seed: 1 }, { 'table.csv': TABLE, 'blob.bin': BLOB });
  await waitFor(page, (m) => isStatus('completed')(m) && m.loadId === 'with-files');
  const logs = (await received(page)).filter((m) => m.type === 'log').map((m) => m.message);
  expect(logs).toEqual(
    expect.arrayContaining(['files blob.bin,table.csv in /home/pyodide/data', 'write refused: PermissionError', 'create refused: PermissionError']),
  );

  const recording = await exportRecording(page);
  expect(recording.runJson.summary).toEqual({ total: 30, blob: BLOB });
  expect(recording.runJson.data).toEqual({
    files: [
      { name: 'blob.bin', size: BLOB.length, sha256: sha256(new Uint8Array(BLOB)) },
      { name: 'table.csv', size: TABLE.length, sha256: sha256(TABLE) },
    ],
  });
  expect(recording.paths).not.toContain('table.csv');

  // A reset runs on a new worker, which gets its own copy of the files.
  const before = (await received(page)).length;
  const since = async () => (await received(page)).slice(before);
  await send(page, { type: 'control', action: 'reset' });
  await expect
    .poll(async () => (await since()).some((m) => m.type === 'log' && m.message === 'files blob.bin,table.csv in /home/pyodide/data'))
    .toBe(true);
  await send(page, { type: 'control', action: 'play' });
  await expect.poll(async () => (await since()).some((m) => isStatus('completed')(m) && m.loadId === 'with-files')).toBe(true);
  expect((await since()).some((m) => isStatus('failed')(m))).toBe(false);
  expect((await exportRecording(page)).runJson.summary).toEqual({ total: 30, blob: BLOB });

  // A new load without files: cx.data finds none, and the error names the file (phase load, data_file).
  await send(page, { type: 'load', id: 'without', source: READER, autoplay: true });
  const failed = await waitFor(page, (m) => isStatus('failed')(m) && m.loadId === 'without');
  expect(failed.error).toMatchObject({
    phase: 'load',
    line: 5,
    data_file: 'table.csv',
    message: "FileNotFoundError: no data file named 'table.csv'; this simulation has no data files",
  });
  const failedRecording = await exportRecording(page);
  expect(failedRecording.runJson.error).toMatchObject({ data_file: 'table.csv' });
  expect(failedRecording.runJson).not.toHaveProperty('data');
});

test('files the page refuses fail the load (phase load) before anything runs', async ({ page }) => {
  await openHost(page);
  await waitFor(page, (m) => m.type === 'ready');
  await send(page, { type: 'init', mode: 'live' });
  await loadWithFiles(page, { id: 'first', source: READER, autoplay: true }, { 'table.csv': TABLE, 'blob.bin': BLOB });
  await waitFor(page, (m) => isStatus('completed')(m) && m.loadId === 'first');

  await loadWithFiles(page, { id: 'bad-name', source: READER, autoplay: true }, { '../table.csv': TABLE });
  const badName = await waitFor(page, (m) => isStatus('failed')(m) && m.loadId === 'bad-name');
  expect(badName.error).toMatchObject({
    phase: 'load',
    message: 'The data file name "../table.csv" isn\'t allowed: names are flat: letters, digits, \'.\', \'_\' and \'-\', not ending in \'.\'',
  });

  await page.evaluate(() =>
    (window as unknown as HostWindow).host.send({ type: 'load', id: 'not-buffers', source: 'x = 1', files: { 'a.csv': 'text' } }),
  );
  const notBuffers = await waitFor(page, (m) => isStatus('failed')(m) && m.loadId === 'not-buffers');
  expect(notBuffers.error).toMatchObject({ phase: 'load', message: 'The data file "a.csv" isn\'t an ArrayBuffer' });

  await page.evaluate((max) => {
    const files = { 'a.bin': new ArrayBuffer(max / 2), 'b.bin': new ArrayBuffer(max / 2 + 1) };
    (window as unknown as HostWindow).host.send({ type: 'load', id: 'too-big', source: 'x = 1', files }, Object.values(files));
  }, MAX_DATA_BYTES);
  const tooBig = await waitFor(page, (m) => isStatus('failed')(m) && m.loadId === 'too-big');
  expect(tooBig.error).toMatchObject({ phase: 'load', message: expect.stringContaining('more than 104857600 bytes') });

  // Nothing of those loads ran: no info and no log for them, and there is no run to reset or export.
  const all = await received(page);
  expect(all.filter((m) => ['bad-name', 'not-buffers', 'too-big'].includes(m.loadId as string) && m.type !== 'status')).toEqual([]);
  await send(page, { type: 'export' });
  expect(await waitFor(page, (m) => m.type === 'recording')).toMatchObject({ error: { phase: 'export' } });

  // A good load after them runs as usual.
  await loadWithFiles(page, { id: 'again', source: READER, autoplay: true }, { 'table.csv': TABLE, 'blob.bin': BLOB });
  await waitFor(page, (m) => isStatus('completed')(m) && m.loadId === 'again');
});
