import { collectCspViolations } from './support/env';
import { RECORDED_SIMULATION, uploadRecording } from './support/recording';
import { expect, test } from './support/test';

/**
 * A guide: the author puts two runs into the readme, publishes the simulation, and it opens on the readme with both
 * runs playing side by side, for people without an account too. A run whose link was switched off leaves the page.
 */
test('a readme with runs opens as a guide until their links are switched off', async ({
  page,
  person,
  visitor,
}) => {
  const id = await person.createSimulation({
    name: `e2e guide ${Date.now()}`,
    sourceCode: RECORDED_SIMULATION,
  });
  for (const name of ['Calm', 'Windy']) {
    const run = await uploadRecording(person.api, id);
    expect((await person.api.patch(`/api/runs/${run}`, { data: { name } })).ok()).toBeTruthy();
  }

  await page.goto(`/w/${person.slug}/simulations/${id}`);
  await page.getByRole('tab', { name: 'Info', exact: true }).filter({ visible: true }).click();
  await page.getByRole('button', { name: 'Write a readme' }).click();
  const readme = page.getByRole('textbox', { name: 'Readme (Markdown)' });
  await readme.fill('# Two flocks\n\nWatch what the wind does.\n');
  await page.getByTestId('open-insert-live').click();
  const dialog = page.getByRole('dialog', { name: 'Insert a run or sweep' });
  await dialog.getByRole('checkbox', { name: 'Calm' }).check();
  await dialog.getByRole('checkbox', { name: 'Windy' }).check();
  await expect(dialog.getByTestId('insert-metric')).toBeVisible();
  await dialog.getByTestId('insert-live').click();
  await expect(dialog).toBeHidden();
  await expect(readme).toBeFocused();
  await expect(readme).toHaveValue(/wind does\.\n\n\[Calm\]\(\S+\)\n\[Windy\]\(\S+\)\n$/);
  await page.getByRole('button', { name: 'Preview' }).click();
  await expect(page.getByTestId('guide-runs').getByTestId('player-frame')).toHaveCount(2);
  await page.getByTestId('save-readme').click();
  await expect(page.getByTestId('edit-readme')).toBeVisible();
  const published = await person.api.post(`/api/simulations/${id}/versions`, {
    data: { isPublic: true },
  });
  expect(published.ok(), await published.text()).toBeTruthy();

  const violations = collectCspViolations(visitor);
  const pythonStarts: string[] = [];
  visitor.on('request', (r) => {
    if (r.url().includes('pyodide')) pythonStarts.push(r.url());
  });
  await visitor.goto(`/simulations/${id}`);
  const guide = visitor.getByRole('region', { name: 'Guide' });
  await expect(guide.getByRole('heading', { name: 'Two flocks' })).toBeVisible();
  const runs = guide.getByTestId('guide-runs');
  await expect(runs.getByTestId('player-frame')).toHaveCount(2);
  await runs.getByRole('button', { name: 'Play' }).click();
  await expect(runs.getByRole('button', { name: 'Pause' })).toBeVisible();
  expect(pythonStarts).toEqual([]);

  // The run itself, with its code.
  await runs.getByRole('link', { name: 'Calm' }).click();
  await expect(visitor.getByTestId('shared-kind')).toContainText('Run');
  await visitor.goBack();
  await expect(guide).toBeVisible();

  await page.getByTestId('share').click();
  await page.getByRole('button', { name: 'Switch off: Calm' }).click();
  await page.getByTestId('confirm').click();
  await expect(page.getByTestId('secret-links').getByRole('listitem')).toHaveCount(1);
  await visitor.reload();
  await expect(guide.getByTestId('guide-gone')).toHaveText("“Calm” isn't available any more.");
  await expect(runs.getByTestId('player-frame')).toHaveCount(1);
  await visitor.getByRole('tab', { name: 'Player', exact: true }).filter({ visible: true }).click();
  await expect(visitor.getByTestId('player-frame').first()).toBeVisible();
  expect(violations).toEqual([]);
});
