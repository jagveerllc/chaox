import type { Page } from '@playwright/test';
import { collectCspViolations } from './support/env';
import { RECORDED_SIMULATION } from './support/recording';
import { expect, test } from './support/test';

/**
 * Classes: a teacher hands a simulation out with one link, everyone who opens it takes a copy of their own, and the
 * teacher opens the copies and comments on them until their owner leaves.
 */
test.describe('classes', () => {
  const edit = async (page: Page, line: string) => {
    await page.locator('.cm-content').first().click();
    await page.keyboard.press('Control+End');
    await page.keyboard.type(line);
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(page.getByText('Unsaved', { exact: true })).toHaveCount(0);
  };

  test('hand out copies that the teacher can open and comment on', async ({
    page,
    accounts,
    person,
    visitor,
  }) => {
    const violations = [page, visitor].map(collectCspViolations);
    const student = await accounts.newPerson();
    const id = await person.createSimulation({
      name: 'Pendulum',
      description: 'Find the length that swings once a second.',
      sourceCode: RECORDED_SIMULATION,
    });

    // The link hands out what is saved. The editor goes on from there.
    await page.goto(`/w/${person.slug}/simulations/${id}`);
    await page.getByRole('button', { name: 'Share', exact: true }).first().click();
    const share = page.getByRole('dialog');
    await share.getByLabel('Name of the class').fill('Physics 101');
    await share.getByTestId('make-class').click();
    await expect(share.getByTestId('classes')).toContainText('0 copies of v1');
    await share.getByRole('button', { name: 'Close' }).first().click();
    await edit(page, '# for me alone');
    const made = await person.api.get(`/api/simulations/${id}/classes`);
    const [{ url }] = (await made.json()) as [{ url: string }];

    // The student sees who will see the copy before they take it.
    await visitor.goto(url);
    await expect(visitor.getByRole('heading', { name: 'Pendulum' })).toBeVisible();
    await expect(visitor.getByText('Physics 101')).toBeVisible();
    await expect(visitor.getByText(/The people who can edit the original can see/)).toBeVisible();
    await visitor.getByRole('button', { name: 'Sign in to take your copy' }).click();
    await visitor.getByLabel('Username').fill(student.username);
    await visitor.getByRole('button', { name: 'Sign in' }).click();
    await expect(visitor).toHaveURL(url);
    await visitor.getByTestId('take-copy').click();
    await expect(visitor).toHaveURL(new RegExp(`/w/${student.slug}/simulations/[0-9a-f-]{36}$`));
    const copy = visitor.url();
    await expect(visitor.locator('.cm-content').first()).not.toContainText('# for me alone');
    await edit(visitor, '# my idea');
    await visitor.getByRole('tab', { name: 'Info' }).click();
    await expect(visitor.getByTestId('class-of-copy')).toContainText('Physics 101');

    // The teacher finds the copy, and what changed in it.
    await page.getByRole('button', { name: 'Share', exact: true }).first().click();
    await expect(share.getByTestId('classes')).toContainText('1 copy of v1');
    await share.getByRole('link', { name: 'Open Physics 101' }).click();
    const copies = page.getByTestId('copies').getByRole('listitem');
    await expect(copies).toHaveCount(1);
    await expect(copies).toContainText(`@${student.slug}`);
    await expect(copies).toContainText('last saved');
    const list = page.url();
    await copies.getByTestId('open-copy').click();
    await expect(page.getByTestId('shared-kind')).toContainText(
      'A copy from the class Physics 101'
    );
    await page.getByRole('tab', { name: 'Changes' }).click();
    await expect(page.getByTestId('diff-summary')).toContainText('1 line added');
    await expect(page.getByRole('row', { name: /added.*# my idea/ })).toBeVisible();
    await page.getByRole('tab', { name: 'Comments' }).click();
    const comments = page.getByTestId('comments');
    await expect(comments).toContainText('the people behind the class Physics 101');
    await comments.getByRole('textbox', { name: 'Comment' }).fill('Good. Which length is it?');
    await comments.getByRole('button', { name: 'Post comment' }).click();
    await expect(comments.getByRole('article')).toContainText('Which length is it?');
    const opened = page.url();

    // The link belongs to the teacher alone: the student's own copy is all that it leads anyone else to.
    await visitor.goto('/notifications');
    await visitor.getByRole('link', { name: /commented on/ }).click();
    await expect(visitor).toHaveURL(copy);
    await expect(visitor.getByTestId('comments').getByRole('article')).toContainText(
      'Which length is it?'
    );
    await visitor.goto(url);
    await visitor.getByTestId('open-your-copy').click();
    await expect(visitor).toHaveURL(copy);

    // After the student left, the copy is theirs alone.
    await visitor.getByRole('button', { name: 'Share', exact: true }).first().click();
    await visitor.getByRole('button', { name: 'Leave: The class Physics 101' }).click();
    await visitor.getByRole('button', { name: 'Leave the class' }).click();
    await expect(visitor.getByText('You left Physics 101.')).toBeVisible();
    await page.reload();
    await expect(page).toHaveURL(opened);
    await expect(page.getByRole('heading', { name: "This link doesn't work" })).toBeVisible();
    await page.goto(list);
    await expect(page.getByTestId('no-copies')).toBeVisible();

    await page.getByTestId('delete-class').click();
    await page.getByTestId('confirm').click();
    await expect(page).toHaveURL(`/w/${person.slug}/simulations/${id}`);
    await visitor.goto(url);
    await expect(visitor.getByTestId('class-missing')).toBeVisible();
    expect(violations.flat()).toEqual([]);
  });
});
