import type { APIRequestContext, Page } from '@playwright/test';
import { collectCspViolations } from './support/env';
import { test, expect, type Person } from './support/test';

/**
 * Data files (C16): uploads in the editor's Files tab (a button with several files, a drop, a replacement), the
 * checks before an upload, previews, download and delete, the read-only page's tab, and a browser run that reads an
 * uploaded CSV, saved and replayed with the list of the files it read.
 */

/** Fails at load unless cities.csv is there with the populations 1, 2 and 3. */
const CSV_SIMULATION = `import csv
import chaox as cx

ROWS = list(csv.DictReader(open(cx.data("cities.csv"), newline="")))
TOTAL = sum(int(row["pop"]) for row in ROWS)
assert TOTAL == 6, f"cities.csv adds up to {TOTAL}"
cx.settings(steps=10, dt=1.0)


def setup(sim):
    sim.n = 0


def step(sim, dt):
    sim.n += 1
    cx.metric("population", TOTAL)


def summary(sim):
    return {"cities": len(ROWS), "files": cx.data_files()}
`;

const CITIES = 'city,pop\nOslo,1\nLima,2\n"Paris, FR",3\n';

interface DataFileJson {
  name: string;
  size: number;
  sha256: string;
}

async function listFiles(request: APIRequestContext, id: string): Promise<DataFileJson[]> {
  const response = await request.get(`/api/simulations/${id}/data`);
  expect(response.ok(), await response.text()).toBeTruthy();
  return ((await response.json()) as { files: DataFileJson[] }).files;
}

