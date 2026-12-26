import { expect, test } from './support/test';
import { RECORDED_SIMULATION } from './support/recording';

/** Deleting a simulation: Undo, the Deleted list, restoring from it and deleting for good. */
test('a deleted simulation can be brought back, until it is deleted for good', async ({
  page,
  person,
}) => {
  const name = `e2e deleted ${Date.now()}`;
  const id = await person.createSimulation({ name, sourceCode: RECORDED_SIMULATION });
  const editor = `/w/${person.slug}/simulations/${id}`;
  const remove = async () => {
    await page.getByRole('tab', { name: 'Info', exact: true }).first().click();
    await page.getByRole('button', { name: 'Delete simulation' }).click();
    await expect(page).toHaveURL(`/w/${person.slug}/simulations`);
  };

  await page.goto(editor);
  await remove();
  await page.getByRole('button', { name: 'Undo' }).click();
  await expect(page).toHaveURL(editor);
  await expect(page.getByRole('heading', { level: 1 })).toHaveText(name);

  await remove();
  await page.getByTestId('deleted-simulations').click();
  const row = page.getByTestId('deleted-simulation').filter({ hasText: name });
  await expect(row).toContainText('Deleted for good on');
  await row.getByTestId('restore').click();
  await expect(row).toBeHidden();
  await page.getByRole('link', { name: 'All simulations' }).click();
  await page.getByTestId('simulation-card').filter({ hasText: name }).getByRole('link').click();
  await expect(page).toHaveURL(editor);

  await remove();
  await page.getByTestId('deleted-simulations').click();
  await row.getByTestId('delete-for-good').click();
  await page.getByRole('alertdialog').getByTestId('confirm').click();
  await expect(row).toBeHidden();
  expect((await person.api.post(`/api/simulations/${id}/restore`)).status()).toBe(404);
});
