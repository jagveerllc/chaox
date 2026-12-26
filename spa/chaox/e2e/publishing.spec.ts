import { expect, test } from './support/test';
import { RECORDED_SIMULATION, uploadRecording } from './support/recording';

/**
 * Publishing (nothing runs Python): an editor picks a frame of a saved run as the picture, opens the simulation to
 * everyone while publishing, without the versions from before, and gets the link and the embed code. A visitor finds it
 * with its picture until the version is hidden.
 */
test('open a simulation to everyone with its picture, then hide the version', async ({
  page,
  person,
  visitor,
}) => {
  const name = `e2e publishing ${Date.now()}`;
  const id = await person.createSimulation({ name, sourceCode: RECORDED_SIMULATION });
  await uploadRecording(person.api, id);
  expect((await person.api.post(`/api/simulations/${id}/versions`)).ok()).toBeTruthy();

  // The picture: the frame a replay stands on after dragging its timeline.
  await page.goto(`/w/${person.slug}/simulations/${id}`);
  const tab = (label: string) => page.getByRole('tab', { name: label, exact: true }).first();
  await tab('Runs').click();
  await page.getByTestId('replay-run').click();
  const replay = page.getByTestId('replay-dialog');
  const frame = replay.locator('iframe').contentFrame().getByLabel('Frame');
  await expect(replay.getByTestId('use-as-picture')).toBeEnabled({ timeout: 30_000 });
  await frame.fill('20');
  const picture = page.waitForResponse(
    (r) => r.url().includes(`/api/simulations/${id}/thumbnail`) && r.request().method() === 'PUT'
  );
  // The page hears the step a moment after the timeline stops.
  await page.waitForTimeout(400);
  await replay.getByTestId('use-as-picture').click();
  const { url } = (await (await picture).json()) as { url: string };
  await expect(page.getByText("Step 20 is the simulation's picture now.")).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(replay).toBeHidden();

  // Publish to everyone. v1 was published for the workspace, and stays there.
  expect((await visitor.request.get(url)).status()).toBe(404);
  await page.getByTestId('publish').click();
  const publish = page.getByTestId('publish-dialog');
  await expect(publish.getByTestId('publish-workspace')).toBeChecked();
  await publish.getByTestId('publish-everyone').click();
  await expect(publish.getByTestId('share-earlier')).not.toBeChecked();
  await expect(publish.getByTestId('share-picture')).toBeChecked();
  await expect(publish.getByTestId('thumbnail')).toBeVisible();
  await publish.getByTestId('confirm-publish').click();
  const share = page.getByTestId('share-dialog');
  await expect(share.getByRole('combobox', { name: 'Who can open it' })).toHaveValue('everyone');
  await expect(share.getByTestId('share-embed-value')).toHaveValue(/\/embed\/.*version=2/);
  const address = await share.getByTestId('share-address-value').inputValue();
  await page.keyboard.press('Escape');

  // A visitor: the card with its picture, and only v2.
  await visitor.goto(`/simulations?q=${encodeURIComponent(name)}`);
  await expect(visitor.getByTestId('gallery-card').getByTestId('thumbnail')).toBeVisible();
  await visitor.goto(address);
  await expect(visitor.getByTestId('simulation-title')).toHaveText(name);
  const { versions } = (await (await visitor.request.get(`/api/simulations/${id}`)).json()) as {
    versions: { versionNumber: number }[];
  };
  expect(versions.map((v) => v.versionNumber)).toEqual([2]);

  // Hidden, the simulation is the workspace's own again.
  await tab('Info').click();
  await page.getByTestId('hide-version').click();
  await expect(page.getByRole('alertdialog', { name: 'Hide v2?' })).toContainText('nobody else');
  await page.getByTestId('confirm').click();
  await expect(page.getByText('v2 is hidden.')).toBeVisible();
  expect((await visitor.request.get(`/api/simulations/${id}`)).status()).toBe(404);
  expect((await visitor.request.get(url)).status()).toBe(404);
});