test.describe('data files', () => {
  let simulationId = '';

  test.beforeEach(async ({ person }) => {
    simulationId = await person.createSimulation({ sourceCode: CSV_SIMULATION });
  });

  async function openFiles(page: Page, person: Person): Promise<void> {
    await page.goto(`/w/${person.slug}/simulations/${simulationId}`);
    await expect(page.locator('.cm-editor').first()).toBeVisible();
    await page.getByRole('tab', { name: 'Files', exact: true }).first().click();
    await expect(
      page.getByTestId('no-files').or(page.getByTestId('file-item')).first()
    ).toBeVisible();
  }

  const fileItem = (page: Page, name: string) =>
    page.locator(`[data-testid="file-item"][data-name="${name}"]`);

  test('uploads, previews, replaces, downloads and deletes files in the Files tab', async ({
    page,
    person,
    request,
  }) => {
    const violations = collectCspViolations(page);
    await openFiles(page, person);

    // Several at once: one with a name that breaks the rule is refused before anything is sent.
    await page.getByTestId('file-input').setInputFiles([
      { name: 'cities.csv', mimeType: 'text/csv', buffer: Buffer.from(CITIES) },
      { name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from('<b>bold?</b>\nline 2\n') },
      { name: 'my data.csv', mimeType: 'text/csv', buffer: Buffer.from('a\n') },
    ]);
    const refused = page.locator('[data-testid="upload-item"][data-name="my data.csv"]');
    await expect(refused).toHaveAttribute('data-state', 'refused');
    await expect(refused).toContainText('"my_data.csv"');
    await expect(fileItem(page, 'cities.csv')).toBeVisible({ timeout: 30_000 });
    await expect(fileItem(page, 'notes.txt')).toBeVisible();
    await expect(fileItem(page, 'cities.csv')).toContainText(`${CITIES.length} B`);
    expect((await listFiles(request, simulationId)).map((f) => f.name)).toEqual([
      'cities.csv',
      'notes.txt',
    ]);

    // A drop on the tab.
    const transfer = await page.evaluateHandle(() => {
      const data = new DataTransfer();
      data.items.add(new File(['{"a": 1}\n'], 'dropped.json', { type: 'application/json' }));
      return data;
    });
    await page.getByTestId('drop-zone').dispatchEvent('dragover', { dataTransfer: transfer });
    await page.getByTestId('drop-zone').dispatchEvent('drop', { dataTransfer: transfer });
    await expect(fileItem(page, 'dropped.json')).toBeVisible({ timeout: 30_000 });

    // Previews: a CSV as a table, text as text (never HTML).
    await fileItem(page, 'cities.csv').getByTestId('preview-file').click();
    const table = fileItem(page, 'cities.csv').getByTestId('preview-table');
    await expect(table.locator('th')).toHaveText(['city', 'pop']);
    await expect(table.locator('tbody tr')).toHaveCount(3);
    await expect(table.locator('tbody tr').nth(2).locator('td').first()).toHaveText('Paris, FR');
    await fileItem(page, 'notes.txt').getByTestId('preview-file').click();
    const text = fileItem(page, 'notes.txt').getByTestId('preview-text');
    await expect(text).toHaveText('<b>bold?</b>\nline 2');
    await expect(text.locator('b')).toHaveCount(0);

    // Download: the file's bytes, under its name.
    const download = page.waitForEvent('download');
    await fileItem(page, 'notes.txt').getByTestId('download-file').click();
    const saved = await download;
    expect(saved.suggestedFilename()).toBe('notes.txt');

    // Replace, after a confirmation, under the file's own name.
    await fileItem(page, 'notes.txt').getByTestId('replace-file').click();
    await page.getByTestId('replace-input').setInputFiles({
      name: 'other-name.txt',
      mimeType: 'text/plain',
      buffer: Buffer.from('replaced\n'),
    });
    await expect(page.getByRole('alertdialog')).toContainText('Replace notes.txt?');
    await page.getByRole('alertdialog').getByTestId('confirm').click();
    await expect(fileItem(page, 'notes.txt')).toContainText('9 B', { timeout: 30_000 });
    const notes = (await listFiles(request, simulationId)).find((f) => f.name === 'notes.txt')!;
    expect(notes.size).toBe(9);
    const bytes = await request.get(`/api/simulations/${simulationId}/data/notes.txt`);
    expect(await bytes.text()).toBe('replaced\n');
    expect(bytes.headers()['etag']).toBe(`"${notes.sha256}"`);

    // Delete, after a confirmation.
    await fileItem(page, 'dropped.json').getByTestId('delete-file').click();
    await expect(page.getByRole('alertdialog')).toContainText('cx.data("dropped.json")');
    await page.getByRole('alertdialog').getByTestId('confirm').click();
    await expect(fileItem(page, 'dropped.json')).toHaveCount(0);
    expect((await listFiles(request, simulationId)).map((f) => f.name)).toEqual([
      'cities.csv',
      'notes.txt',
    ]);
    expect(violations).toEqual([]);
  });

  test('shows the files read-only on the simulation page', async ({ page, request }) => {
    const put = await request.put(`/api/simulations/${simulationId}/data/cities.csv`, {
      data: Buffer.from(CITIES),
      headers: { 'Content-Type': 'application/octet-stream' },
    });
    expect(put.ok(), await put.text()).toBeTruthy();

    await page.goto(`/simulations/${simulationId}`);
    await page.getByRole('tab', { name: 'Files', exact: true }).first().click();
    await expect(fileItem(page, 'cities.csv')).toBeVisible();
    await expect(fileItem(page, 'cities.csv').getByTestId('download-file')).toBeVisible();
    await expect(page.getByTestId('upload-files')).toHaveCount(0);
    await expect(page.getByTestId('delete-file')).toHaveCount(0);
  });

  test('runs in the browser with an uploaded CSV, and the replay lists the files it read', async ({
    page,
    person,
    request,
  }) => {
    const violations = collectCspViolations(page);
    await page.goto(`/w/${person.slug}/simulations/${simulationId}`);

    // Before the file is there, the run fails at load, naming the file, and offers to upload it.
    await expect(page.getByTestId('missing-data-file')).toContainText('cities.csv', {
      timeout: 90_000,
    });
    await page.getByTestId('upload-missing-file').click();
    await expect(page.getByTestId('files-missing')).toContainText('cities.csv');
    const chooser = page.waitForEvent('filechooser');
    await page.getByTestId('upload-missing').click();
    // Whatever the chosen file is called, it goes up as cities.csv.
    await (
      await chooser
    ).setFiles({ name: 'cities (1).csv', mimeType: 'text/csv', buffer: Buffer.from(CITIES) });
    await expect(fileItem(page, 'cities.csv')).toBeVisible({ timeout: 30_000 });
    await expect(page.getByTestId('files-missing')).toHaveCount(0);

    await page.getByTestId('run').click();
    await expect(page.getByTestId('run-status')).toContainText('Completed', { timeout: 90_000 });
    const player = page.frameLocator('[data-testid="player-frame"]');
    await expect(player.getByText('step 10 / 10')).toBeVisible();
    await expect(player.getByText('population').first()).toBeVisible();

    const uploaded = page.waitForResponse((r) =>
      r.url().endsWith(`/api/simulations/${simulationId}/runs/upload`)
    );
    await page.getByTestId('save-run').click();
    expect((await uploaded).status()).toBe(201);
    await page.getByRole('tab', { name: 'Runs', exact: true }).first().click();
    await page.getByTestId('replay-run').first().click();
    const dialog = page.getByTestId('replay-dialog');
    const [file] = await listFiles(request, simulationId);
    await expect(dialog.getByTestId('run-data-file')).toHaveText(`cities.csv ${file.size} B`);
    await expect(dialog.getByTestId('run-data-file')).toHaveAttribute(
      'title',
      `sha256 ${file.sha256}`
    );
    expect(violations).toEqual([]);
  });
});
