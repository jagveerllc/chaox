import { deflateSync } from 'node:zlib';
import { collectCspViolations } from './support/env';
import { test, expect } from './support/test';

/**
 * The gallery: a private simulation (numpy, a data file) runs in the browser, its last frame becomes its thumbnail
 * (drawn in the page by @chaox/player, uploaded as a PNG) and goes public with it; the filters narrow the gallery to it; Fork on the card copies it into the personal workspace; Connect an assistant opens the connect page.
 */

/** Points read from a data file, drifting, with a metric: something to draw. */
const SIMULATION = `"""Gallery e2e"""

import numpy as np

import chaox as cx

ROWS = open(cx.data("points.csv")).read().split()[1:]
START = np.array([[float(v) for v in row.split(",")] for row in ROWS])
cx.settings(steps=20, dt=0.1)


def setup(sim):
    sim.pos = START.copy()


def step(sim, dt):
    sim.pos = (sim.pos + [0.4, 0.2]) % 10
    cx.points("swarm", sim.pos, bounds=(0, 0, 10, 10), size=6, trail=4)
    cx.metric("mean x", float(sim.pos[:, 0].mean()))
`;

const POINTS = 'x,y\n1,1\n2,5\n4,3\n6,8\n8,2\n';

/** A small PNG of one color: what the web app uploads as a thumbnail, without running anything. */
function png(width: number, height: number, rgb: [number, number, number]): Buffer {
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const crc = (bytes: Buffer) => {
    let c = 0xffffffff;
    for (const b of bytes) c = crcTable[(c ^ b) & 0xff]! ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
    const out = Buffer.alloc(body.length + 8);
    out.writeUInt32BE(data.length, 0);
    body.copy(out, 4);
    out.writeUInt32BE(crc(body), body.length + 4);
    return out;
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, 2, 0, 0, 0], 8); // 8-bit RGB
  const row = Buffer.concat([Buffer.from([0]), Buffer.from(Array(width).fill(rgb).flat())]);
  return Buffer.concat([
    Buffer.from('\x89PNG\r\n\x1a\n', 'latin1'),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(Buffer.concat(Array(height).fill(row)))),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

test.describe('gallery', () => {
  test('Stay keeps edits, and Save and leave returns once to the filtered workspace', async ({
    page,
    person,
  }) => {
    const { slug } = person;
    const name = 'Gallery return';
    const id = await person.createSimulation({ name, sourceCode: '# Test editor history' });
    const list = `/w/${slug}/simulations?q=Gallery%20return`;
    await page.goto(list);
    const link = page.getByRole('link', { name, exact: true });
    await link.click();
    const editor = page.locator('.cm-content').first();
    await editor.click();
    await page.keyboard.press('End');
    await page.keyboard.insertText(' unsaved change');
    await expect(page.getByText('Unsaved', { exact: true })).toBeVisible();
    await page.goBack();
    await page.getByRole('button', { name: 'Stay', exact: true }).click();
    await expect(page).toHaveURL(`/w/${slug}/simulations/${id}`);
    await expect(editor).toContainText('unsaved change');
    await expect(
      page.getByRole('navigation', { name: 'Breadcrumb' }).getByRole('link')
    ).toHaveAttribute('href', list);
    await page.goBack();
    await page.getByRole('button', { name: 'Save and leave' }).click();
    await expect(page).toHaveURL(list);
    await expect(link).toBeFocused();
    await expect(page.getByTestId('gallery-search')).toHaveValue(name);
    await link.click();
    await expect(editor).toContainText('unsaved change');
    await expect(page.getByText('Unsaved', { exact: true })).toHaveCount(0);
  });

  test('a run gives the card its thumbnail; the filters find it; Fork copies it', async ({
    page,
    person,
    request,
  }) => {
    const violations = collectCspViolations(page);
    const { slug } = person;
    const name = `e2e gallery ${Date.now()}`;

    const id = await person.createSimulation({ name, sourceCode: SIMULATION });
    const put = await request.put(`/api/simulations/${id}/data/points.csv`, {
      data: Buffer.from(POINTS),
      headers: { 'Content-Type': 'text/csv' },
    });
    expect(put.ok(), await put.text()).toBeTruthy();

    // Run it in the editor: once it completes, its last frame is uploaded as the thumbnail.
    await page.goto(`/w/${slug}/simulations/${id}`);
    const thumbnail = page.waitForResponse(
      (r) => r.url().includes(`/api/simulations/${id}/thumbnail`) && r.request().method() === 'PUT',
      { timeout: 150_000 }
    );
    // The page loads Python and the simulation's setup first (Ready), then Run plays it.
    await expect(page.getByTestId('run-status')).toContainText('Ready', { timeout: 120_000 });
    await page.getByTestId('run').click();
    await expect(page.getByTestId('run-status')).toContainText('Completed', { timeout: 120_000 });
    const uploaded = await thumbnail;
    expect(uploaded.status()).toBe(200);
    const { url, sha256 } = (await uploaded.json()) as { url: string; sha256: string };
    const served = await request.get(url);
    const png = await served.body();
    expect(png.subarray(0, 8).toString('latin1')).toBe('\x89PNG\r\n\x1a\n');
    expect(png.length).toBeLessThanOrEqual(256 * 1024);
    expect(served.headers()['content-type']).toBe('image/png');
    expect(served.headers()['x-content-type-options']).toBe('nosniff');
    expect(served.headers()['content-security-policy']).toBe("default-src 'none'; sandbox");

    // Published to everyone with that picture, the gallery lists it.
    const publish = await request.post(`/api/simulations/${id}/versions`, {
      data: { isPublic: true, thumbnail: sha256 },
    });
    expect(publish.ok(), await publish.text()).toBeTruthy();
    await page.goto('/simulations');
    await page.getByTestId('filter-numpy').click();
    await page.getByTestId('filter-data').click();
    await expect(page.getByTestId('filter-data')).toHaveAttribute('aria-pressed', 'true');
    const card = page.locator(`[data-testid="gallery-card"][data-simulation-id="${id}"]`);
    await expect(card).toBeVisible({ timeout: 30_000 });
    await expect(card.getByTestId('card-data')).toBeVisible();
    await expect(card.getByTestId('thumbnail')).toHaveAttribute('src', /^blob:/);

    // Every card the filters leave imports numpy and has data files.
    for (const tags of await page.getByTestId('card-tags').allTextContents()) {
      expect(tags).toContain('NumPy');
      expect(tags).toContain('Data files');
    }
    await page.getByTestId('filter-scipy').click();
    await expect(card).toHaveCount(0);
    await page.getByTestId('clear-filters').click();
    await expect(card).toBeVisible();

    // Connect an assistant: the connect page, for this simulation.
    await card.getByTestId('card-connect').click();
    await expect(page).toHaveURL(new RegExp(`/connect\\?simulation=${id}$`));
    await expect(page.getByTestId('connect-simulation')).toContainText(name);
    await page.goBack();

    // Fork: a copy in the personal workspace, opened in the editor.
    await page
      .locator(`[data-testid="gallery-card"][data-simulation-id="${id}"]`)
      .getByTestId('card-fork')
      .click();
    await expect(page).toHaveURL(new RegExp(`/w/${slug}/simulations/(?!${id})[0-9a-f-]{36}$`), {
      timeout: 30_000,
    });
    const fork = page.url().split('/').pop()!;
    const copy = (await (await request.get(`/api/simulations/${fork}`)).json()) as {
      name: string;
      isPublic: boolean;
      currentSourceCode: string;
    };
    expect(copy.isPublic).toBe(false);
    expect(copy.currentSourceCode).toBe(SIMULATION);
    expect(violations).toEqual([]);
  });

  test("a workspace's list filters like the gallery and shows the draft's picture", async ({
    page,
    person,
    request,
  }) => {
    const violations = collectCspViolations(page);
    const withData = await person.createSimulation({ sourceCode: SIMULATION });
    const put = await request.put(`/api/simulations/${withData}/data/points.csv`, {
      data: Buffer.from(POINTS),
      headers: { 'Content-Type': 'text/csv' },
    });
    expect(put.ok(), await put.text()).toBeTruthy();
    const plain = await person.createSimulation({
      sourceCode: 'import chaox as cx\n',
      isPublic: true,
    });
    const thumbnail = await request.put(`/api/simulations/${withData}/thumbnail`, {
      data: png(64, 40, [167, 139, 250]),
      headers: { 'Content-Type': 'image/png' },
    });
    expect(thumbnail.status(), await thumbnail.text()).toBe(200);
    expect((await request.post(`/api/simulations/${withData}/versions`)).ok()).toBeTruthy();
    expect((await request.post(`/api/simulations/${plain}/versions`)).ok()).toBeTruthy();
    const ours = (id: string) => page.locator(`[data-simulation-id="${id}"]`);

    // The workspace's own list, filtered on the server (drafts by their editable version).
    await page.goto(`/w/${person.slug}/simulations`);
    await expect(ours(withData)).toBeVisible();
    await expect(ours(plain)).toBeVisible();
    await page.getByTestId('filter-numpy').click();
    await page.getByTestId('filter-data').click();
    await expect(ours(plain)).toHaveCount(0);
    await expect(ours(withData)).toBeVisible();
    await expect(ours(withData).getByTestId('card-data')).toBeVisible();
    for (const tags of await page.getByTestId('card-tags').allTextContents()) {
      expect(tags).toContain('NumPy');
      expect(tags).toContain('Data files');
    }
    await page.getByTestId('clear-filters').click();
    await expect(ours(plain)).toBeVisible();

    const image = ours(withData).getByTestId('thumbnail');
    await expect(image).toHaveAttribute('src', /^blob:/);
    await expect
      .poll(() => image.evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth))
      .toBe(64);
    expect(violations).toEqual([]);
  });
});

test.describe('signed out', () => {
  test.use({ signedIn: false });

  test('a phone can sort and filter, then reach a simulation without scrolling', async ({
    page,
    person,
  }) => {
    const id = await person.createSimulation({
      sourceCode: 'import chaox as cx\n',
      isPublic: true,
    });
    expect((await person.api.post(`/api/simulations/${id}/versions`)).ok()).toBeTruthy();
    await page.setViewportSize({ width: 320, height: 640 });
    await page.goto('/simulations');
    const toggle = page.getByRole('button', { name: /Sort & filter/ });
    const sort = page.getByTestId('gallery-sort');
    await expect(sort).toBeHidden();
    await toggle.click();
    await expect(sort).toBeInViewport({ ratio: 1 });
    await sort.selectOption('updated');
    await page.getByTestId('filter-numpy').click();
    await toggle.click();
    await expect(toggle).toContainText('(2)');
    await toggle.click();
    await expect(sort).toHaveValue('updated');
    await expect(page.getByTestId('filter-numpy')).toHaveAttribute('aria-pressed', 'true');
    await page.getByTestId('clear-filters').click();
    await toggle.click();
    await expect(page.getByTestId('gallery-card').first()).toBeInViewport();
  });
});
